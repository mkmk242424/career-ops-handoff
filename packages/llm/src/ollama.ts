// LLMProvider backed by a LOCAL Ollama server (http://localhost:11434). Used only for the
// documents path (resume / cover letter / answers) so candidate text never leaves the machine.
// Mirrors claude-cli.ts: structured output via a JSON schema (Ollama's `format` field),
// re-validated here with zod; a `transport` hook replaces the network call in tests.
//
// Billing is 'metered' with costUsd:0 — a local model has no per-token price, and recording
// 0 keeps it clear of the subscription call-count budget (which only caps 'subscription' billing).
import { z } from 'zod';
import type { LLMProvider, LlmFailure, LlmUsage } from './types.ts';

export interface OllamaOptions {
  /** Base URL of the Ollama server (default: OLLAMA_HOST env or http://localhost:11434). */
  endpoint?: string;
  /** Per-call timeout (default 180s — a cold 7B load + generation can be slow). */
  timeoutMs?: number;
  /** Context window passed as options.num_ctx (default 8192). */
  numCtx?: number;
  /** How long Ollama keeps the model resident after a call (default '5m'). */
  keepAlive?: string;
  /** Sampling temperature (default 0.2 — resumes want determinism, not flair). */
  temperature?: number;
  /** Test hook: replaces the HTTP call. Receives the chat request, returns the raw Ollama response. */
  transport?: OllamaTransport;
}

export type OllamaTransport = (req: OllamaChatRequest, o: { endpoint: string; timeoutMs: number }) => Promise<OllamaChatResponse>;

export interface OllamaChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** base64-encoded images (vision models only). */
  images?: string[];
}

export interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  stream: false;
  /** A JSON schema object → Ollama constrains output to match it. */
  format?: unknown;
  options?: { num_ctx?: number; num_predict?: number; temperature?: number };
  keep_alive?: string;
}

export interface OllamaChatResponse {
  model?: string;
  message?: { role?: string; content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Raised by the default transport so the provider can map HTTP/connection problems to LlmFailure. */
export class OllamaTransportError extends Error {
  readonly kind: 'connection' | 'timeout' | 'http';
  readonly status?: number;
  readonly notFound: boolean;
  constructor(message: string, kind: 'connection' | 'timeout' | 'http', status?: number, notFound = false) {
    super(message);
    this.name = 'OllamaTransportError';
    this.kind = kind;
    this.status = status;
    this.notFound = notFound;
  }
}

function defaultTransport(): OllamaTransport {
  return async (req, o) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), o.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${o.endpoint.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw new OllamaTransportError(`ollama timed out after ${o.timeoutMs}ms`, 'timeout');
      throw new OllamaTransportError(`ollama connection failed: ${String((err as Error)?.message ?? err)}`, 'connection');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const notFound = res.status === 404 || /not found|no such model|try pulling/i.test(body);
      throw new OllamaTransportError(`ollama HTTP ${res.status}: ${body.slice(0, 300)}`, 'http', res.status, notFound);
    }
    return (await res.json()) as OllamaChatResponse;
  };
}

function mapTransportError(err: unknown): LlmFailure {
  if (err instanceof OllamaTransportError) {
    if (err.kind === 'http' && err.notFound) return { kind: 'provider_error', retryable: false, message: err.message };
    // connection refused / timeout / transient HTTP → retry later (strict local-only: never Claude).
    return { kind: 'provider_error', retryable: err.kind !== 'http' || err.status === undefined || err.status >= 500, message: err.message };
  }
  return { kind: 'provider_error', retryable: true, message: `ollama error: ${String((err as Error)?.message ?? err)}` };
}

/** Above this, a string length bound is dropped from the grammar (the zod schema still enforces it). */
export const MAX_GRAMMAR_STRING_LENGTH = 1000;

/**
 * Ollama turns `format` into a llama.cpp grammar, and a large string bound (e.g. `maxLength: 4000`) expands into a
 * repetition the runner cannot build: it crashes with "model runner has unexpectedly stopped" (HTTP 500), every
 * time. Drop such bounds; the response is re-validated against the full zod schema afterwards, so nothing is lost.
 */
export function grammarSafeSchema<T>(schema: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === 'maxLength' || k === 'minLength') && typeof x === 'number' && x > MAX_GRAMMAR_STRING_LENGTH) continue;
      out[k] = walk(x);
    }
    return out;
  };
  return walk(schema) as T;
}

/**
 * Low-level Ollama chat, re-validated against a zod schema. Shared by the provider (text) and the
 * reference-resume analyzer (vision, via `images`). Not DB-aware — the LlmClient wraps the provider.
 */
export async function ollamaChat<S extends z.ZodType>(
  opts: OllamaOptions,
  req: { model: string; system: string; user: string; schema: S; images?: string[]; maxTokens?: number },
): Promise<
  | { ok: true; value: z.infer<S>; raw: OllamaChatResponse; usage: LlmUsage; model: string }
  | { ok: false; error: LlmFailure; raw?: OllamaChatResponse; usage?: LlmUsage; model: string }
> {
  const endpoint = opts.endpoint ?? process.env.OLLAMA_HOST ?? 'http://localhost:11434';
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const transport = opts.transport ?? defaultTransport();
  const model = `ollama:${req.model}`;
  const jsonSchema = grammarSafeSchema(z.toJSONSchema(req.schema, { target: 'draft-7' }));
  const chatReq: OllamaChatRequest = {
    model: req.model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user, ...(req.images && req.images.length ? { images: req.images } : {}) },
    ],
    stream: false,
    format: jsonSchema,
    options: { num_ctx: opts.numCtx ?? 8192, temperature: opts.temperature ?? 0.2, ...(req.maxTokens ? { num_predict: req.maxTokens } : {}) },
    keep_alive: opts.keepAlive ?? '5m',
  };

  let res: OllamaChatResponse;
  try {
    res = await transport(chatReq, { endpoint, timeoutMs });
  } catch (err) {
    return { ok: false, error: mapTransportError(err), model };
  }

  const usage: LlmUsage = {
    inputTokens: res.prompt_eval_count ?? 0,
    outputTokens: res.eval_count ?? 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  if (res.done_reason === 'length') return { ok: false, raw: res, usage, model, error: { kind: 'truncated' } };

  const content = res.message?.content ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, raw: res, usage, model, error: { kind: 'schema_invalid', issues: [`model did not return JSON: ${content.slice(0, 200)}`] } };
  }
  const value = req.schema.safeParse(parsed);
  if (!value.success) {
    return { ok: false, raw: res, usage, model, error: { kind: 'schema_invalid', issues: value.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) } };
  }
  return { ok: true, value: value.data, raw: res, usage, model };
}

export function createOllamaProvider(opts: OllamaOptions = {}): LLMProvider {
  return {
    name: 'ollama',
    billing: 'metered',
    async structured(req) {
      return ollamaChat(opts, { model: req.model, system: req.prompt.system, user: req.user, schema: req.schema, maxTokens: req.maxTokens });
    },
  };
}
