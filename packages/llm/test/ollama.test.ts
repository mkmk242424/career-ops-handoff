import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createOllamaProvider, ollamaChat, OllamaTransportError, type OllamaChatRequest, type OllamaChatResponse, type OllamaTransport } from '../src/ollama.ts';

const Schema = z.object({ headline: z.string(), score: z.number().int() });
const prompt = { id: 'tailor', version: 't1', system: 'You tailor resumes.' };

/** Transport that returns a canned response and records the request it was handed. */
function fakeTransport(res: OllamaChatResponse | (() => Promise<OllamaChatResponse>)): { transport: OllamaTransport; calls: OllamaChatRequest[] } {
  const calls: OllamaChatRequest[] = [];
  const transport: OllamaTransport = async (req) => {
    calls.push(req);
    return typeof res === 'function' ? res() : res;
  };
  return { transport, calls };
}

const okContent = JSON.stringify({ headline: 'AI Engineer', score: 92 });
const okRes: OllamaChatResponse = { model: 'mistral:7b', message: { role: 'assistant', content: okContent }, done: true, done_reason: 'stop', prompt_eval_count: 120, eval_count: 40 };

describe('ollama provider', () => {
  it('sends a JSON-schema-constrained chat and validates the output', async () => {
    const { transport, calls } = fakeTransport(okRes);
    const p = createOllamaProvider({ transport });
    expect(p.name).toBe('ollama');
    expect(p.billing).toBe('metered');
    const res = await p.structured({ model: 'mistral:7b', prompt, user: 'JOB TEXT', schema: Schema });
    expect(res).toMatchObject({ ok: true, value: { headline: 'AI Engineer', score: 92 }, model: 'ollama:mistral:7b' });
    if (res.ok) {
      expect(res.usage.costUsd).toBe(0); // local = no per-token price
      expect(res.usage.inputTokens).toBe(120);
      expect(res.usage.outputTokens).toBe(40);
    }
    // The request constrains output to the schema and carries system + user as separate messages.
    const req = calls[0]!;
    expect(req.stream).toBe(false);
    expect(req.format).toMatchObject({ type: 'object' });
    expect(req.messages[0]).toMatchObject({ role: 'system', content: 'You tailor resumes.' });
    expect(req.messages[1]).toMatchObject({ role: 'user', content: 'JOB TEXT' });
    expect(req.options?.num_ctx).toBe(8192);
  });

  it('drops large string bounds from the grammar (they crash the runner) but still enforces them on the output', async () => {
    const Long = z.object({ answer: z.string().max(4000).nullable(), reason: z.string().max(400) });
    const { transport, calls } = fakeTransport({ ...okRes, message: { role: 'assistant', content: JSON.stringify({ answer: 'x'.repeat(4001), reason: 'r' }) } });
    const res = await createOllamaProvider({ transport }).structured({ model: 'mistral:7b', prompt, user: 'Q', schema: Long });
    const fmt = JSON.stringify(calls[0]!.format);
    expect(fmt).not.toContain('"maxLength":4000');
    expect(fmt).toContain('"maxLength":400'); // small bounds stay in the grammar
    expect(res.ok).toBe(false); // the 4001-char answer is still rejected by the zod schema
  });

  it('passes num_ctx / keep_alive / num_predict overrides through', async () => {
    const { transport, calls } = fakeTransport(okRes);
    const p = createOllamaProvider({ transport, numCtx: 4096, keepAlive: '30m' });
    await p.structured({ model: 'm', prompt, user: 'x', schema: Schema, maxTokens: 700 });
    expect(calls[0]!.options).toMatchObject({ num_ctx: 4096, num_predict: 700 });
    expect(calls[0]!.keep_alive).toBe('30m');
  });

  it('rejects non-JSON output as schema_invalid', async () => {
    const { transport } = fakeTransport({ message: { content: 'Sure! Here is your resume...' }, done: true });
    const res = await createOllamaProvider({ transport }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'schema_invalid' } });
  });

  it('rejects JSON that does not match the schema', async () => {
    const { transport } = fakeTransport({ message: { content: JSON.stringify({ headline: 'x', score: 'high' }) }, done: true });
    const res = await createOllamaProvider({ transport }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'schema_invalid' } });
  });

  it('maps length-truncation to truncated', async () => {
    const { transport } = fakeTransport({ message: { content: '{"headline":"x"' }, done_reason: 'length' });
    const res = await createOllamaProvider({ transport }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'truncated' } });
  });

  it('maps a connection failure to a retryable provider_error (strict local: parks, never Claude)', async () => {
    const transport: OllamaTransport = async () => {
      throw new OllamaTransportError('ollama connection failed: ECONNREFUSED', 'connection');
    };
    const res = await createOllamaProvider({ transport }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: true } });
    expect(res.model).toBe('ollama:m');
  });

  it('maps a timeout to a retryable provider_error', async () => {
    const transport: OllamaTransport = async () => {
      throw new OllamaTransportError('ollama timed out after 180000ms', 'timeout');
    };
    const res = await createOllamaProvider({ transport }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: true } });
  });

  it('maps a missing model (404) to a non-retryable provider_error', async () => {
    const transport: OllamaTransport = async () => {
      throw new OllamaTransportError('ollama HTTP 404: model "foo" not found', 'http', 404, true);
    };
    const res = await createOllamaProvider({ transport }).structured({ model: 'foo', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: false } });
  });

  it('ollamaChat forwards images for vision models', async () => {
    const { transport, calls } = fakeTransport({ message: { content: JSON.stringify({ headline: 'x', score: 1 }) }, done: true });
    const res = await ollamaChat({ transport }, { model: 'qwen2.5vl:7b', system: 'look', user: 'describe', schema: Schema, images: ['BASE64DATA'] });
    expect(res.ok).toBe(true);
    expect(calls[0]!.messages[1]!.images).toEqual(['BASE64DATA']);
  });
});
