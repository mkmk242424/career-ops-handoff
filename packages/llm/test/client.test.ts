import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { defaultSettings, type AgentSettings } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { computeCostUsd, createLlmClient, createMockProvider, type LLMProvider, type PromptSpec } from '../src/index.ts';

const { llmCalls, agentEvents } = schema;
const Out = z.object({ n: z.number() });
const prompt: PromptSpec = { id: 'p', version: 'v1', system: 'sys' };

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => {
  await close();
});
const noSleep = async () => {};
const settingsWith = (dailyUsd: number): AgentSettings => ({ ...defaultSettings(), budget: { ...defaultSettings().budget, dailyUsd } });
const req = { role: 'fast' as const, prompt, user: 'hello', schema: Out };

describe('computeCostUsd', () => {
  it('haiku', () => {
    // 1M in*$1 + 1M out*$5 + 1M cr*$0.10 + 1M cw*$1.25
    expect(computeCostUsd('claude-haiku-4-5', { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 })).toBeCloseTo(7.35, 6);
  });
  it('sonnet-5-5', () => {
    expect(computeCostUsd('claude-sonnet-5-5', { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 1e6, cacheWriteTokens: 0 })).toBeCloseTo(1 + 1 + 0.2, 6);
  });
  it('unknown model → null', () => {
    expect(computeCostUsd('nope', { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeNull();
  });
});

describe('createLlmClient', () => {
  it('records a ledger row on success and resolves model from settings', async () => {
    const provider = createMockProvider({ p: () => ({ n: 1 }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const r = await llm.structured({ ...req, context: {} });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ n: 1 });
    expect(provider.calls[0]?.model).toBe('claude-haiku-4-5');
    const [row] = await db.select().from(llmCalls).where(eq(llmCalls.id, r.callId));
    expect(row).toMatchObject({ role: 'fast', model: 'claude-haiku-4-5', promptId: 'p', promptVersion: 'v1', validation: { ok: true }, inputTokens: 1000, outputTokens: 100 });
    expect(row?.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.costUsd).toBeCloseTo(0.0015, 6);
    expect(await llm.spentTodayUsd()).toBeGreaterThanOrEqual(0.0015);
  });

  it('input hash is stable for identical input and differs when user text changes', async () => {
    const provider = createMockProvider({ p: () => ({ n: 1 }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const a = await llm.structured({ ...req, user: 'same' });
    const b = await llm.structured({ ...req, user: 'same' });
    const c = await llm.structured({ ...req, user: 'other' });
    const hash = async (x: typeof a) => (x.callId ? (await db.select().from(llmCalls).where(eq(llmCalls.id, x.callId)))[0]?.inputHash : null);
    expect(await hash(a)).toBe(await hash(b));
    expect(await hash(a)).not.toBe(await hash(c));
  });

  it('records a ledger row on schema_invalid and emits LLM_OUTPUT_REJECTED', async () => {
    const provider = createMockProvider({ p: () => ({ wrong: true }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const before = (await db.select().from(agentEvents).where(eq(agentEvents.action, 'LLM_OUTPUT_REJECTED'))).length;
    const r = await llm.structured(req);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe('schema_invalid');
    expect(r.callId).toBeTruthy();
    const [row] = await db.select().from(llmCalls).where(eq(llmCalls.id, r.callId!));
    expect(row?.validation?.ok).toBe(false);
    expect(row?.validation?.errors?.length).toBeGreaterThan(0);
    const after = (await db.select().from(agentEvents).where(eq(agentEvents.action, 'LLM_OUTPUT_REJECTED'))).length;
    expect(after).toBe(before + 1);
  });

  it('refusal is recorded and emits LLM_OUTPUT_REJECTED', async () => {
    const provider = createMockProvider({ p: () => ({ kind: 'refusal', category: 'cyber' }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const r = await llm.structured(req);
    expect(r).toMatchObject({ ok: false, error: { kind: 'refusal', category: 'cyber' } });
    const [ev] = await db.select().from(agentEvents).where(eq(agentEvents.action, 'LLM_OUTPUT_REJECTED')).orderBy(agentEvents.id).limit(100);
    expect(ev).toBeTruthy();
  });

  it('retries retryable provider errors 2x then gives up, recording every attempt', async () => {
    let calls = 0;
    const provider: LLMProvider = {
      name: 'flaky',
      async structured() {
        calls++;
        return { ok: false, error: { kind: 'provider_error', retryable: true, message: '429' } };
      },
    };
    const sleeps: number[] = [];
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: async (ms) => void sleeps.push(ms) });
    const before = (await db.select().from(llmCalls)).length;
    const r = await llm.structured({ ...req, user: 'retry-all' });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(r).toMatchObject({ ok: false, error: { kind: 'provider_error' } });
    expect((await db.select().from(llmCalls)).length).toBe(before + 3);
  });

  it('retry succeeds on a later attempt', async () => {
    let calls = 0;
    const provider: LLMProvider = {
      name: 'flaky',
      async structured(r) {
        calls++;
        if (calls < 2) return { ok: false, error: { kind: 'provider_error', retryable: true, message: '503' } };
        return { ok: true, value: { n: 7 } as never, raw: {}, model: r.model, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 } };
      },
    };
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const r = await llm.structured({ ...req, user: 'retry-ok' });
    expect(r).toMatchObject({ ok: true, value: { n: 7 } });
    expect(calls).toBe(2);
  });

  it('does not retry non-retryable errors', async () => {
    let calls = 0;
    const provider: LLMProvider = {
      name: 'bad',
      async structured() {
        calls++;
        return { ok: false, error: { kind: 'provider_error', retryable: false, message: '401' } };
      },
    };
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    await llm.structured({ ...req, user: 'no-retry' });
    expect(calls).toBe(1);
  });

  it('a thrown provider exception is captured as a non-retryable failure and recorded', async () => {
    const provider: LLMProvider = {
      name: 'boom',
      async structured() {
        throw new Error('kaboom');
      },
    };
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    const r = await llm.structured({ ...req, user: 'throws' });
    expect(r).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: false } });
    expect(r.callId).toBeTruthy();
  });
});

describe('budget gate', () => {
  it('blocks BEFORE calling the provider, records no call, emits one BUDGET_EXCEEDED per day', async () => {
    const t = await createTestDb();
    try {
      const provider = createMockProvider({ p: () => ({ n: 1 }) }, { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.6 } });
      const s = settingsWith(1);
      const llm = createLlmClient({ db: t.db, provider, getSettings: () => s, sleep: noSleep });
      expect((await llm.structured(req)).ok).toBe(true); // 0.6
      expect((await llm.structured(req)).ok).toBe(true); // 1.2 (gate checks before the call)
      expect(provider.calls.length).toBe(2);

      const r1 = await llm.structured(req);
      expect(r1).toMatchObject({ ok: false, callId: null, error: { kind: 'budget_exceeded', capUsd: 1 } });
      const r2 = await llm.structured(req);
      expect(r2.ok).toBe(false);
      expect(provider.calls.length).toBe(2); // provider untouched
      expect((await t.db.select().from(llmCalls)).length).toBe(2); // nothing recorded for blocked calls
      const ev = await t.db.select().from(agentEvents).where(eq(agentEvents.action, 'BUDGET_EXCEEDED'));
      expect(ev.length).toBe(1);
      expect(ev[0]?.idempotencyKey).toBe(`budget:${new Date().toISOString().slice(0, 10)}`);
    } finally {
      await t.close();
    }
  });

  it('a new UTC day resets spend', async () => {
    const t = await createTestDb();
    try {
      const provider = createMockProvider({ p: () => ({ n: 1 }) }, { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 5 } });
      const s = settingsWith(1);
      let clock = new Date();
      const llm = createLlmClient({ db: t.db, provider, getSettings: () => s, sleep: noSleep, now: () => clock });
      await llm.structured(req);
      expect((await llm.structured(req)).ok).toBe(false);
      clock = new Date(Date.now() + 36 * 3600_000);
      expect(await llm.spentTodayUsd()).toBe(0);
      expect((await llm.structured(req)).ok).toBe(true);
      const ev = await t.db.select().from(agentEvents).where(eq(agentEvents.action, 'BUDGET_EXCEEDED'));
      expect(ev.length).toBe(1);
    } finally {
      await t.close();
    }
  });
});

describe('createLlmClient with a subscription provider (claude -p)', () => {
  it('caps by daily call count, records model as claude-cli:<model>, ignores the USD cap', async () => {
    const { db: sdb, close: sclose } = await createTestDb();
    try {
      const base = createMockProvider({ p: () => ({ n: 1 }) });
      const provider: LLMProvider = { name: 'claude-cli', billing: 'subscription', structured: (r) => base.structured(r) };
      const settings: AgentSettings = { ...defaultSettings(), budget: { ...defaultSettings().budget, dailyUsd: 0, dailySubscriptionCalls: 2 } };
      const llm = createLlmClient({ db: sdb, provider, getSettings: () => settings, sleep: noSleep });
      const a = await llm.structured(req);
      const b = await llm.structured(req);
      expect(a.ok && b.ok).toBe(true); // a $0 USD cap does not block subscription calls
      const c = await llm.structured(req);
      expect(c).toMatchObject({ ok: false, callId: null, error: { kind: 'budget_exceeded', unit: 'calls', spentTodayUsd: 2, capUsd: 2 } });
      const rows = await sdb.select().from(llmCalls);
      expect(rows.map((r) => r.model)).toEqual(['claude-cli:claude-haiku-4-5', 'claude-cli:claude-haiku-4-5']);
    } finally {
      await sclose();
    }
  });
});

describe('response cache (opt-in)', () => {
  const Cached = z.object({ n: z.number() });
  const creq = (user: string) => ({ role: 'fast' as const, prompt: { id: 'cache-p', version: 'v1', system: 'sys' }, user, schema: Cached });

  it('serves an identical successful request from llm_calls without calling the provider', async () => {
    let n = 0;
    const provider = createMockProvider({ 'cache-p': () => ({ n: ++n }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep, cache: true });
    const a = await llm.structured(creq('cache-same'));
    const b = await llm.structured(creq('cache-same'));
    expect(provider.calls).toHaveLength(1);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.value).toEqual(a.value);
    expect(b.cached).toBe(true);
    expect(b.callId).toBe(a.callId);
    const c = await llm.structured(creq('cache-other'));
    expect(provider.calls).toHaveLength(2);
    expect(c.ok && c.cached).toBeFalsy();
  });

  it('does not cache failures, honours noCache, and is off without the option or with cacheDays 0', async () => {
    let fail = true;
    const provider = createMockProvider({ 'cache-p': () => (fail ? { kind: 'refusal', category: null } : { n: 7 }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep, cache: true });
    expect((await llm.structured(creq('cache-fail'))).ok).toBe(false);
    fail = false;
    expect((await llm.structured(creq('cache-fail'))).ok).toBe(true);
    expect(provider.calls).toHaveLength(2);
    await llm.structured({ ...creq('cache-fail'), noCache: true });
    expect(provider.calls).toHaveLength(3);

    const off = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep });
    await off.structured(creq('cache-fail'));
    expect(provider.calls).toHaveLength(4);
    const zero = createLlmClient({ db, provider, getSettings: () => ({ ...defaultSettings(), budget: { ...defaultSettings().budget, cacheDays: 0 } }), sleep: noSleep, cache: true });
    await zero.structured(creq('cache-fail'));
    expect(provider.calls).toHaveLength(5);
  });

  it('a stored output that no longer fits the schema is a miss', async () => {
    const provider = createMockProvider({ 'cache-p': () => ({ n: 1 }) });
    const llm = createLlmClient({ db, provider, getSettings: () => defaultSettings(), sleep: noSleep, cache: true });
    await llm.structured(creq('cache-schema'));
    const r = await llm.structured({ ...creq('cache-schema'), schema: z.object({ n: z.number(), extra: z.string() }) });
    expect(provider.calls).toHaveLength(2);
    expect(r.ok).toBe(false); // the mock's {n:1} fails the new schema too: a fresh call was made
  });
});
