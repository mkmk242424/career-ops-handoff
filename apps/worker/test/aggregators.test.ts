import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createHttpClient } from '@career-ops/sources';
import { runRowStage } from '../src/runner.ts';
import { createDiscoveryStage } from '../src/stages/discovery.ts';
import { normalizeStage } from '../src/stages/normalize.ts';
import { addSource, fakeClock, insertJob, makeCtx } from './helpers.ts';

// All aggregator payloads below are hand-built (`_synthetic`), shaped like the documented API responses.

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(() => close());

const fixture = (n: string) => readFileSync(new URL(`../../../packages/sources/test/fixtures/${n}`, import.meta.url), 'utf-8');
const ENV = { JSEARCH_API_KEY: 'k-123' };
const Q = { term: 'Senior AI Software Engineer', country: 'ca', location: 'Toronto, Ontario', remote: false };
const SEARCH_URL =
  'https://jsearch.p.rapidapi.com/search-v2?query=' +
  encodeURIComponent('Senior AI Software Engineer in Toronto, Ontario, Canada') +
  '&page=1&num_pages=1&country=ca&date_posted=3days';

type R = { status?: number; body?: string; location?: string };

/** Network keyed "METHOD url" (GET answers HEAD too). Unknown URLs 404. */
function network(routes: Record<string, R>) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const r = routes[`${method} ${url}`] ?? routes[`GET ${url}`];
    if (!r) return new Response('nf', { status: 404 });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (r.location) headers.location = r.location;
    return new Response(method === 'HEAD' ? null : (r.body ?? ''), { status: r.status ?? 200, headers });
  }) as unknown as typeof fetch;
  return { calls, http: createHttpClient({ fetchImpl, perHostIntervalMs: 0 }) };
}

const jsearchRoutes = (): Record<string, R> => ({
  [`GET ${SEARCH_URL}`]: { body: fixture('jsearch-search.json') },
  'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs/4001': { body: JSON.stringify({ content: '&lt;p&gt;Full Acme JD&lt;/p&gt;' }) },
  'HEAD https://careers.globex.example/apply/77': { status: 301, location: 'https://careers.globex.example/jobs?gh_jid=555' },
});

const addJsearch = (config: Record<string, unknown> = {}) =>
  addSource(db, 'jsearch', { id: 'jsearch:main', kind: 'jsearch', name: 'JSearch', config: { queries: [Q], queriesPerDay: 6, monthlyQuota: 190, ...config } });

const srcRow = async () => (await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'jsearch:main')))[0]!;

describe('aggregator discovery', () => {
  it('missing API key: quiet no-op (no request, no event, no failure, source untouched)', async () => {
    await addJsearch();
    const net = network(jsearchRoutes());
    const r = await createDiscoveryStage({ http: net.http, now: fakeClock().now, env: {} }).tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 0, sources_skipped_no_key: 1, source_errors: 0, sources_blocked: 0 });
    expect(net.calls).toHaveLength(0);
    expect(await db.select().from(schema.agentEvents)).toHaveLength(0);
    expect(await srcRow()).toMatchObject({ lastRunAt: null, consecutiveFailures: 0, lastError: null, blockedUntil: null });
  });

  it('scans, resolves apply URLs, persists the quota counter, and auto-adds the employer board once', async () => {
    await addJsearch();
    const net = network(jsearchRoutes());
    const clock = fakeClock('2026-10-06T00:00:00Z');
    const stage = createDiscoveryStage({ http: net.http, now: clock.now, env: ENV });
    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 1, jobs_discovered: 3, boards_discovered: 1 });

    const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.sourceId, 'jsearch:main'));
    const acme = jobs.find((j) => j.sourceJobId === 'js-acme-4001')!;
    expect(acme).toMatchObject({ url: 'https://job-boards.greenhouse.io/acme/jobs/4001', applicationUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001' });
    expect(acme.descriptionText).toBe('Full Acme JD');
    expect(acme.provenance.ats!.value).toMatchObject({ kind: 'greenhouse', slug: 'acme', jobId: '4001' });
    expect(acme.provenance.applyType!.value).toMatchObject({ applyType: 'ats' });

    // Quota counter: one search request spent, stored in job_sources.config.quota.
    const row = await srcRow();
    expect(row.config.quota).toEqual({ day: '2026-10-06', usedToday: 1, month: '2026-10', usedMonth: 1 });
    expect(row.config.queries).toEqual([Q]); // the rest of the config is untouched, and no scan-time scaffolding leaks in
    expect(row.config).not.toHaveProperty('__budget');
    expect(row.lastSuccessAt).not.toBeNull();

    // The board was added (enabled, discoveredVia) with an audit event; the gh_jid job (no slug) added nothing.
    const boards = await db.select().from(schema.jobSources).where(eq(schema.jobSources.kind, 'greenhouse'));
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ id: 'greenhouse:acme', name: 'Acme Robotics', enabled: true, config: { slug: 'acme', company: 'Acme Robotics', discoveredVia: 'jsearch' } });
    const ev = await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'SETTINGS_CHANGED'));
    expect(ev).toHaveLength(1);
    expect(ev[0]!.evidence).toMatchObject({ sourceId: 'greenhouse:acme', discoveredVia: 'jsearch' });

    // Rolling aggregators must never feed the expire stage ("not seen in feed" is meaningless for a rotating window).
    const scanned = await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'SOURCE_SCANNED'));
    expect(scanned[0]!.evidence).toMatchObject({ total: 0, listed: 3 });

    // Same UTC day: one scan per day, nothing more is requested.
    const searches = () => net.calls.filter((c) => c.includes('/search-v2?')).length;
    expect(searches()).toBe(1);
    clock.advance(3600_000);
    expect((await stage.tick(makeCtx(db))).counters).toMatchObject({ sources_scanned: 0, sources_skipped_interval: 1 });
    expect(searches()).toBe(1); // (the newly discovered greenhouse board is scanned directly, which is the point)
  });

  it('next day: known jobs are not re-resolved or re-fetched, the counter keeps accumulating, and boards are not duplicated', async () => {
    await addJsearch();
    const routes = jsearchRoutes();
    const net = network(routes);
    const clock = fakeClock('2026-10-06T00:00:00Z');
    const stage = createDiscoveryStage({ http: net.http, now: clock.now, env: ENV });
    await stage.tick(makeCtx(db));

    // Day 2: a new Acme posting appears alongside the known ones; the acme board is already a source.
    const day2 = JSON.parse(fixture('jsearch-search.json')) as { data: Record<string, unknown>[] };
    day2.data.push({
      job_id: 'js-acme-4002',
      employer_name: 'Acme Robotics',
      job_title: 'Applied ML Engineer',
      job_description: 'Second Acme role.',
      job_apply_link: 'https://job-boards.greenhouse.io/Acme/jobs/4002',
      job_apply_is_direct: true,
      job_country: 'CA',
    });
    routes[`GET ${SEARCH_URL}`] = { body: JSON.stringify(day2) };
    routes['GET https://boards-api.greenhouse.io/v1/boards/Acme/jobs/4002'] = { body: JSON.stringify({ content: 'Second Acme JD' }) };
    clock.advance(24 * 3600_000);
    net.calls.length = 0;
    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 1, jobs_discovered: 1, boards_discovered: 0 });
    // Only the new job was resolved: no HEAD/GET to the already-known jobs' links.
    expect(net.calls.filter((c) => c.includes('careers.globex.example') || c.includes('/v1/boards/acme/jobs/4001'))).toHaveLength(0);
    expect(net.calls.filter((c) => c.startsWith('GET https://boards-api.greenhouse.io/v1/boards/Acme/'))).toHaveLength(1);
    expect((await srcRow()).config.quota).toEqual({ day: '2026-10-07', usedToday: 1, month: '2026-10', usedMonth: 2 });
    expect(await db.select().from(schema.jobSources).where(eq(schema.jobSources.kind, 'greenhouse'))).toHaveLength(1);
    expect(await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'SETTINGS_CHANGED'))).toHaveLength(1);
  });

  it('does not add a board for a slug that already has a source (any letter case) or for unsupported ATS kinds', async () => {
    await addJsearch();
    await addSource(db, 'ACME', { id: 'greenhouse:ACME', kind: 'greenhouse', config: { slug: 'ACME', company: 'Acme' } });
    const net = network(jsearchRoutes());
    const r = await createDiscoveryStage({ http: net.http, now: fakeClock().now, env: ENV }).tick(makeCtx(db));
    expect(r.counters).toMatchObject({ jobs_discovered: 3, boards_discovered: 0 });
    expect(await db.select().from(schema.jobSources).where(eq(schema.jobSources.kind, 'greenhouse'))).toHaveLength(1);
  });

  it('quota exhausted for today: skipped quietly with ONE info event per day and no request', async () => {
    const quota = { day: '2026-10-06', usedToday: 6, month: '2026-10', usedMonth: 6 };
    await addJsearch({ quota });
    const net = network(jsearchRoutes());
    const clock = fakeClock('2026-10-06T00:00:00Z');
    const stage = createDiscoveryStage({ http: net.http, now: clock.now, env: ENV });
    const r1 = await stage.tick(makeCtx(db));
    const r2 = await stage.tick(makeCtx(db));
    expect(r1.counters).toMatchObject({ sources_scanned: 0, sources_skipped_quota: 1, source_errors: 0 });
    expect(r2.counters).toMatchObject({ sources_skipped_quota: 1 });
    expect(net.calls).toHaveLength(0);
    const events = await db.select().from(schema.agentEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'SOURCE_SCANNED', result: 'skipped' });
    expect(events[0]!.evidence).toMatchObject({ skipped: 'quota_exhausted', usedToday: 6 });
    expect(await srcRow()).toMatchObject({ lastRunAt: null, consecutiveFailures: 0 });

    // The next UTC day the counter has rolled over and the scan runs.
    clock.advance(25 * 3600_000);
    expect((await stage.tick(makeCtx(db))).counters).toMatchObject({ sources_scanned: 1, sources_skipped_quota: 0 });
  });

  it('never spends more requests than the daily allowance, even with a longer query list', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ ...Q, term: `Role ${i}` }));
    await addJsearch({ queries: many, quota: { day: '2026-10-06', usedToday: 4, month: '2026-10', usedMonth: 4 } });
    const net = network({});
    const r = await createDiscoveryStage({ http: net.http, now: fakeClock('2026-10-06T00:00:00Z').now, env: ENV }).tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 0 }); // 404s -> source error, but...
    expect(net.calls.filter((c) => c.includes('/search-v2?'))).toHaveLength(1); // ...the first (404) request consumed budget and aborted the scan
    expect((await srcRow()).config.quota).toMatchObject({ usedToday: 5, usedMonth: 5 }); // failed requests still count
  });
});

describe('normalize: resolved ATS id wins over the aggregator copy', () => {
  const run = () => runRowStage(normalizeStage as never, makeCtx(db));
  const get = async (id: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0]!;
  const atsProv = (kind: string, jobId: string) => ({
    ats: { source: 'derived', method: 'derived' as const, path: 'resolve-apply', at: '2026-10-06T00:00:00Z', value: { kind, slug: 'acme', jobId, resolvedFrom: 'https://x.test/r' } },
  });

  beforeEach(async () => {
    await addSource(db, 'acme');
    await addSource(db, 'jsearch', { id: 'jsearch:main', kind: 'jsearch', config: { queries: [] } });
  });

  it('marks the aggregator copy DUPLICATE_SOURCE_ID of the ATS record even when company/title/description differ', async () => {
    const ats = await insertJob(db, { sourceId: 'greenhouse:acme', sourceJobId: '4001', company: 'Acme', title: 'Senior AI Software Engineer', descriptionText: 'Full ATS description. '.repeat(10), url: 'https://job-boards.greenhouse.io/acme/jobs/4001', firstSeenAt: new Date('2026-01-01') });
    const agg = await insertJob(db, {
      sourceId: 'jsearch:main', sourceJobId: 'js-1', company: 'Acme Robotics Inc.', title: 'Sr. AI Engineer (Toronto)', descriptionText: 'Short aggregator blurb that looks nothing alike.',
      url: 'https://x.test/other', provenance: atsProv('greenhouse', '4001'), firstSeenAt: new Date('2026-01-02'),
    });
    await run();
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_SOURCE_ID', duplicateOf: ats.id });
    expect((await get(ats.id)).status).toBe('VERIFIED');
  });

  it('applies even when the aggregator copy was discovered first (ATS record wins regardless of order)', async () => {
    const agg = await insertJob(db, {
      sourceId: 'jsearch:main', sourceJobId: 'js-2', company: 'Acme Robotics Inc.', title: 'Sr. AI Engineer (Toronto)', descriptionText: 'Short blurb.', url: 'https://x.test/o2',
      provenance: atsProv('greenhouse', '4002'), firstSeenAt: new Date('2026-01-01'),
    });
    const ats = await insertJob(db, { sourceId: 'greenhouse:acme', sourceJobId: '4002', company: 'Acme', title: 'Senior AI Software Engineer', descriptionText: 'Full ATS description two. '.repeat(10), url: 'https://job-boards.greenhouse.io/acme/jobs/4002', firstSeenAt: new Date('2026-01-02') });
    await run(); // aggregator copy is processed first (older), ATS second
    // Whichever order the rows were claimed in, the end state is: ATS record is the original.
    await run();
    expect((await get(ats.id)).status).toBe('VERIFIED');
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id });
  });

  it('demotes an aggregator copy that is already VERIFIED when the ATS posting is discovered later', async () => {
    const agg = await insertJob(db, {
      sourceId: 'jsearch:main', sourceJobId: 'js-3', company: 'Acme Robotics Inc.', title: 'Sr. AI Engineer (Toronto)', descriptionText: 'Short blurb three.', url: 'https://x.test/o3',
      provenance: atsProv('greenhouse', '4003'), firstSeenAt: new Date('2026-01-01'),
    });
    await run();
    expect((await get(agg.id)).status).toBe('VERIFIED');
    const ats = await insertJob(db, { sourceId: 'greenhouse:acme', sourceJobId: '4003', company: 'Acme', title: 'Senior AI Software Engineer', descriptionText: 'Full ATS description three. '.repeat(10), url: 'https://job-boards.greenhouse.io/acme/jobs/4003', firstSeenAt: new Date('2026-01-02') });
    await run();
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id });
    expect((await get(ats.id)).status).toBe('VERIFIED');
  });

  it('does not match a different job id, a different ATS kind, or an unresolved aggregator job', async () => {
    await insertJob(db, { sourceId: 'greenhouse:acme', sourceJobId: '4001', company: 'Acme', title: 'Senior AI Software Engineer', descriptionText: 'Full ATS description. '.repeat(10), url: 'https://job-boards.greenhouse.io/acme/jobs/4001', firstSeenAt: new Date('2026-01-01') });
    const otherId = await insertJob(db, { sourceId: 'jsearch:main', sourceJobId: 'js-4', company: 'Zed', title: 'Totally Different Role', descriptionText: 'Blurb four.', url: 'https://x.test/o4', provenance: atsProv('greenhouse', '9999') });
    const otherKind = await insertJob(db, { sourceId: 'jsearch:main', sourceJobId: 'js-5', company: 'Yak', title: 'Another Role', descriptionText: 'Blurb five.', url: 'https://x.test/o5', provenance: atsProv('lever', '4001') });
    const plain = await insertJob(db, { sourceId: 'jsearch:main', sourceJobId: 'js-6', company: 'Xu', title: 'Plain Role', descriptionText: 'Blurb six.', url: 'https://x.test/o6' });
    await run();
    for (const j of [otherId, otherKind, plain]) expect((await get(j.id)).status).toBe('VERIFIED');
  });

  it('keeps the existing fingerprint dedup working for aggregator rows without a resolved ATS id', async () => {
    const ats = await insertJob(db, { sourceId: 'greenhouse:acme', sourceJobId: '1', company: 'Acme', title: 'AI Engineer', locations: ['Toronto, ON'], descriptionText: 'unique one '.repeat(20), url: 'https://job-boards.greenhouse.io/acme/jobs/1', firstSeenAt: new Date('2026-01-01') });
    const agg = await insertJob(db, { sourceId: 'jsearch:main', sourceJobId: 'js-7', company: 'Acme', title: 'AI Engineer', locations: ['Toronto, ON'], descriptionText: 'other text', url: 'https://x.test/o7', firstSeenAt: new Date('2026-01-02') });
    await run();
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_FINGERPRINT', duplicateOf: ats.id });
  });
});

