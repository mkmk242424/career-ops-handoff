import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defaultSettings } from '@career-ops/core';
import type { Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, type LLMProvider, type PromptSpec } from '../src/index.ts';
import { usageLimitResumeAt } from '../src/claude-cli.ts';

const prompt: PromptSpec = { id: 'p', version: 'v1', system: 'sys' };
const req = { role: 'fast' as const, prompt, user: 'hello', schema: z.object({ n: z.number() }) };

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => {
  await close();
});

describe('usageLimitResumeAt', () => {
  const now = new Date('2026-10-07T07:00:00Z'); // 03:00 in Toronto (EDT, UTC-4)
  it('parses the reset time in the stated time zone', () => {
    const at = usageLimitResumeAt("claude -p error: success 429 You've hit your session limit · resets 4:30am (America/Toronto)", now);
    expect(at?.toISOString()).toBe('2026-10-07T08:31:00.000Z');
  });
  it('rolls to tomorrow when the reset time already passed today', () => {
    const at = usageLimitResumeAt("You've hit your session limit · resets 2am (America/Toronto)", now);
    expect(at?.toISOString()).toBe('2026-10-08T06:01:00.000Z');
  });
  it('pm times', () => {
    expect(usageLimitResumeAt("You've hit your usage limit · resets 1:15pm (UTC)", now)?.toISOString()).toBe('2026-10-07T13:16:00.000Z');
  });
  it('falls back to one hour when no reset time is given', () => {
    expect(usageLimitResumeAt('Usage limit reached', now)?.toISOString()).toBe('2026-10-07T08:00:00.000Z');
  });
  it('ignores ordinary errors', () => {
    expect(usageLimitResumeAt('claude -p error: 529 overloaded', now)).toBeNull();
  });
});

describe('usage-limit circuit breaker', () => {
  it('stops calling the provider until the reset, reports a deferral, and does not burn the daily cap', async () => {
    let calls = 0;
    let clock = new Date('2026-10-07T07:00:00Z');
    const pauseUntil = '2026-10-07T08:31:00.000Z';
    const provider: LLMProvider = {
      name: 'cli',
      billing: 'subscription',
      async structured(r) {
        calls++;
        if (clock.toISOString() < pauseUntil) {
          return { ok: false, model: r.model, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }, error: { kind: 'provider_error', retryable: false, message: 'session limit', pauseUntil } };
        }
        return { ok: true, value: { n: 1 } as never, raw: {}, model: r.model, usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } };
      },
    };
    const settings = { ...defaultSettings(), budget: { ...defaultSettings().budget, dailySubscriptionCalls: 2 } };
    const llm = createLlmClient({ db, provider, getSettings: () => settings, sleep: async () => {}, now: () => clock });

    const first = await llm.structured(req);
    expect(first).toMatchObject({ ok: false, error: { kind: 'budget_exceeded', unit: 'rate_limit', retryAt: pauseUntil } });
    expect(calls).toBe(1); // not retried

    for (let i = 0; i < 5; i++) expect((await llm.structured(req)).ok).toBe(false);
    expect(calls).toBe(1); // breaker open: provider never called

    clock = new Date('2026-10-07T08:32:00Z');
    // The refused call did not count toward the cap of 2, so two real calls still fit.
    expect((await llm.structured(req)).ok).toBe(true);
    expect((await llm.structured(req)).ok).toBe(true);
    expect(await llm.structured(req)).toMatchObject({ ok: false, error: { kind: 'budget_exceeded', unit: 'calls' } });
    expect(calls).toBe(3);
  });
});
