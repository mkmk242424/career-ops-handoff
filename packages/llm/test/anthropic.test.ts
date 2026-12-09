import { describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { createAnthropicProvider, type AnthropicLike } from '../src/index.ts';

const Out = z.object({ n: z.number() });
const prompt = { id: 'p', version: 'v1', system: 'SYSTEM' };
const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 };

function fake(result: unknown | (() => never)) {
  const parse = vi.fn(async (_p?: Record<string, unknown>) => {
    if (typeof result === 'function') return (result as () => never)();
    return result;
  });
  return { client: { messages: { parse } } as unknown as AnthropicLike, parse };
}
const call = (client: AnthropicLike, model = 'claude-haiku-4-5', extra: Record<string, unknown> = {}) =>
  createAnthropicProvider({ client, warn: () => {} }).structured({ model, prompt, user: 'u', schema: Out, ...extra });

describe('createAnthropicProvider', () => {
  it('success: maps parsed output + usage + cost, builds the request', async () => {
    const { client, parse } = fake({ stop_reason: 'end_turn', parsed_output: { n: 3 }, usage });
    const r = await call(client);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ n: 3 });
    expect(r.usage).toMatchObject({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000 });
    // 1000*1 + 200*5 + 5000*0.10 = 2500 per-1M → 0.0025
    expect(r.usage.costUsd).toBeCloseTo(0.0025, 8);

    const p = parse.mock.calls[0]![0] as Record<string, any>;
    expect(p.model).toBe('claude-haiku-4-5');
    expect(p.system).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }]);
    expect(p.messages).toEqual([{ role: 'user', content: 'u' }]);
    expect(p.output_config.format).toBeTruthy();
    expect(p.output_config.effort).toBeUndefined(); // haiku: no effort
    expect(p.thinking).toBeUndefined();
    expect(p.tool_choice).toBeUndefined();
    expect(p.tools).toBeUndefined();
  });

  it('sonnet-5-5 sends effort medium and never thinking:disabled', async () => {
    const { client, parse } = fake({ stop_reason: 'end_turn', parsed_output: { n: 1 }, usage });
    await call(client, 'claude-sonnet-5-5');
    const p = parse.mock.calls[0]![0] as Record<string, any>;
    expect(p.output_config.effort).toBe('medium');
    expect(p.thinking).toBeUndefined();
  });

  it('webSearch adds the server tool on sonnet and is rejected on haiku', async () => {
    const { client, parse } = fake({ stop_reason: 'end_turn', parsed_output: { n: 1 }, usage });
    await call(client, 'claude-sonnet-5-5', { webSearch: { maxUses: 3 } });
    expect((parse.mock.calls[0]![0] as any).tools).toEqual([{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }]);

    const h = fake({});
    const r = await call(h.client, 'claude-haiku-4-5', { webSearch: { maxUses: 3 } });
    expect(r).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: false } });
    expect(h.parse).not.toHaveBeenCalled();
  });

  it('refusal → {kind:refusal, category}', async () => {
    const { client } = fake({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, parsed_output: null, usage });
    expect(await call(client)).toMatchObject({ ok: false, error: { kind: 'refusal', category: 'cyber' } });
    const nocat = fake({ stop_reason: 'refusal', parsed_output: null, usage });
    expect(await call(nocat.client)).toMatchObject({ ok: false, error: { kind: 'refusal', category: null } });
  });

  it('max_tokens → truncated', async () => {
    const { client } = fake({ stop_reason: 'max_tokens', parsed_output: null, usage });
    expect(await call(client)).toMatchObject({ ok: false, error: { kind: 'truncated' } });
  });

  it('null parsed_output → schema_invalid (with usage retained)', async () => {
    const { client } = fake({ stop_reason: 'end_turn', parsed_output: null, usage });
    const r = await call(client);
    expect(r).toMatchObject({ ok: false, error: { kind: 'schema_invalid' } });
    expect(r.usage?.outputTokens).toBe(200);
  });

  it('parsed_output failing our schema → schema_invalid with issue paths', async () => {
    const { client } = fake({ stop_reason: 'end_turn', parsed_output: { n: 'x' }, usage });
    const r = await call(client);
    expect(r.ok).toBe(false);
    if (r.ok || r.error.kind !== 'schema_invalid') throw new Error('expected schema_invalid');
    expect(r.error.issues[0]).toMatch(/^n:/);
  });

  it('unknown model: warns and records cost 0', async () => {
    const warn = vi.fn();
    const { client } = fake({ stop_reason: 'end_turn', parsed_output: { n: 1 }, usage });
    const r = await createAnthropicProvider({ client, warn }).structured({ model: 'mystery-1', prompt, user: 'u', schema: Out });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage.costUsd).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  describe('SDK error mapping', () => {
    const mk = (Cls: any, status: number | undefined) => {
      const err = status === undefined ? new Cls({ message: 'conn' }) : new Cls(status, { type: 'error', error: { type: 'x', message: 'm' } }, 'm', new Headers());
      return fake(() => {
        throw err;
      });
    };
    it('RateLimitError → retryable', async () => {
      expect(await call(mk(Anthropic.RateLimitError, 429).client)).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: true } });
    });
    it('InternalServerError → retryable', async () => {
      expect(await call(mk(Anthropic.InternalServerError, 500).client)).toMatchObject({ error: { retryable: true } });
    });
    it('APIConnectionError → retryable', async () => {
      expect(await call(mk(Anthropic.APIConnectionError, undefined).client)).toMatchObject({ error: { retryable: true } });
    });
    it('BadRequestError / AuthenticationError → not retryable', async () => {
      expect(await call(mk(Anthropic.BadRequestError, 400).client)).toMatchObject({ error: { retryable: false } });
      expect(await call(mk(Anthropic.AuthenticationError, 401).client)).toMatchObject({ error: { retryable: false } });
    });
    it('non-API SDK error (structured-output parse failure) → schema_invalid', async () => {
      const { client } = fake(() => {
        throw new Anthropic.AnthropicError('Failed to parse structured output');
      });
      expect(await call(client)).toMatchObject({ ok: false, error: { kind: 'schema_invalid' } });
    });
    it('unknown exception → non-retryable provider_error', async () => {
      const { client } = fake(() => {
        throw new TypeError('boom');
      });
      expect(await call(client)).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: false, message: 'boom' } });
    });
  });
});
