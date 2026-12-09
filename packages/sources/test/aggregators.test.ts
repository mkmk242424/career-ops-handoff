import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CanonicalJob, type HttpClient, type HttpResponse, type JobSource, type RawJob, type RawJobRef, type SourceContext } from '@career-ops/core';
import { adzunaSource } from '../src/adzuna.ts';
import { quotaStatus, redactSecrets, takeRequest, withSpentRequests, type RequestBudget } from '../src/common.ts';
import { RetryAfterBlockedError } from '../src/http.ts';
import { joobleSource } from '../src/jooble.ts';
import { jsearchSource } from '../src/jsearch.ts';
import { buildQueryList, buildTerms, planDailyQueries, queryText, type PlannedQuery } from '../src/queries.ts';
import { AGGREGATOR_KINDS, getSource, sourceApiHost } from '../src/registry.ts';
import { atsFromProvenance } from '../src/resolve-apply.ts';

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');
const now = () => new Date('2026-10-06T12:00:00Z');
const LEVER_ID = '0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11';

interface Route {
  status?: number;
  location?: string;
  body?: string;
}

/** HttpClient serving canned routes by exact "METHOD url"; records calls (with bodies for POST) and request headers. */
function fakeHttp(routes: Record<string, Route>) {
  const calls: string[] = [];
  const headersSeen: Record<string, string>[] = [];
  const bodies: string[] = [];
  const respond = (method: string, url: string, headers?: Record<string, string>, body?: string): HttpResponse => {
    calls.push(`${method} ${url}`);
    if (headers) headersSeen.push(headers);
    if (body) bodies.push(body);
    const r = routes[`${method} ${url}`] ?? routes[`GET ${url}`];
    if (!r) return { status: 404, url, headers: {}, text: async () => '', json: async () => ({}) as never };
    const text = method === 'HEAD' ? '' : (r.body ?? '');
    return { status: r.status ?? 200, url, headers: r.location ? { location: r.location } : {}, text: async () => text, json: async <T>() => JSON.parse(text) as T };
  };
  const http: HttpClient = {
    async get(url, o) {
      return respond('GET', url, o?.headers);
    },
    async request(url, o) {
      return respond(o?.method ?? 'GET', url, o?.headers, o?.body);
    },
  };
  return { http, calls, headersSeen, bodies };
}

const QUERIES: PlannedQuery[] = [
  { term: 'Senior AI Software Engineer', country: 'ca', location: 'Toronto, Ontario', remote: false },
  { term: 'Applied ML Engineer', country: 'us', remote: true },
];

async function run(source: JobSource, config: Record<string, unknown>, http: HttpClient) {
  const ctx: SourceContext = { http, config, signal: new AbortController().signal, now };
  const refs: RawJobRef[] = [];
  for await (const r of source.discover(ctx)) refs.push(r);
  const jobs = [];
  const raws: RawJob[] = [];
  for (const ref of refs) {
    const raw = await source.fetch(ref, ctx);
    raws.push(raw);
    const job = source.extract(raw, { config, now });
    expect(() => CanonicalJob.parse(job)).not.toThrow();
    jobs.push(job);
  }
  return { refs, jobs, raws };
}

const JS_URL = (q: string, c: string) => `https://jsearch.p.rapidapi.com/search-v2?query=${encodeURIComponent(q)}&page=1&num_pages=1&country=${c}&date_posted=3days`;

describe('registry', () => {
  it('registers jsearch / adzuna / jooble as aggregators with their API hosts', () => {
    for (const [kind, host] of [['jsearch', 'jsearch.p.rapidapi.com'], ['adzuna', 'api.adzuna.com'], ['jooble', 'jooble.org']] as const) {
      expect(getSource(kind)?.kind).toBe(kind);
      expect(getSource(kind)?.strategy).toBe('api');
      expect(sourceApiHost(kind)).toBe(host);
      expect(AGGREGATOR_KINDS).toContain(kind);
    }
  });
});

describe('jsearch adapter', () => {
  const env = { JSEARCH_API_KEY: 'k-123' };
  const routes = (): Record<string, Route> => ({
    [`GET ${JS_URL('Senior AI Software Engineer in Toronto, Ontario, Canada', 'ca')}`]: { body: fx('jsearch-search.json') },
    [`GET ${JS_URL('Applied ML Engineer remote', 'us')}`]: { body: fx('jsearch-search.json') },
    // greenhouse JD for the direct Acme link
    'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs/4001': { body: JSON.stringify({ content: '&lt;p&gt;Full Acme JD: build and ship LLM agents.&lt;/p&gt;' }) },
    // company link bounces to a gh_jid page
    'HEAD https://careers.globex.example/apply/77': { status: 301, location: 'https://careers.globex.example/jobs?gh_jid=555' },
  });

  it('sends the RapidAPI headers, extracts valid canonical jobs and resolves apply URLs to the ATS', async () => {
    const net = fakeHttp(routes());
    const { refs, jobs } = await run(jsearchSource, { queries: QUERIES, queriesPerDay: 6, __env: env }, net.http);
    // Both queries return the same payload: de-duplicated by job_id; the entry without title is skipped.
    expect(refs.map((r) => r.sourceJobId)).toEqual(['js-acme-4001', 'js-board-only-1', 'js-company-redirect-3']);
    expect(net.headersSeen[0]).toMatchObject({ 'X-RapidAPI-Key': 'k-123', 'X-RapidAPI-Host': 'jsearch.p.rapidapi.com' });

    const [acme, board, globex] = jobs;
    expect(acme).toMatchObject({
      sourceKind: 'jsearch',
      company: 'Acme Robotics',
      title: 'Senior AI Software Engineer',
      url: 'https://job-boards.greenhouse.io/acme/jobs/4001',
      applicationUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001',
      country: 'CA',
      employmentType: 'full_time',
      seniority: 'senior',
      salaryMin: 150000,
      salaryMax: 190000,
      currency: 'CAD',
      discoveryMethod: 'api',
    });
    expect(acme!.descriptionText).toBe('Full Acme JD: build and ship LLM agents.'); // ATS JD replaced the aggregator copy
    expect(acme!.provenance.ats!.value).toEqual({ kind: 'greenhouse', slug: 'acme', jobId: '4001', resolvedFrom: 'https://boards.greenhouse.io/acme/jobs/4001?gh_src=abc&utm_source=google' });
    expect(acme!.provenance.applyType!.value).toMatchObject({ applyType: 'ats', publisher: 'Acme Robotics Careers' });
    expect(atsFromProvenance(acme!.provenance)).toEqual({ kind: 'greenhouse', slug: 'acme', jobId: '4001' });

    // LinkedIn/Indeed only: no request to either, flagged board_easy_apply, hourly salary not converted.
    expect(board!.provenance.applyType!.value).toMatchObject({ applyType: 'board_easy_apply' });
    expect(board!.provenance.ats).toBeUndefined();
    expect(board!.provenance.linkedin!.value).toEqual({ jobId: '3900002' }); // routed to the LinkedIn pipeline
    expect(acme!.provenance.linkedin).toBeUndefined(); // ATS wins
    expect(board!.applicationUrl).toBe('https://www.linkedin.com/jobs/view/3900002');
    expect(board!.remotePolicy).toBe('remote');
    expect(board!.salaryMin).toBeUndefined();
    expect(net.calls.some((c) => /linkedin|indeed/.test(c))).toBe(false);

    // gh_jid on a company page: ATS identity known, slug unknown -> no JD fetch.
    expect(globex!.provenance.ats!.value).toMatchObject({ kind: 'greenhouse', slug: null, jobId: '555' });
    expect(globex!.employmentType).toBe('contract');
    expect(globex!.provenance.applyType!.value).toMatchObject({ applyType: 'ats' });
  });

  it('keeps every provenance entry schema-valid and the snapshot payload self-describing', async () => {
    const net = fakeHttp(routes());
    const { raws } = await run(jsearchSource, { queries: [QUERIES[0]], __env: env }, net.http);
    expect(raws[0]!.payload).toMatchObject({ listing: { job_id: 'js-acme-4001' }, resolved: { applyType: 'ats' } });
  });

  it('missing key -> yields nothing, makes no request, health says what to set (never an error)', async () => {
    const net = fakeHttp(routes());
    const cfg = { queries: QUERIES, __env: {} };
    const { refs } = await run(jsearchSource, cfg, net.http);
    expect(refs).toHaveLength(0);
    expect(net.calls).toHaveLength(0);
    const h = await jsearchSource.healthCheck!({ http: net.http, config: cfg, signal: new AbortController().signal, now });
    expect(h).toEqual({ ok: true, detail: 'missing API key (set JSEARCH_API_KEY in .env)' });
  });

  it('stops asking once the per-scan request budget is spent', async () => {
    const net = fakeHttp(routes());
    const budget: RequestBudget = { remaining: 1, used: 0 };
    const { refs } = await run(jsearchSource, { queries: QUERIES, __env: env, __budget: budget }, net.http);
    expect(budget).toMatchObject({ remaining: 0, used: 1 });
    expect(net.calls.filter((c) => c.includes('/search-v2?'))).toHaveLength(1);
    expect(refs.length).toBeGreaterThan(0);
  });

  it('redacts nothing sensitive from blocked errors (key travels in headers) and rethrows blocks', async () => {
    const http: HttpClient = {
      async get(url) {
        throw new RetryAfterBlockedError(url, 'HTTP 429', 429, 1000);
      },
    };
    await expect(run(jsearchSource, { queries: QUERIES, __env: env }, http)).rejects.toMatchObject({ name: 'BlockedError', status: 429 });
  });
});

describe('adzuna adapter', () => {
  const env = { ADZUNA_APP_ID: 'id1', ADZUNA_APP_KEY: 'secretkey' };
  const url1 = 'https://api.adzuna.com/v1/api/jobs/ca/search/1?app_id=id1&app_key=secretkey&what=Senior+AI+Software+Engineer&results_per_page=50&max_days_old=3&content-type=application%2Fjson&where=Toronto%2C+Ontario';
  const routes = (): Record<string, Route> => ({
    [`GET ${url1}`]: { body: fx('adzuna-search.json') },
    'HEAD https://www.adzuna.ca/land/ad/4812345678?se=abc&utm_medium=api': { status: 302, location: `https://jobs.lever.co/globex/${LEVER_ID}` },
    [`GET https://api.lever.co/v0/postings/globex/${LEVER_ID}`]: { body: JSON.stringify({ description: '<p>Full Lever JD for the ML role.</p>' }) },
    'HEAD https://www.adzuna.ca/land/ad/4812345999?se=def': { status: 200 },
  });

  it('builds the documented search URL, extracts jobs, strips markup and ignores predicted salaries', async () => {
    const net = fakeHttp(routes());
    const { refs, jobs } = await run(adzunaSource, { queries: [QUERIES[0]], __env: env }, net.http);
    expect(net.calls[0]).toBe(`GET ${url1}`);
    expect(refs).toHaveLength(2);
    const [ml, hooli] = jobs;
    expect(ml).toMatchObject({
      sourceKind: 'adzuna',
      sourceJobId: '4812345678',
      company: 'Globex Corporation',
      title: 'Senior Machine Learning Engineer',
      country: 'CA',
      employmentType: 'full_time',
      salaryMin: 140000,
      salaryMax: 170000,
      currency: 'CAD',
      url: `https://jobs.lever.co/globex/${LEVER_ID}`,
    });
    expect(ml!.descriptionText).toBe('Full Lever JD for the ML role.');
    expect(ml!.provenance.ats!.value).toMatchObject({ kind: 'lever', slug: 'globex', jobId: LEVER_ID, resolvedFrom: 'https://www.adzuna.ca/land/ad/4812345678?se=abc&utm_medium=api' });
    expect(hooli!.salaryMin).toBeUndefined();
    expect(hooli!.currency).toBeUndefined();
    expect(hooli!.url).toBe('https://www.adzuna.ca/land/ad/4812345999?se=def'); // unresolved: aggregator link kept
    expect(hooli!.provenance.applyType!.value).toMatchObject({ applyType: 'board_easy_apply' });
  });

  it('missing key (either var) -> quiet no-op with a clear health detail', async () => {
    const net = fakeHttp(routes());
    const cfg = { queries: QUERIES, __env: { ADZUNA_APP_ID: 'id1' } };
    expect((await run(adzunaSource, cfg, net.http)).refs).toHaveLength(0);
    expect(net.calls).toHaveLength(0);
    const h = await adzunaSource.healthCheck!({ http: net.http, config: cfg, signal: new AbortController().signal, now });
    expect(h.detail).toBe('missing API key (set ADZUNA_APP_KEY in .env)');
  });

  it('never leaks app_key into BlockedError URLs', async () => {
    const http: HttpClient = {
      async get(url) {
        throw new RetryAfterBlockedError(url, 'HTTP 429', 429);
      },
    };
    const err = (await run(adzunaSource, { queries: [QUERIES[0]], __env: env }, http).catch((e: unknown) => e)) as { url: string };
    expect(err.url).toContain('app_key=***');
    expect(err.url).not.toContain('secretkey');
  });
});

describe('jooble adapter', () => {
  const env = { JOOBLE_API_KEY: 'jk-999' };
  const routes = (): Record<string, Route> => ({
    'POST https://jooble.org/api/jk-999': { body: fx('jooble-search.json') },
    'HEAD https://jooble.org/away/-1234567890': { status: 302, location: `https://jobs.ashbyhq.com/umbrella/${LEVER_ID}` },
    'HEAD https://ca.jooble.org/desc/-999': { status: 200 },
    'GET https://api.ashbyhq.com/posting-api/job-board/umbrella': { body: JSON.stringify({ jobs: [{ id: LEVER_ID, descriptionPlain: 'Umbrella full JD from Ashby.' }] }) },
  });

  it('POSTs {keywords, location, page}, extracts jobs and resolves the redirector to Ashby', async () => {
    const net = fakeHttp(routes());
    const { refs, jobs } = await run(joobleSource, { queries: [QUERIES[1]], __env: env }, net.http);
    expect(JSON.parse(net.bodies[0]!)).toEqual({ keywords: 'Applied ML Engineer remote', location: 'United States', page: '1' });
    expect(refs.map((r) => r.sourceJobId)).toEqual(['7700112233445566', '7700112233445999']);
    const [umb, soy] = jobs;
    expect(umb).toMatchObject({
      sourceKind: 'jooble',
      company: 'Umbrella',
      title: 'Senior AI Software Engineer',
      remotePolicy: 'remote',
      employmentType: 'full_time',
      salaryMin: 130000,
      salaryMax: 160000,
      url: `https://jobs.ashbyhq.com/umbrella/${LEVER_ID}`,
    });
    expect(umb!.descriptionText).toBe('Umbrella full JD from Ashby.');
    expect(umb!.provenance.ats!.value).toMatchObject({ kind: 'ashby', slug: 'umbrella', jobId: LEVER_ID });
    expect(soy).toMatchObject({ company: 'Soylent', country: 'CA', remotePolicy: 'hybrid', employmentType: 'unknown' });
    expect(soy!.provenance.applyType!.value).toMatchObject({ applyType: 'board_easy_apply' });
  });

  it('missing key -> quiet no-op', async () => {
    const net = fakeHttp(routes());
    const cfg = { queries: QUERIES, __env: {} };
    expect((await run(joobleSource, cfg, net.http)).refs).toHaveLength(0);
    expect(net.calls).toHaveLength(0);
    expect((await joobleSource.healthCheck!({ http: net.http, config: cfg, signal: new AbortController().signal, now })).detail).toBe('missing API key (set JOOBLE_API_KEY in .env)');
  });

  it('the API key (a path segment) is redacted from blocked errors', async () => {
    const http: HttpClient = {
      async get() {
        throw new Error('unused');
      },
      async request(url) {
        throw new RetryAfterBlockedError(url, 'HTTP 429', 429);
      },
    };
    const err = (await run(joobleSource, { queries: QUERIES, __env: env }, http).catch((e: unknown) => e)) as { url: string };
    expect(err.url).toBe('https://jooble.org/api/***');
  });
});

describe('quota', () => {
  const day = new Date('2026-10-06T08:00:00Z');

  it('jsearch: monthlyQuota/30 per day, bounded by what is left of the month', () => {
    expect(quotaStatus('jsearch', {}, day)).toMatchObject({ allowanceToday: 6, exhausted: false, limits: { monthlyQuota: 190 } });
    expect(quotaStatus('jsearch', { quota: { day: '2026-10-06', usedToday: 4, month: '2026-10', usedMonth: 40 } }, day).allowanceToday).toBe(2);
    expect(quotaStatus('jsearch', { quota: { day: '2026-10-06', usedToday: 6, month: '2026-10', usedMonth: 40 } }, day).exhausted).toBe(true);
    // Month nearly gone: remaining monthly budget caps today's allowance.
    expect(quotaStatus('jsearch', { quota: { day: '2026-10-05', usedToday: 6, month: '2026-10', usedMonth: 188 } }, day).allowanceToday).toBe(2);
    expect(quotaStatus('jsearch', { quota: { day: '2026-10-05', usedToday: 6, month: '2026-10', usedMonth: 190 } }, day).exhausted).toBe(true);
  });

  it('adzuna/jooble: dailyQuota, and counters roll over with the UTC day/month', () => {
    expect(quotaStatus('adzuna', {}, day).allowanceToday).toBe(200);
    expect(quotaStatus('jooble', { quota: { day: '2026-10-06', usedToday: 100, month: '2026-10', usedMonth: 100 } }, day).exhausted).toBe(true);
    // Next day: stale `day` reads as zero used.
    expect(quotaStatus('jooble', { quota: { day: '2026-10-06', usedToday: 100, month: '2026-10', usedMonth: 100 } }, new Date('2026-10-07T00:01:00Z')).allowanceToday).toBe(100);
    // Next month: both reset.
    expect(quotaStatus('jsearch', { quota: { day: '2026-10-31', usedToday: 6, month: '2026-10', usedMonth: 190 } }, new Date('2026-11-01T00:01:00Z')).allowanceToday).toBe(6);
    // Config overrides win.
    expect(quotaStatus('jsearch', { monthlyQuota: 3000 }, day).allowanceToday).toBe(100);
  });

  it('withSpentRequests accumulates within a day/month and resets across them', () => {
    const a = withSpentRequests({ x: 1 }, day, 5);
    expect(a).toMatchObject({ x: 1, quota: { day: '2026-10-06', usedToday: 5, month: '2026-10', usedMonth: 5 } });
    const b = withSpentRequests(a, new Date('2026-10-06T20:00:00Z'), 2);
    expect(b.quota).toMatchObject({ usedToday: 7, usedMonth: 7 });
    const c = withSpentRequests(b, new Date('2026-10-07T01:00:00Z'), 1);
    expect(c.quota).toMatchObject({ day: '2026-10-07', usedToday: 1, usedMonth: 8 });
  });

  it('takeRequest meters against a budget and is unmetered without one', () => {
    const budget: RequestBudget = { remaining: 2, used: 0 };
    const cfg = { __budget: budget };
    expect([takeRequest(cfg), takeRequest(cfg), takeRequest(cfg)]).toEqual([true, true, false]);
    expect(budget).toEqual({ remaining: 0, used: 2 });
    expect(takeRequest({})).toBe(true);
  });

  it('redactSecrets hides keys in query strings and the jooble path', () => {
    expect(redactSecrets('https://api.adzuna.com/x?app_id=1&app_key=abc&what=y')).toBe('https://api.adzuna.com/x?app_id=***&app_key=***&what=y');
    expect(redactSecrets('https://jooble.org/api/SECRET')).toBe('https://jooble.org/api/***');
  });
});

describe('query planner', () => {
  const input = {
    primaryRoles: ['Senior AI Software Engineer', 'Applied ML Engineer'],
    positiveTitles: ['AI', 'LLM', 'Agentic', 'Platform Engineer', 'Künstliche Intelligenz', 'Dozent', 'Voice AI', 'LLM'],
    countries: ['CA', 'US'],
  };

  it('terms: primary roles verbatim first, keywords turned into role phrases, non-ASCII dropped, deduped', () => {
    expect(buildTerms(input.primaryRoles, input.positiveTitles)).toEqual([
      'Senior AI Software Engineer',
      'Applied ML Engineer',
      'AI engineer',
      'LLM engineer',
      'Agentic engineer',
      'Platform Engineer',
      'Dozent engineer',
      'Voice AI',
    ]);
  });

  it('crosses terms with markets: Toronto + Canada remote for CA, remote for US; primary roles lead the list', () => {
    const list = buildQueryList(input);
    expect(list.slice(0, 6)).toEqual([
      { term: 'Senior AI Software Engineer', country: 'ca', location: 'Toronto, Ontario', remote: false },
      { term: 'Senior AI Software Engineer', country: 'ca', remote: true },
      { term: 'Senior AI Software Engineer', country: 'us', remote: true },
      { term: 'Applied ML Engineer', country: 'ca', location: 'Toronto, Ontario', remote: false },
      { term: 'Applied ML Engineer', country: 'ca', remote: true },
      { term: 'Applied ML Engineer', country: 'us', remote: true },
    ]);
    expect(buildQueryList({ ...input, countries: ['US'] }).every((q) => q.country === 'us' && q.remote)).toBe(true);
    expect(buildQueryList({ ...input, countries: [] })).toEqual([]);
  });

  it('queryText phrases each market for free-text engines', () => {
    expect(queryText(QUERIES[0]!)).toBe('Senior AI Software Engineer in Toronto, Ontario, Canada');
    expect(queryText(QUERIES[1]!)).toBe('Applied ML Engineer remote');
    expect(queryText({ term: 'AI engineer', country: 'ca', remote: true })).toBe('AI engineer remote Canada');
  });

  it('rotates a deterministic daily window and covers the whole list within a week (<= 42 queries at 6/day)', () => {
    const list = Array.from({ length: 30 }, (_, i) => `q${i}`);
    const day0 = new Date('2026-10-01T03:00:00Z');
    const dayN = (n: number) => new Date(day0.getTime() + n * 86_400_000);
    expect(planDailyQueries(list, day0)).toHaveLength(6);
    expect(planDailyQueries(list, day0)).toEqual(planDailyQueries(list, new Date('2026-10-01T22:00:00Z'))); // same UTC day, same window
    expect(planDailyQueries(list, dayN(1))).not.toEqual(planDailyQueries(list, day0));
    const covered = new Set<string>();
    for (let d = 0; d < 7; d++) for (const q of planDailyQueries(list, dayN(d))) covered.add(q);
    expect(covered.size).toBe(30);

    // A 42-entry list is exactly covered in 7 days with no repeats.
    const big = Array.from({ length: 42 }, (_, i) => i);
    const seen: number[] = [];
    for (let d = 0; d < 7; d++) seen.push(...planDailyQueries(big, dayN(d)));
    expect(new Set(seen).size).toBe(42);

    // Lists shorter than perDay and degenerate inputs.
    expect(planDailyQueries(['a', 'b'], day0)).toEqual(['a', 'b']);
    expect(planDailyQueries([], day0)).toEqual([]);
    expect(planDailyQueries(list, day0, 0)).toEqual([]);
    expect(planDailyQueries(list, day0, 3)).toHaveLength(3);
  });
});

describe('jsearch response shapes', () => {
  it('reads v1 { data: [...] } and v2 { data: { jobs } }', async () => {
    const { jsearchJobs } = await import('../src/jsearch.ts');
    expect(jsearchJobs({ data: [{ job_id: 'a' }] })).toHaveLength(1);
    expect(jsearchJobs({ data: { jobs: [{ job_id: 'a' }, { job_id: 'b' }], cursor: 'x' } })).toHaveLength(2);
    expect(jsearchJobs({ data: { message: 'nope' } })).toBeNull();
  });
});
