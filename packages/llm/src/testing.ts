import type { z } from 'zod';
import type { LLMProvider, LlmFailure, LlmUsage } from './types.ts';

export const MOCK_USAGE: LlmUsage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.0015 };

type Req = Parameters<LLMProvider['structured']>[0];
export type MockHandler = (req: Req) => unknown | Promise<unknown>;

const FAILURE_KINDS = ['budget_exceeded', 'refusal', 'schema_invalid', 'truncated', 'provider_error'];
function isFailure(v: unknown): v is LlmFailure {
  return typeof v === 'object' && v !== null && 'kind' in v && FAILURE_KINDS.includes((v as { kind: string }).kind);
}

/** Network-free provider. Handlers are keyed by prompt id; return a value (validated with the
 *  request schema) or an LlmFailure. Every call is exposed in `calls` for assertions. */
export function createMockProvider(
  handlers: Record<string, MockHandler>,
  opts: { usage?: LlmUsage } = {},
): LLMProvider & { calls: Req[] } {
  const calls: Req[] = [];
  return {
    name: 'mock',
    calls,
    async structured<S extends z.ZodType>(req: Req & { schema: S }) {
      calls.push(req);
      const usage = opts.usage ?? MOCK_USAGE;
      const handler = handlers[req.prompt.id];
      if (!handler) {
        return { ok: false as const, model: req.model, error: { kind: 'provider_error' as const, retryable: false, message: `no mock handler for ${req.prompt.id}` } };
      }
      const out = await handler(req);
      if (isFailure(out)) return { ok: false as const, model: req.model, usage, error: out };
      const check = req.schema.safeParse(out);
      if (!check.success) {
        return {
          ok: false as const,
          model: req.model,
          usage,
          raw: out,
          error: { kind: 'schema_invalid' as const, issues: check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
        };
      }
      return { ok: true as const, model: req.model, usage, raw: out, value: check.data as z.infer<S> };
    },
  };
}
