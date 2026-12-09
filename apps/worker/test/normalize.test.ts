import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, transitionJob, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { runRowStage } from '../src/runner.ts';
import { finishNormalizeStage, normalizeStage } from '../src/stages/normalize.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
  await addSource(db, 'lever');
});
afterEach(() => close());

const get = async (id: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0]!;
const run = () => runRowStage(normalizeStage as never, makeCtx(db));

describe('normalize stage', () => {
  it('verifies a unique job: DISCOVERED -> NORMALIZED -> VERIFIED with verified_at', async () => {
    const j = await insertJob(db);
    expect(await run()).toBe(1);
    const row = await get(j.id);
    expect(row.status).toBe('VERIFIED');
    expect(row.verifiedAt).toBeInstanceOf(Date);
    const hist = await db.select().from(schema.jobStatusHistory).where(eq(schema.jobStatusHistory.jobId, j.id));
    expect(hist.map((h) => h.toStatus).sort()).toEqual(['NORMALIZED', 'VERIFIED']);
    const actions = (await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.jobId, j.id))).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['JOB_NORMALIZED', 'JOB_VERIFIED']));
  });

  it('(a) duplicate canonical URL; the earliest first_seen stays the original', async () => {
    const early = await insertJob(db, { url: 'https://x.com/j/1?utm_source=a', firstSeenAt: new Date('2026-01-01') });
    const late = await insertJob(db, { url: 'https://x.com/j/1', sourceId: 'greenhouse:lever', title: 'Different', firstSeenAt: new Date('2026-02-01') });
    await run();
    const e = await get(early.id);
    const l = await get(late.id);
    expect(e.status).toBe('VERIFIED');
    expect(l).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_URL', duplicateOf: early.id });
    const actions = (await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.jobId, late.id))).map((x) => x.action);
    expect(actions).toContain('JOB_DEDUPLICATED');
  });

  it.each(['EXPIRED', 'FAILED', 'DUPLICATE'] as const)('never treats a %s job as the original', async (status) => {
    const gone = await insertJob(db, { url: 'https://x.com/j/7', title: 'AI Engineer', status, reasonCode: status === 'FAILED' ? 'MAX_ATTEMPTS' : status === 'EXPIRED' ? 'NOT_SEEN_IN_FEED' : 'DUPLICATE_URL', firstSeenAt: new Date('2026-01-01') });
    const repost = await insertJob(db, { url: 'https://x.com/j/7', title: 'AI Engineer', firstSeenAt: new Date('2026-02-01') });
    await run();
    expect((await get(gone.id)).status).toBe(status);
    expect((await get(repost.id)).status).toBe('VERIFIED');
  });

  it('a repost of a REJECTED job is still a duplicate of it', async () => {
    const judged = await insertJob(db, { url: 'https://x.com/j/8', status: 'REJECTED', reasonCode: 'LOW_RELEVANCE', firstSeenAt: new Date('2026-01-01') });
    const repost = await insertJob(db, { url: 'https://x.com/j/8', firstSeenAt: new Date('2026-02-01') });
    await run();
    expect(await get(repost.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_URL', duplicateOf: judged.id });
  });

  it('(b) duplicate fingerprint across sources', async () => {
    const a = await insertJob(db, { company: 'Acme Inc', title: 'AI Engineer', locations: ['Toronto, ON'], firstSeenAt: new Date('2026-01-01') });
    const b = await insertJob(db, {
      company: 'Acme Inc',
      title: 'AI  Engineer',
      locations: ['Toronto, Ontario, Canada'],
      sourceId: 'greenhouse:lever',
      firstSeenAt: new Date('2026-01-02'),
    });
    await run();
    expect((await get(a.id)).status).toBe('VERIFIED');
    expect(await get(b.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_FINGERPRINT', duplicateOf: a.id });
  });

  it('(c) same description: dup within same company, not across companies', async () => {
    const text = 'Build and ship LLM agents for enterprise customers. '.repeat(5);
    const orig = await insertJob(db, { company: 'Acme', title: 'Role A', descriptionText: text, firstSeenAt: new Date('2026-01-01') });
    const dup = await insertJob(db, { company: 'ACME.', title: 'Role B', descriptionText: text, locations: ['Berlin'], sourceId: 'greenhouse:lever', firstSeenAt: new Date('2026-01-02') });
    const other = await insertJob(db, { company: 'Globex', title: 'Role C', descriptionText: text, locations: ['Paris'], firstSeenAt: new Date('2026-01-03') });
    await run();
    expect((await get(orig.id)).status).toBe('VERIFIED');
    expect(await get(dup.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_DESCRIPTION', duplicateOf: orig.id });
    expect((await get(other.id)).status).toBe('VERIFIED');
  });

  it('finish stage rescues a row stranded in NORMALIZED', async () => {
    const j = await insertJob(db);
    await transitionJob(db, { jobId: j.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'system', summary: 'x' });
    expect(await runRowStage(finishNormalizeStage as never, makeCtx(db))).toBe(1);
    expect((await get(j.id)).status).toBe('VERIFIED');
  });
});
