import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createHttpClient } from '@career-ops/sources';
import { createDiscoveryStage, scanPolicy } from '../src/stages/discovery.ts';
import { addSource, fakeClock, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(() => close());

const fixture = (n: string) => readFileSync(new URL(`../../../packages/sources/test/fixtures/${n}`, import.meta.url), 'utf-8');

function network(routes: Record<string, string>) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const body = routes[url];
    if (body === undefined) return new Response('nf', { status: 404 });
    return new Response(body, { headers: { 'content-type': url.endsWith('.xml') || url.endsWith('.rss') ? 'application/rss+xml' : 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, http: createHttpClient({ fetchImpl, perHostIntervalMs: 0 }) };
}

describe('aggregator sources through the discovery stage', () => {
  it('Remotive honours its min interval via last_success_at (skipped like unchanged), then scans again', async () => {
    const six = 6 * 3600_000;
    await addSource(db, 'remotive', { id: 'remotive:main', kind: 'remotive', name: 'Remotive', config: { queries: ['ai engineer'], minIntervalMs: six } });
    const net = network({ 'https://remotive.com/api/remote-jobs?search=ai%20engineer': fixture('remotive-ai-engineer.json') });
    const clock = fakeClock('2026-10-06T00:00:00Z');
    const stage = createDiscoveryStage({ http: net.http, now: clock.now });

    const r1 = await stage.tick(makeCtx(db));
    expect(r1.counters).toMatchObject({ sources_scanned: 1, jobs_discovered: 5, sources_skipped_interval: 0 });
    expect(net.calls).toHaveLength(1);
    const rows = await db.select().from(schema.jobs);
    expect(rows.every((r) => r.sourceId === 'remotive:main' && r.discoveryMethod === 'api')).toBe(true);
    expect(Object.keys(rows[0]!.provenance)).toContain('attribution');

    clock.advance(six - 60_000);
    const r2 = await stage.tick(makeCtx(db));
    expect(r2.counters).toMatchObject({ sources_scanned: 0, sources_skipped_interval: 1 });
    expect(net.calls).toHaveLength(1); // no request made
    expect((await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'SOURCE_SCANNED')))).toHaveLength(1);

    clock.advance(2 * 60_000);
    const r3 = await stage.tick(makeCtx(db));
    expect(r3.counters).toMatchObject({ sources_scanned: 1, sources_skipped_interval: 0 });
    expect(net.calls).toHaveLength(2);
  });

  it('Remotive: a recent ATTEMPT (last_run_at, no success) still gates the next scan, even without minIntervalMs', async () => {
    const now = new Date('2026-10-06T12:00:00Z');
    await addSource(db, 'remotive', {
      id: 'remotive:main',
      kind: 'remotive',
      name: 'Remotive',
      config: { queries: ['ai engineer'] },
      lastRunAt: new Date(now.getTime() - 3600_000),
      lastSuccessAt: null,
    });
    const net = network({ 'https://remotive.com/api/remote-jobs?search=ai%20engineer': fixture('remotive-ai-engineer.json') });
    const r = await createDiscoveryStage({ http: net.http, now: () => now }).tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 0, sources_skipped_interval: 1 });
    expect(net.calls).toHaveLength(0);
  });

  it('Remotive interval is per scan: 24h / floor(4 / queries), and queries are capped at 4', async () => {
    expect(scanPolicy({ kind: 'remotive', config: { queries: ['a'] } }).minGapMs).toBe(6 * 3600_000);
    expect(scanPolicy({ kind: 'remotive', config: { queries: ['a', 'b'] } }).minGapMs).toBe(12 * 3600_000);
    expect(scanPolicy({ kind: 'remotive', config: { queries: ['a', 'b', 'c'] } }).minGapMs).toBe(24 * 3600_000);
    expect(scanPolicy({ kind: 'remotive', config: { queries: ['a', 'b', 'c', 'd'] } }).minGapMs).toBe(24 * 3600_000);
    expect(scanPolicy({ kind: 'remotive', config: { queries: ['a'], minIntervalMs: 48 * 3600_000 } }).minGapMs).toBe(48 * 3600_000);
    expect(scanPolicy({ kind: 'lever', config: {} }).minGapMs).toBe(0);

    const queries = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'];
    expect((scanPolicy({ kind: 'remotive', config: { queries } }).config.queries as string[]).length).toBe(4);
    await addSource(db, 'remotive', { id: 'remotive:main', kind: 'remotive', name: 'Remotive', config: { queries } });
    const net = network(Object.fromEntries(queries.map((q) => [`https://remotive.com/api/remote-jobs?search=${q}`, fixture('remotive-ai-engineer.json')])));
    const clock = fakeClock('2026-10-06T00:00:00Z');
    const stage = createDiscoveryStage({ http: net.http, now: clock.now });
    await stage.tick(makeCtx(db));
    expect(net.calls).toHaveLength(4); // never more than the 4/day budget in one scan
    clock.advance(23 * 3600_000);
    expect((await stage.tick(makeCtx(db))).counters).toMatchObject({ sources_skipped_interval: 1 });
    clock.advance(2 * 3600_000);
    await stage.tick(makeCtx(db));
    expect(net.calls).toHaveLength(8);
  });

  it('scans lever, ashby, wwr and hn sources into canonical rows', async () => {
    await addSource(db, 'spotify', { id: 'lever:spotify', kind: 'lever', config: { slug: 'spotify', company: 'Spotify' } });
    await addSource(db, 'cohere', { id: 'ashby:cohere', kind: 'ashby', config: { slug: 'cohere', company: 'Cohere' } });
    await addSource(db, 'wwr', { id: 'weworkremotely:programming', kind: 'weworkremotely', config: {} });
    await addSource(db, 'hn', { id: 'hn:whoishiring', kind: 'hn_whoishiring', config: {} });
    const net = network({
      'https://api.lever.co/v0/postings/spotify?mode=json': fixture('lever-spotify.json'),
      'https://api.ashbyhq.com/posting-api/job-board/cohere?includeCompensation=true': fixture('ashby-cohere.json'),
      'https://weworkremotely.com/categories/remote-programming-jobs.rss': fixture('wwr-programming.xml'),
      'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring': fixture('hn-story.json'),
      'https://hn.algolia.com/api/v1/search?tags=comment,story_49922569&hitsPerPage=1000': fixture('hn-comments.json'),
    });
    const stage = createDiscoveryStage({ http: net.http, now: fakeClock().now });
    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_scanned: 4, source_errors: 0, sources_blocked: 0 });
    const bySource = new Map<string, number>();
    for (const j of await db.select().from(schema.jobs)) bySource.set(j.sourceId, (bySource.get(j.sourceId) ?? 0) + 1);
    expect(Object.fromEntries(bySource)).toEqual({ 'lever:spotify': 5, 'ashby:cohere': 5, 'weworkremotely:programming': 5, 'hn:whoishiring': 5 });
  });
});
