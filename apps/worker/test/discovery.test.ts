import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimJobs, releaseLease, schema, type Db } from '@career-ops/db';
import { greenhouseSource, sourceApiHost } from '@career-ops/sources';
import { createTestDb } from '@career-ops/db/testing';
import { createDiscoveryStage, errorBackoffMs } from '../src/stages/discovery.ts';
import { createExpireStage } from '../src/stages/expire.ts';
import { addSource, fakeClock, fakeNetwork, ghBoard, makeCtx, LONG_DESC, type GhJob } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
});
afterEach(() => close());

const events = (action: string) => db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, action));

describe('discovery stage', () => {
  it('inserts new jobs, skips unchanged responses, and records updates', async () => {
    const net = fakeNetwork();
    const clock = fakeClock();
    const stage = createDiscoveryStage({ http: net.http, now: clock.now });
    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'AI Engineer' }, { id: 2, title: 'Staff Engineer' }]) });

    const r1 = await stage.tick(makeCtx(db));
    expect(r1.counters).toMatchObject({ sources_scanned: 1, jobs_discovered: 2, jobs_updated: 0 });
    const rows = await db.select().from(schema.jobs);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: 'DISCOVERED', company: 'acme', sourceId: 'greenhouse:acme' });
    expect(rows[0]!.fingerprint).toHaveLength(64);
    expect(Object.values(rows[0]!.provenance)[0]!.snapshotSha).toHaveLength(64);
    expect(await db.select().from(schema.jobSnapshots)).toHaveLength(2);
    expect(await events('JOB_DISCOVERED')).toHaveLength(2);

    const seenBefore = rows.find((r) => r.sourceJobId === '1')!.lastSeenAt;
    const r2 = await stage.tick(makeCtx(db));
    expect(r2.counters).toMatchObject({ sources_scanned: 1, jobs_discovered: 0, jobs_updated: 0 });
    expect(await db.select().from(schema.jobs)).toHaveLength(2);
    const scanned = await events('SOURCE_SCANNED');
    expect(scanned).toHaveLength(2);
    expect(scanned[1]!.evidence).toMatchObject({ unchangedResponse: true, unchanged: 2 });
    const after = (await db.select().from(schema.jobs).where(eq(schema.jobs.sourceJobId, '1')))[0]!;
    expect(after.lastSeenAt.getTime()).toBeGreaterThan(seenBefore.getTime());

    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'AI Engineer', content: LONG_DESC + ' New benefits paragraph.' }, { id: 2, title: 'Staff Engineer' }]) });
    const r3 = await stage.tick(makeCtx(db));
    expect(r3.counters).toMatchObject({ jobs_discovered: 0, jobs_updated: 1 });
    expect(await events('JOB_UPDATED')).toHaveLength(1);
    expect(await db.select().from(schema.jobSnapshots)).toHaveLength(3);
    const changed = (await db.select().from(schema.jobs).where(eq(schema.jobs.sourceJobId, '1')))[0]!;
    expect(changed.descriptionText).toContain('New benefits paragraph');
    expect(changed.status).toBe('DISCOVERED');

    const src = (await db.select().from(schema.jobSources))[0]!;
    expect(src).toMatchObject({ consecutiveFailures: 0, lastError: null });
    expect(src.lastResponseHash).toHaveLength(64);
  });

  it('records a block, backs off, and still scans sources on a different host', async () => {
    await addSource(db, 'other', { kind: 'ashby' });
    const net = fakeNetwork();
    const clock = fakeClock();
    const stage = createDiscoveryStage({
      http: net.http,
      now: clock.now,
      getAdapter: () => greenhouseSource,
      apiHostOf: (k) => (k === 'ashby' ? 'api.ashby.test' : sourceApiHost(k)),
    });
    net.routes.set('acme', { status: 429, headers: { 'retry-after': '7200' } });
    net.routes.set('other', { json: ghBoard([{ id: 9, title: 'Other Role' }]) });

    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 1, sources_blocked: 1, jobs_discovered: 1 });
    const blocked = await db.select().from(schema.blockedEvents);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ sourceId: 'greenhouse:acme', httpStatus: 429 });
    const src = (await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'greenhouse:acme')))[0]!;
    expect(src.consecutiveFailures).toBe(1);
    // 6h * 2^0 = 6h beats Retry-After of 2h
    expect(src.blockedUntil!.getTime()).toBeGreaterThan(Date.parse('2026-10-06T05:59:00Z'));
    expect(await events('SOURCE_BLOCKED')).toHaveLength(1);

    // While blocked it is not retried.
    const before = net.calls.length;
    await stage.tick(makeCtx(db));
    expect(net.calls.slice(before).filter((u) => u.includes('/acme/'))).toHaveLength(0);
  });

  it('a block on one host skips and backs off every other source on that host', async () => {
    await addSource(db, 'b');
    await addSource(db, 'c');
    const net = fakeNetwork();
    const stage = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    net.routes.set('acme', { status: 429 });
    net.routes.set('b', { json: ghBoard([{ id: 1, title: 'B Role' }]) });
    net.routes.set('c', { json: ghBoard([{ id: 1, title: 'C Role' }]) });

    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 0, sources_blocked: 1, sources_skipped_host_blocked: 2, jobs_discovered: 0 });
    expect(net.calls.filter((u) => /boards\/(b|c)\/jobs/.test(u))).toHaveLength(0);
    const all = await db.select().from(schema.jobSources);
    expect(all).toHaveLength(3);
    for (const src of all) expect(src.blockedUntil).not.toBeNull();
    // siblings are not charged a failure of their own
    expect(all.find((x) => x.id === 'greenhouse:b')!.consecutiveFailures).toBe(0);
    const ev = await events('SOURCE_BLOCKED');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.evidence).toMatchObject({ host: 'boards-api.greenhouse.io', sourcesBlocked: 3 });
    expect(ev[0]!.summary).toContain('boards-api.greenhouse.io');
  });

  it('counts non-block errors and keeps going', async () => {
    const net = fakeNetwork();
    const stage = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    net.routes.set('acme', { throw: new Error('socket hang up') });
    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 0, source_errors: 1 });
    const src = (await db.select().from(schema.jobSources))[0]!;
    expect(src).toMatchObject({ consecutiveFailures: 1, lastError: 'socket hang up' });
    expect(await events('SOURCE_ERROR')).toHaveLength(1);
    // non-block errors back off too: 15 min after the first failure, doubling, capped at 24h
    expect(src.blockedUntil!.getTime() - src.lastRunAt!.getTime()).toBe(15 * 60_000);
    const before = net.calls.length;
    await createDiscoveryStage({ http: net.http, now: fakeClock().now }).tick(makeCtx(db));
    expect(net.calls.length).toBe(before);
  });

  it('errorBackoffMs doubles and caps at 24h', () => {
    expect([1, 2, 3, 4].map(errorBackoffMs)).toEqual([15, 30, 60, 120].map((m) => m * 60_000));
    expect(errorBackoffMs(20)).toBe(24 * 3_600_000);
  });

  it('honours CAREER_OPS_SOURCE_LIMIT', async () => {
    await addSource(db, 'b');
    await addSource(db, 'c');
    const net = fakeNetwork();
    for (const s of ['acme', 'b', 'c']) net.routes.set(s, { json: ghBoard([{ id: 1, title: 'X' }]) });
    process.env.CAREER_OPS_SOURCE_LIMIT = '2';
    try {
      const r = await createDiscoveryStage({ http: net.http, now: fakeClock().now }).tick(makeCtx(db));
      expect(r.counters!.sources_scanned).toBe(2);
    } finally {
      delete process.env.CAREER_OPS_SOURCE_LIMIT;
    }
  });
});

describe('discovery: reappearing and changed postings', () => {
  const setStatus = (id: string, status: string, reasonCode: string | null = null) =>
    db.update(schema.jobs).set({ status: status as never, reasonCode: reasonCode as never }).where(eq(schema.jobs.id, id));
  const jobBy = async (sourceJobId: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.sourceJobId, sourceJobId)))[0]!;

  it('reopens an EXPIRED job that reappears in the changed-response path', async () => {
    const net = fakeNetwork();
    const clock = fakeClock();
    const discovery = createDiscoveryStage({ http: net.http, now: clock.now });
    const expire = createExpireStage();
    const both = [{ id: 1, title: 'Stays' }, { id: 2, title: 'Goes Away' }];
    net.routes.set('acme', { json: ghBoard(both) });
    await discovery.tick(makeCtx(db));
    net.routes.set('acme', { json: ghBoard([both[0]!]) });
    await discovery.tick(makeCtx(db));
    await discovery.tick(makeCtx(db));
    await expire.tick(makeCtx(db));
    expect((await jobBy('2')).status).toBe('EXPIRED');

    net.routes.set('acme', { json: ghBoard(both) });
    const r = await discovery.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ jobs_reopened: 1, jobs_discovered: 0 });
    const reopened = await jobBy('2');
    expect(reopened.status).toBe('DISCOVERED');
    const ev = (await events('JOB_DISCOVERED')).filter((e) => e.jobId === reopened.id);
    expect(ev.some((e) => e.summary.includes('REAPPEARED'))).toBe(true);
    expect((await jobBy('1')).lastSeenAt.getTime()).toBeGreaterThan(reopened.firstSeenAt.getTime());
  });

  it('reopens an EXPIRED job that reappears in the unchanged-response path and bumps every listed status', async () => {
    const net = fakeNetwork();
    const discovery = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'A' }, { id: 2, title: 'B' }, { id: 3, title: 'C' }]) });
    await discovery.tick(makeCtx(db));
    const [j1, j2, j3] = [await jobBy('1'), await jobBy('2'), await jobBy('3')];
    await setStatus(j1.id, 'EXPIRED', 'NOT_SEEN_IN_FEED');
    await setStatus(j2.id, 'REJECTED', 'TITLE_NEGATIVE');
    await setStatus(j3.id, 'TRIAGED');
    const r = await discovery.tick(makeCtx(db)); // identical response -> unchanged path
    expect(r.counters).toMatchObject({ jobs_reopened: 1 });
    expect((await jobBy('1')).status).toBe('DISCOVERED');
    expect((await jobBy('2')).status).toBe('REJECTED');
    expect((await jobBy('3')).status).toBe('TRIAGED');
    for (const j of [j1, j2, j3]) expect((await jobBy(j.sourceJobId)).lastSeenAt.getTime()).toBeGreaterThan(j.lastSeenAt.getTime());
  });

  async function seedAndChange(status: string, reasonCode: string | null, changed: GhJob) {
    const net = fakeNetwork();
    const stage = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'AI Engineer' }]) });
    await stage.tick(makeCtx(db));
    const before = await jobBy('1');
    if (status !== 'DISCOVERED') await setStatus(before.id, status, reasonCode);
    net.routes.set('acme', { json: ghBoard([changed]) });
    const r = await stage.tick(makeCtx(db));
    return { before, after: await jobBy('1'), r, stage, net };
  }
  const CHANGED: GhJob = { id: 1, title: 'AI Engineer II', content: LONG_DESC + ' Brand new responsibilities.' };

  it.each(['DISCOVERED', 'NORMALIZED', 'VERIFIED'])('(a) %s: content and identity are updated in place', async (status) => {
    const { before, after, r } = await seedAndChange(status, null, CHANGED);
    expect(r.counters).toMatchObject({ jobs_updated: 1 });
    expect(after.status).toBe(status);
    expect(after.title).toBe('AI Engineer II');
    expect(after.descriptionText).toContain('Brand new responsibilities');
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('(b) REJECTED for a data-derived reason is re-triaged: back to VERIFIED with CONTENT_CHANGED', async () => {
    const { after, r } = await seedAndChange('REJECTED', 'LOW_RELEVANCE', CHANGED);
    expect(r.counters).toMatchObject({ jobs_updated: 1 });
    expect(after).toMatchObject({ status: 'VERIFIED', reasonCode: 'CONTENT_CHANGED', reasonDetail: 'CONTENT_CHANGED', title: 'AI Engineer II' });
    expect(after.descriptionText).toContain('Brand new responsibilities');
    const hist = await db.select().from(schema.jobStatusHistory).where(eq(schema.jobStatusHistory.jobId, after.id));
    expect(hist.some((h) => h.fromStatus === 'REJECTED' && h.toStatus === 'VERIFIED')).toBe(true);
    const ev = (await events('STATUS_CHANGED')).filter((e) => e.jobId === after.id);
    expect(ev.some((e) => /re-triaging/i.test(e.summary))).toBe(true);
  });

  it.each([
    ['TRIAGED', null],
    ['EVALUATED', null],
    ['REJECTED', 'HUMAN_OVERRIDE'],
    ['DUPLICATE', 'DUPLICATE_URL'],
  ])('(c) %s (%s): snapshot + description stored, identity untouched, JOB_UPDATED with changedFields', async (status, reason) => {
    const { before, after, r } = await seedAndChange(status, reason, CHANGED);
    expect(r.counters).toMatchObject({ jobs_updated: 1 });
    expect(after.status).toBe(status);
    expect(after.title).toBe(before.title);
    expect(after.canonicalUrl).toBe(before.canonicalUrl);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.descriptionText).toContain('Brand new responsibilities');
    expect(after.descHash).not.toBe(before.descHash);
    expect(await db.select().from(schema.jobSnapshots).where(eq(schema.jobSnapshots.jobId, after.id))).toHaveLength(2);
    const ev = (await events('JOB_UPDATED')).filter((e) => e.jobId === after.id);
    expect(ev).toHaveLength(1);
    expect((ev[0]!.evidence as { changedFields: string[] }).changedFields).toEqual(expect.arrayContaining(['descriptionText']));
  });

  it('skips the content update while the row is leased, retries next scan', async () => {
    const net = fakeNetwork();
    const stage = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'AI Engineer' }]) });
    await stage.tick(makeCtx(db));
    const before = await jobBy('1');
    const [claimed] = await claimJobs(db, { status: 'DISCOVERED', owner: 'w:normalize', limit: 1, leaseMs: 60_000 });
    expect(claimed!.id).toBe(before.id);

    net.routes.set('acme', { json: ghBoard([CHANGED]) });
    const r1 = await stage.tick(makeCtx(db));
    expect(r1.counters).toMatchObject({ jobs_updated: 0, jobs_update_deferred: 1 });
    const mid = await jobBy('1');
    expect(mid.title).toBe(before.title);
    expect(mid.descriptionText).toBe(before.descriptionText);
    expect(mid.lastSeenAt.getTime()).toBeGreaterThan(before.lastSeenAt.getTime());
    // the response hash is not recorded, so the next scan re-extracts instead of skipping as "unchanged"
    expect((await db.select().from(schema.jobSources))[0]!.lastResponseHash).toBeNull();

    await releaseLease(db, 'jobs', before.id, 'w:normalize');
    const r2 = await stage.tick(makeCtx(db));
    expect(r2.counters).toMatchObject({ jobs_updated: 1, jobs_update_deferred: 0 });
    expect((await jobBy('1')).descriptionText).toContain('Brand new responsibilities');
  });
});

describe('expire stage', () => {
  it('expires a job only after it is missing from two consecutive scans', async () => {
    const net = fakeNetwork();
    const clock = fakeClock();
    const discovery = createDiscoveryStage({ http: net.http, now: clock.now });
    const expire = createExpireStage();
    const both = [{ id: 1, title: 'Stays' }, { id: 2, title: 'Goes Away' }];
    net.routes.set('acme', { json: ghBoard(both) });
    await discovery.tick(makeCtx(db));
    await expire.tick(makeCtx(db));

    net.routes.set('acme', { json: ghBoard([both[0]!]) });
    await discovery.tick(makeCtx(db)); // scan 2: missing once
    const r2 = await expire.tick(makeCtx(db));
    expect(r2.counters!.jobs_expired).toBe(0);

    await discovery.tick(makeCtx(db)); // scan 3: missing twice (unchanged response path)
    const r3 = await expire.tick(makeCtx(db));
    expect(r3.counters!.jobs_expired).toBe(1);
    const jobs = await db.select().from(schema.jobs);
    expect(jobs.find((j) => j.sourceJobId === '2')).toMatchObject({ status: 'EXPIRED', reasonCode: 'NOT_SEEN_IN_FEED' });
    expect(jobs.find((j) => j.sourceJobId === '1')!.status).toBe('DISCOVERED');
    expect(await events('JOB_EXPIRED')).toHaveLength(1);
    // idempotent
    expect((await expire.tick(makeCtx(db))).counters!.jobs_expired).toBe(0);
  });

  it('never mass-expires on an empty feed', async () => {
    const net = fakeNetwork();
    const discovery = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    const expire = createExpireStage();
    net.routes.set('acme', { json: ghBoard([{ id: 1, title: 'A' }]) });
    await discovery.tick(makeCtx(db));
    net.routes.set('acme', { json: ghBoard([]) });
    await discovery.tick(makeCtx(db));
    await discovery.tick(makeCtx(db));
    expect((await expire.tick(makeCtx(db))).counters!.jobs_expired).toBe(0);
    expect((await db.select().from(schema.jobs))[0]!.status).toBe('DISCOVERED');
  });
});
