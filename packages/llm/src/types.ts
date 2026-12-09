// Provider-agnostic LLM contract. Callers never import a vendor SDK directly.
// Principle: the LLM PROPOSES. Every structured call is schema-validated, recorded in
// llm_calls (with prompt id@version and input hash), and only then handed to code that
// decides what (if anything) changes state.
import type { z } from 'zod';

export type ModelRole = 'fast' | 'reasoning';

/** A versioned prompt. Bump `version` on ANY change to system/instructions so evals and
 *  llm_calls can attribute behaviour to an exact prompt. */
export interface PromptSpec {
  id: string; // e.g. 'triage'
  version: string; // e.g. '2026-10-06.1'
  /** Stable, cacheable prefix (CV, profile, policy). Must be byte-identical across calls. */
  system: string;
}

export interface StructuredRequest<S extends z.ZodType> {
  role: ModelRole;
  prompt: PromptSpec;
  /** Per-call content. Untrusted text (JDs, form labels) must be wrapped with `untrusted()`. */
  user: string;
  schema: S;
  maxTokens?: number;
  /** Enables the provider's web-search tool (research only). Never any side-effect tools. */
  webSearch?: { maxUses: number };
  /** 'minimal' turns extended thinking off where the provider allows (cheap classification). */
  reasoning?: 'minimal' | 'default';
  /** Attribution for the llm_calls ledger. */
  context?: { jobId?: string; applicationId?: string; runId?: string };
  /** Skip the response cache (a fresh answer is wanted even for identical input). */
  noCache?: boolean;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export type StructuredResult<T> =
  | { ok: true; value: T; callId: string; usage: LlmUsage; model: string; /** Served from an earlier identical call; no model call was made. */ cached?: boolean }
  | { ok: false; error: LlmFailure; callId: string | null; usage?: LlmUsage; model?: string };

export type LlmFailure =
  | { kind: 'budget_exceeded'; spentTodayUsd: number; capUsd: number; unit?: 'usd' | 'calls' | 'rate_limit'; retryAt?: string }
  | { kind: 'refusal'; category: string | null }
  | { kind: 'schema_invalid'; issues: string[] }
  | { kind: 'truncated' }
  | { kind: 'provider_error'; retryable: boolean; message: string; /** ISO time: the provider refuses all calls until then (subscription usage limit). */ pauseUntil?: string };

/** Low-level provider adapter (Anthropic today). Does NOT touch the DB. */
export interface LLMProvider {
  readonly name: string;
  /** 'subscription' providers (claude -p) are capped by call count, not dollars. Default 'metered'. */
  readonly billing?: 'metered' | 'subscription';
  structured<S extends z.ZodType>(
    req: { model: string } & Omit<StructuredRequest<S>, 'role' | 'context'>,
  ): Promise<
    | { ok: true; value: z.infer<S>; raw: unknown; usage: LlmUsage; model: string }
    | { ok: false; error: LlmFailure; raw?: unknown; usage?: LlmUsage; model?: string }
  >;
}

/** Wrap untrusted external text so prompts can tell data from instructions. */
export function untrusted(label: string, text: string): string {
  const safe = text.replaceAll('</untrusted', '</ untrusted');
  return `<untrusted source="${label}">\n${safe}\n</untrusted>`;
}

/** DB-aware client used by stages: routes role→model from settings, enforces the daily
 *  budget BEFORE calling, records every call (success or failure) in llm_calls, and emits
 *  LLM_OUTPUT_REJECTED / BUDGET_EXCEEDED events. */
export interface LlmClient {
  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResult<z.infer<S>>>;
  spentTodayUsd(): Promise<number>;
}
