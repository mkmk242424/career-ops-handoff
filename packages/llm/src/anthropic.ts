// Anthropic adapter. Uses messages.parse + zodOutputFormat (structured outputs). Never sets
// tool_choice or assistant prefill. haiku-4-5: no thinking/effort params. sonnet-5-5: adaptive
// thinking by default (never send thinking:{type:'disabled'}), effort 'medium'.
//
// NOTE (fallbacks): the beta `server-side-fallback-2026-07-01` + `fallbacks:'default'` path is
// intentionally NOT wired. The reasoning model is unused until M2; revisit then.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import type { LLMProvider, LlmFailure, LlmUsage } from './types.ts';
import { computeCostUsd } from './pricing.ts';

/** Minimal surface of the SDK client we use (lets tests inject a fake). */
export interface AnthropicLike {
  messages: { parse(params: Record<string, unknown>): PromiseLike<unknown> };
}

export interface AnthropicProviderOptions {
  apiKey?: string;
  /** Inject a client (tests). */
  client?: AnthropicLike;
  warn?: (msg: string) => void;
}

const REASONING_MODELS = new Set(['claude-sonnet-5-5']);
const DEFAULT_MAX_TOKENS = 1024;

interface ParsedMessageLike {
  stop_reason?: string | null;
  stop_details?: { category?: string | null } | null;
  parsed_output?: unknown;
  content?: unknown;
  usage?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

function classifyError(err: unknown): LlmFailure {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof Anthropic.APIConnectionError) return { kind: 'provider_error', retryable: true, message };
  if (err instanceof Anthropic.APIError) {
    const s = err.status;
    const retryable = err instanceof Anthropic.RateLimitError || err instanceof Anthropic.InternalServerError || s === 408 || s === 409 || s === 429 || (typeof s === 'number' && s >= 500);
    return { kind: 'provider_error', retryable, message: `${s ?? ''} ${message}`.trim() };
  }
  if (err instanceof Anthropic.AnthropicError) {
    // SDK-side failure to parse/validate structured output.
    return { kind: 'schema_invalid', issues: [message] };
  }
  return { kind: 'provider_error', retryable: false, message };
}

export function createAnthropicProvider(opts: AnthropicProviderOptions = {}): LLMProvider {
  const warn = opts.warn ?? ((m: string) => console.warn(`[llm] ${m}`));
  let client: AnthropicLike | undefined = opts.client;
  const getClient = (): AnthropicLike => {
    client ??= new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {}) as unknown as AnthropicLike;
    return client;
  };

  return {
    name: 'anthropic',
    async structured<S extends z.ZodType>(req: Parameters<LLMProvider['structured']>[0] & { schema: S }) {
      const { model } = req;
      const isReasoning = REASONING_MODELS.has(model);
      if (req.webSearch && !isReasoning) {
        return {
          ok: false as const,
          model,
          error: { kind: 'provider_error' as const, retryable: false, message: `webSearch is only supported on reasoning models (got ${model})` },
        };
      }

      const outputConfig: Record<string, unknown> = { format: zodOutputFormat(req.schema as never) };
      if (isReasoning) outputConfig.effort = 'medium';

      const params: Record<string, unknown> = {
        model,
        max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
        system: [{ type: 'text', text: req.prompt.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: req.user }],
        output_config: outputConfig,
      };
      if (req.webSearch) params.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: req.webSearch.maxUses }];

      let msg: ParsedMessageLike;
      try {
        msg = (await getClient().messages.parse(params)) as ParsedMessageLike;
      } catch (err) {
        return { ok: false as const, model, error: classifyError(err) };
      }

      const raw = { stop_reason: msg.stop_reason ?? null, stop_details: msg.stop_details ?? null, parsed_output: msg.parsed_output ?? null, content: msg.content };
      const u = msg.usage ?? {};
      const rawUsage = {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      };
      let cost = computeCostUsd(model, rawUsage);
      if (cost === null) {
        warn(`no pricing for model "${model}"; recording cost as 0 (add it to packages/llm/src/pricing.ts)`);
        cost = 0;
      }
      const usage: LlmUsage = { ...rawUsage, costUsd: cost };

      if (msg.stop_reason === 'refusal') {
        return { ok: false as const, model, raw, usage, error: { kind: 'refusal' as const, category: msg.stop_details?.category ?? null } };
      }
      if (msg.stop_reason === 'max_tokens') return { ok: false as const, model, raw, usage, error: { kind: 'truncated' as const } };
      if (msg.parsed_output === null || msg.parsed_output === undefined) {
        return { ok: false as const, model, raw, usage, error: { kind: 'schema_invalid' as const, issues: ['parsed_output is null'] } };
      }
      // Belt and braces: re-validate with our own schema (refinements, strictness).
      const check = req.schema.safeParse(msg.parsed_output);
      if (!check.success) {
        return {
          ok: false as const,
          model,
          raw,
          usage,
          error: { kind: 'schema_invalid' as const, issues: check.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`) },
        };
      }
      return { ok: true as const, model, raw, usage, value: check.data as z.infer<S> };
    },
  };
}
