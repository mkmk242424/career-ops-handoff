import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JobSource } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { linkedinSource } from '@career-ops/sources';
import { runRowStage } from '../src/runner.ts';
import { createDiscoveryStage } from '../src/stages/discovery.ts';
import { normalizeStage } from '../src/stages/normalize.ts';
import { linkedinHold, triageStage } from '../src/stages/triage.ts';
import { DeferError } from '../src/stage.ts';
import { addSource, fakeNetwork, insertJob, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
const NOW = new Date('2026-10-07T16:00:00Z'); // 12:00 Toronto
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'globex', { id: 'lever:globex', kind: 'lever' });
  await addSource(db, 'js', { id: 'jsearch:main', kind: 'jsearch', config: { queries: [] } });
  await addSource(db, 'li', { id: 'linkedin:main', kind: 'linkedin', config: { session_ok: true } });
});
afterEach(() => close());

const get = async (id: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0]!;
const run = () => runRowStage(normalizeStage as never, makeCtx(db));
const TEXT = 'Build and ship LLM agents for enterprise customers across the company. '.repeat(4);
const liProv = (jobId: string) => ({ linkedin: { source: 'derived', method: 'derived', path: 'p', at: 'a', value: { jobId } } }) as never;
const agg = (jobId: string, over: Record<string, unknown> = {}) =>
  insertJob(db, { sourceId: 'jsearch:main', company: 'Initech', title: 'Applied ML Engineer', descriptionText: TEXT + 'agg', url: `https://js.test/${jobId}`, locations: ['Remote'], provenance: liProv(jobId), ...over } as never);
const li = (id: string, over: Record<string, unknown> = {}) =>
  insertJob(db, { sourceId: 'linkedin:main', sourceJobId: id, company: 'Initech Inc', title: 'ML Engineer (Applied)', descriptionText: TEXT + 'li', url: `https://www.linkedin.com/jobs/view/${id}/`, locations: ['Toronto, ON'], ...over } as never);

describe('normalize: LinkedIn record wins over the aggregator copy', () => {
  it('aggregator copy arriving after the LinkedIn job is its DUPLICATE_SOURCE_ID duplicate', async () => {
    const l = await li('3900002', { firstSeenAt: new Date('2026-10-07T01:00:00Z') });
    await run();
    const a = await agg('3900002', { firstSeenAt: new Date('2026-10-07T02:00:00Z') });
    await run();
    expect((await get(l.id)).status).toBe('VERIFIED');
    expect(await get(a.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: l.id, reasonCode: 'DUPLICATE_SOURCE_ID' });
  });

  it('a VERIFIED (held) aggregator copy is demoted when the LinkedIn job arrives later', async () => {
    const a = await agg('3900003');
    await run();
    expect((await get(a.id)).status).toBe('VERIFIED');
    const l = await li('3900003');
    await run();
    expect((await get(l.id)).status).toBe('VERIFIED');
    expect(await get(a.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: l.id, reasonCode: 'DUPLICATE_SOURCE_ID' });
  });

  it('a different LinkedIn id is not a duplicate', async () => {
    const a = await agg('3900004');
    const l = await li('3900099');
    await run();
    expect((await get(a.id)).status).toBe('VERIFIED');
    expect((await get(l.id)).status).toBe('VERIFIED');
  });

  it('ATS record still wins over both', async () => {
    const posting = { company: 'Acme', title: 'AI Engineer', descriptionText: TEXT };
    const ats = await insertJob(db, { ...posting, sourceId: 'lever:globex', url: 'https://jobs.lever.co/acme/9', firstSeenAt: new Date('2026-10-07T03:00:00Z') });
    const a = await agg('3900005', { ...posting, firstSeenAt: new Date('2026-10-07T02:00:00Z') });
    await run();
    // aggregator copy is a duplicate of the ATS job, not of a LinkedIn job, exactly as before
    expect((await get(ats.id)).status).toBe('VERIFIED');
    expect(await get(a.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id });
  });
});

describe('triage hold for aggregator copies with a pending LinkedIn id', () => {
  const ctx = () => makeCtx(db);
  it('holds while LinkedIn is connected and the copy is fresh', async () => {
    const a = await agg('3900006', { firstSeenAt: new Date(NOW.getTime() - 3_600_000), status: 'VERIFIED' });
    expect(await linkedinHold(a, ctx(), NOW)).toMatch(/waiting for LinkedIn posting 3900006/);
  });
  it('falls back to normal processing after 48 h', async () => {
    const a = await agg('3900007', { firstSeenAt: new Date(NOW.getTime() - 49 * 3_600_000), status: 'VERIFIED' });
    expect(await linkedinHold(a, ctx(), NOW)).toBeNull();
  });
  it('no hold when LinkedIn is paused by a challenge or not connected', async () => {
    const a = await agg('3900008', { firstSeenAt: new Date(NOW.getTime() - 3_600_000), status: 'VERIFIED' });
    await db.update(schema.jobSources).set({ blockedUntil: new Date(NOW.getTime() + 3_600_000) }).where(eq(schema.jobSources.id, 'linkedin:main'));
    expect(await linkedinHold(a, ctx(), NOW)).toBeNull();
    await db.update(schema.jobSources).set({ blockedUntil: null, config: { session_ok: false } }).where(eq(schema.jobSources.id, 'linkedin:main'));
    expect(await linkedinHold(a, ctx(), NOW)).toBeNull();
  });
  it('no hold for jobs without a LinkedIn ref, or once the LinkedIn job is past normalize', async () => {
    const plain = await agg('x', { provenance: {}, firstSeenAt: new Date(NOW.getTime() - 3_600_000) });
    expect(await linkedinHold(plain, ctx(), NOW)).toBeNull();
    const a = await agg('3900009', { firstSeenAt: new Date(NOW.getTime() - 3_600_000), status: 'VERIFIED' });
    await li('3900009', { status: 'VERIFIED' });
    expect(await linkedinHold(a, ctx(), NOW)).toBeNull();
  });
  it('the triage stage defers (no LLM call; the test stub would throw)', async () => {
    const a = await agg('3900010', { status: 'VERIFIED', title: 'Senior AI Engineer', country: 'CA', remotePolicy: 'remote', employmentType: 'full_time' });
    await expect(triageStage.process(a, ctx())).rejects.toBeInstanceOf(DeferError);
  });
});

describe('discovery: pending LinkedIn ids', () => {
  it('passes held aggregator ids (not yet LinkedIn jobs, newest first, inside the window) to the LinkedIn adapter', async () => {
    await agg('3900011', { firstSeenAt: new Date(NOW.getTime() - 2 * 3_600_000), status: 'VERIFIED' });
    await agg('3900012', { firstSeenAt: new Date(NOW.getTime() - 1 * 3_600_000), status: 'VERIFIED' });
    await agg('3900013', { firstSeenAt: new Date(NOW.getTime() - 60 * 3_600_000), status: 'VERIFIED' }); // outside the window
    await agg('3900014', { firstSeenAt: new Date(NOW.getTime() - 1 * 3_600_000), status: 'REJECTED' }); // already judged
    await li('3900011'); // already a LinkedIn job
    let seen: unknown;
    const adapter: JobSource = { ...linkedinSource, async *discover(sctx) { seen = sctx.config.__pendingIds; } };
    await createDiscoveryStage({ http: fakeNetwork().http, now: () => NOW, getAdapter: () => adapter }).tick(makeCtx(db));
    expect(seen).toEqual(['3900012']);
  });

  it('never asks for more ids than the remaining detail-view budget', async () => {
    await db.update(schema.jobSources).set({ config: { session_ok: true, limits: { maxDetailViewsPerDay: 2 } } }).where(eq(schema.jobSources.id, 'linkedin:main'));
    for (const [i, id] of ['3900021', '3900022', '3900023'].entries()) await agg(id, { firstSeenAt: new Date(NOW.getTime() - (3 - i) * 3_600_000), status: 'VERIFIED' });
    let seen: unknown;
    const adapter: JobSource = { ...linkedinSource, async *discover(sctx) { seen = sctx.config.__pendingIds; } };
    await createDiscoveryStage({ http: fakeNetwork().http, now: () => NOW, getAdapter: () => adapter }).tick(makeCtx(db));
    expect(seen).toEqual(['3900023', '3900022']);
  });
});
