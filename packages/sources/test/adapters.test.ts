import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CanonicalJob, type HttpClient, type JobSource, type RawJob, type RawJobRef, type SourceContext } from '@career-ops/core';
import { ashbySource, yearlySalary, type AshbyJob } from '../src/ashby.ts';
import { commentToText, firstExternalLink, hnSource, parseHeader } from '../src/hn.ts';
import { leverSource, type LeverPosting } from '../src/lever.ts';
import { getSource, sourceApiHost } from '../src/registry.ts';
import { parseYearlySalary, remotiveMinIntervalMs, remotiveSource, type RemotiveJob } from '../src/remotive.ts';
import { companyFromLink, parseRss, splitTitle, weworkremotelySource } from '../src/weworkremotely.ts';

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');
const json = <T>(name: string): T => JSON.parse(fx(name)) as T;
const now = () => new Date('2026-10-06T12:00:00Z');

/** HttpClient that serves canned bodies by exact URL and records every request. */
function fakeHttp(routes: Record<string, string>) {
  const calls: string[] = [];
  const http: HttpClient = {
    async get(url) {
      calls.push(url);
      const body = routes[url];
      if (body === undefined) return { status: 404, url, headers: {}, text: async () => '', json: async () => ({}) as never };
      return { status: 200, url, headers: {}, text: async () => body, json: async <T>() => JSON.parse(body) as T };
    },
  };
  return { http, calls };
}

async function run(source: JobSource, config: Record<string, unknown>, http: HttpClient) {
  const ctx: SourceContext = { http, config, signal: new AbortController().signal, now };
  const refs: RawJobRef[] = [];
  for await (const r of source.discover(ctx)) refs.push(r);
  const jobs = [];
  for (const ref of refs) {
    const raw: RawJob = await source.fetch(ref, ctx);
    const job = source.extract(raw, { config, now });
    expect(() => CanonicalJob.parse(job)).not.toThrow();
    jobs.push(job);
  }
  return { refs, jobs };
}

describe('registry', () => {
  it('registers every implemented kind with its API host; workable stays unimplemented', () => {
    for (const [kind, host] of [
      ['greenhouse', 'boards-api.greenhouse.io'],
      ['lever', 'api.lever.co'],
      ['ashby', 'api.ashbyhq.com'],
      ['remotive', 'remotive.com'],
      ['weworkremotely', 'weworkremotely.com'],
      ['hn_whoishiring', 'hn.algolia.com'],
    ] as const) {
      expect(getSource(kind)?.kind).toBe(kind);
      expect(sourceApiHost(kind)).toBe(host);
    }
    expect(getSource('workable')).toBeUndefined();
  });
});

describe('lever adapter', () => {
  const postings = json<LeverPosting[]>('lever-spotify.json');
  const url = 'https://api.lever.co/v0/postings/spotify?mode=json';

  it('discovers inline postings and extracts canonical jobs with provenance', async () => {
    const net = fakeHttp({ [url]: fx('lever-spotify.json') });
    const { refs, jobs } = await run(leverSource, { slug: 'spotify', company: 'Spotify' }, net.http);
    expect(net.calls).toEqual([url]);
    expect(refs).toHaveLength(postings.length);
    const j = jobs[0]!;
    expect(j).toMatchObject({ sourceKind: 'lever', company: 'Spotify', url: postings[0]!.hostedUrl, discoveryMethod: 'api', remotePolicy: 'hybrid', employmentType: 'full_time' });
    expect(j.locations).toEqual(['London', 'Stockholm']);
    expect(j.descriptionText.length).toBeGreaterThan(200);
    expect(j.postedAt).toBe(new Date(postings[0]!.createdAt!).toISOString());
    expect(j.provenance.locations).toMatchObject({ source: 'lever:spotify', method: 'api_field', path: 'categories.allLocations' });
    expect(jobs.map((x) => x.remotePolicy)).toContain('remote');
    expect(jobs.map((x) => x.remotePolicy)).toContain('onsite');
  });

  it('uses the EU API host for region=eu, maps salary and commitment', async () => {
    const p: LeverPosting = {
      ...postings[0]!,
      categories: { location: 'Berlin', commitment: 'Full Time Contractor' },
      salaryRange: { min: 90000, max: 120000, currency: 'eur', interval: 'per-year-salary' },
    };
    const net = fakeHttp({ 'https://api.eu.lever.co/v0/postings/acme?mode=json': JSON.stringify([p]) });
    const { jobs } = await run(leverSource, { slug: 'acme', region: 'eu' }, net.http);
    expect(jobs[0]).toMatchObject({ company: 'acme', salaryMin: 90000, salaryMax: 120000, currency: 'EUR', employmentType: 'contract', country: 'DE' });
  });

  it('fails loudly on a non-array response', async () => {
    const net = fakeHttp({ [url]: '{"ok":false}' });
    await expect(run(leverSource, { slug: 'spotify' }, net.http)).rejects.toThrow(/unexpected response shape/);
  });
});

describe('ashby adapter', () => {
  const board = json<{ jobs: AshbyJob[] }>('ashby-cohere.json');
  const url = 'https://api.ashbyhq.com/posting-api/job-board/cohere?includeCompensation=true';

  it('extracts workplace type, locations, salary (yearly only) and skips unlisted postings', async () => {
    const withUnlisted = { jobs: [...board.jobs, { ...board.jobs[0]!, id: 'hidden', isListed: false }] };
    const net = fakeHttp({ [url]: JSON.stringify(withUnlisted) });
    const { refs, jobs } = await run(ashbySource, { slug: 'cohere', company: 'Cohere' }, net.http);
    expect(refs).toHaveLength(board.jobs.length);
    expect(refs.map((r) => r.sourceJobId)).not.toContain('hidden');
    const j = jobs[0]!;
    expect(j).toMatchObject({ sourceKind: 'ashby', company: 'Cohere', remotePolicy: 'remote', employmentType: 'full_time' });
    expect(j.locations).toEqual(['Toronto', 'Canada']);
    expect(j.country).toBe('CA');
    expect(j.salaryMin).toBeGreaterThan(1000);
    expect(j.currency).toHaveLength(3);
    expect(j.provenance.salaryMin?.path).toContain('compensation');
    expect(j.descriptionText).not.toMatch(/<[a-z]/i);
  });

  it('ignores hourly and non-salary compensation components', () => {
    const base = { id: '1', title: 't', jobUrl: 'https://x.test/1' } as AshbyJob;
    expect(yearlySalary({ ...base, compensation: { summaryComponents: [{ compensationType: 'Salary', interval: '1 HOUR', minValue: 50, maxValue: 90, currencyCode: 'USD' }] } })).toBeUndefined();
    expect(yearlySalary({ ...base, compensation: { summaryComponents: [{ compensationType: 'EquityPercentage', interval: 'NONE' }] } })).toBeUndefined();
    expect(yearlySalary({ ...base, compensation: { summaryComponents: [{ compensationType: 'Salary', interval: '1 YEAR', minValue: 1, maxValue: 2, currencyCode: 'usd' }] } })).toEqual({ min: 1, max: 2, currency: 'USD' });
  });
});

describe('remotive adapter', () => {
  const body = json<{ jobs: RemotiveJob[] }>('remotive-ai-engineer.json');

  it('issues one request per query, dedupes across queries, and carries attribution', async () => {
    const net = fakeHttp({
      'https://remotive.com/api/remote-jobs?search=ai%20engineer': JSON.stringify(body),
      'https://remotive.com/api/remote-jobs?search=llm': JSON.stringify({ jobs: [body.jobs[0]] }),
    });
    const { refs, jobs } = await run(remotiveSource, { queries: ['ai engineer', 'llm'] }, net.http);
    expect(net.calls).toHaveLength(2);
    expect(refs).toHaveLength(body.jobs.length);
    const j = jobs[0]!;
    expect(j).toMatchObject({ sourceKind: 'remotive', remotePolicy: 'remote', discoveryMethod: 'api', url: body.jobs[0]!.url });
    expect(j.provenance.attribution?.path).toMatch(/Remotive — link back required/);
    expect(j.locations.length).toBeGreaterThan(0);
  });

  it('requires queries and spaces scans 6h per query (<= 4 requests/day)', () => {
    expect(() => remotiveSource.extract({ ref: { sourceJobId: '1', url: 'https://x.test' }, payload: body.jobs[0], fetchedAt: '' }, { config: {}, now })).toThrow(/query/);
    expect(remotiveMinIntervalMs(1)).toBe(6 * 3600_000);
    expect(remotiveMinIntervalMs(5)).toBe(30 * 3600_000);
  });

  it('parses yearly salaries only', () => {
    expect(parseYearlySalary('$120k - $150k')).toEqual({ min: 120000, max: 150000, currency: 'USD' });
    expect(parseYearlySalary('€70,000-90,000')).toEqual({ min: 70000, max: 90000, currency: 'EUR' });
    expect(parseYearlySalary('$45-$120/Hour')).toBeUndefined();
    expect(parseYearlySalary(undefined)).toBeUndefined();
  });
});

describe('weworkremotely adapter', () => {
  const xml = fx('wwr-programming.xml');

  it('parses RSS items without a dependency', () => {
    const items = parseRss(xml);
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({ title: 'Toptal: Salesforce Platform Lead for Global Industrial Company', region: 'North America Only' });
    expect(items[0]!.description).toMatch(/^<p>/); // entity-decoded HTML
    expect(parseRss('<rss><item><title><![CDATA[A & B: Dev]]></title><link>https://x.test/1</link></item></rss>')[0]!.title).toBe('A & B: Dev');
    expect(splitTitle('Glean: Application Security Engineer')).toEqual({ company: 'Glean', title: 'Application Security Engineer' });
    expect(splitTitle('Just a title')).toEqual({ title: 'Just a title' });
  });

  it('extracts remote canonical jobs with attribution and dedupes across categories', async () => {
    const url = 'https://weworkremotely.com/categories/remote-programming-jobs.rss';
    const net = fakeHttp({ [url]: xml, 'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss': xml });
    const { refs, jobs } = await run(weworkremotelySource, { categories: ['remote-programming-jobs', 'remote-devops-sysadmin-jobs'] }, net.http);
    expect(net.calls).toHaveLength(2);
    expect(refs).toHaveLength(5);
    expect(jobs[0]).toMatchObject({ sourceKind: 'weworkremotely', company: 'Toptal', title: 'Salesforce Platform Lead for Global Industrial Company', remotePolicy: 'remote', discoveryMethod: 'feed' });
    expect(jobs[0]!.locations).toEqual(['North America Only']);
    expect(jobs[0]!.descriptionText).not.toMatch(/<[a-z]/i);
    expect(jobs[0]!.postedAt).toBe('2026-09-24T14:45:20.000Z');
    expect(jobs[0]!.provenance.attribution?.path).toMatch(/link back required/);
  });

  it('derives the company from the link slug when the title has no "Company:" and skips items where it cannot', async () => {
    expect(companyFromLink('https://weworkremotely.com/remote-jobs/acme-corp-senior-engineer', 'Senior Engineer')).toBe('Acme Corp');
    expect(companyFromLink('https://weworkremotely.com/remote-jobs/senior-engineer', 'Senior Engineer')).toBeUndefined();
    expect(companyFromLink('https://weworkremotely.com/remote-jobs/acme-12345', 'Senior Engineer')).toBeUndefined();
    const item = (title: string, slug: string) =>
      `<item><title>${title}</title><link>https://weworkremotely.com/remote-jobs/${slug}</link><guid>https://weworkremotely.com/remote-jobs/${slug}</guid><region>Anywhere</region></item>`;
    const feed = `<rss version="2.0"><channel>${item('Glean: Security Engineer', 'glean-security-engineer')}${item('Staff Engineer', 'acme-corp-staff-engineer')}${item('Mystery Role', 'mystery-role')}</channel></rss>`;
    const net = fakeHttp({ 'https://weworkremotely.com/categories/remote-programming-jobs.rss': feed });
    const { jobs } = await run(weworkremotelySource, {}, net.http);
    expect(jobs.map((j) => [j.company, j.title])).toEqual([
      ['Glean', 'Security Engineer'],
      ['Acme Corp', 'Staff Engineer'],
    ]);
    expect(jobs[1]!.provenance.company?.path).toMatch(/link slug/);
  });

  it('rejects a non-RSS response instead of returning zero jobs', async () => {
    const url = 'https://weworkremotely.com/categories/remote-programming-jobs.rss';
    const net = fakeHttp({ [url]: '<html>nope</html>' });
    await expect(run(weworkremotelySource, {}, net.http)).rejects.toThrow(/not an RSS/);
  });
});

describe('hn who-is-hiring adapter', () => {
  const comments = json<{ hits: Array<{ objectID: string; comment_text: string; parent_id: number; story_id: number }> }>('hn-comments.json');
  const storyUrl = 'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring';
  const commentsUrl = 'https://hn.algolia.com/api/v1/search?tags=comment,story_49922569&hitsPerPage=1000';

  it('picks the latest "Who is hiring?" story and keeps top-level comments only', async () => {
    const net = fakeHttp({
      [storyUrl]: JSON.stringify({ hits: [{ objectID: '49922568', title: 'Ask HN: Who wants to be hired? (October 2026)' }, ...json<{ hits: unknown[] }>('hn-story.json').hits] }),
      [commentsUrl]: fx('hn-comments.json'),
    });
    const { refs, jobs } = await run(hnSource, {}, net.http);
    const topLevel = comments.hits.filter((h) => String(h.parent_id) === '49922569');
    expect(refs).toHaveLength(topLevel.length);
    expect(refs[0]!.url).toBe(`https://news.ycombinator.com/item?id=${topLevel[0]!.objectID}`);
    const manifest = jobs[0]!;
    expect(manifest).toMatchObject({ sourceKind: 'hn_whoishiring', company: 'Manifest', remotePolicy: 'remote', title: 'See posting' });
    expect(manifest.applicationUrl).toMatch(/^https:\/\/www\.manifestcyber\.com/);
    expect(manifest.provenance.company?.method).toBe('regex');
    expect(manifest.provenance.attribution).toBeDefined();
    const flow = jobs[1]!;
    expect(flow).toMatchObject({ company: 'Flow Traders', title: 'Research Engineer' });
    expect(flow.locations).toEqual(['Hong Kong']);
  });

  it('skips comments with neither a parseable company nor a role (no "See posting" ghosts)', async () => {
    const hit = (id: string, text: string) => ({ objectID: id, comment_text: text, parent_id: 49922569, story_id: 49922569 });
    const net = fakeHttp({
      [storyUrl]: fx('hn-story.json'),
      [commentsUrl]: JSON.stringify({
        hits: [hit('1', 'Acme | Backend Engineer | Remote'), hit('2', 'Thanks for the thread, great month!'), hit('3', 'Foo | Remote | NYC'), hit('4', 'lol')],
      }),
    });
    const { jobs } = await run(hnSource, {}, net.http);
    expect(jobs.map((j) => [j.sourceJobId, j.company, j.title])).toEqual([
      ['1', 'Acme', 'Backend Engineer'],
      ['3', 'Foo', 'See posting'], // company known: kept (the later title filter decides)
    ]);
  });

  it('parses the pipe header best-effort', () => {
    expect(parseHeader('Acme | Senior ML Engineer | Toronto, ON | ONSITE | Full Time | $150k-$200k')).toEqual({
      company: 'Acme',
      title: 'Senior ML Engineer',
      locations: ['Toronto, ON'],
      remote: 'onsite',
      employment: 'Full Time',
      salary: '$150k-$200k',
    });
    expect(parseHeader('Foo (https://foo.io) | Backend Developer | REMOTE (US) | Visa')).toMatchObject({ company: 'Foo', title: 'Backend Developer', remote: 'remote', locations: ['REMOTE (US)'] });
    expect(parseHeader('Empower Pharmacy is hiring engineers to build things')).toMatchObject({ company: 'Empower Pharmacy', locations: [] });
  });

  it('converts HN html and finds the first non-HN link', () => {
    const html = 'Co | Dev | Remote<p>Apply: <a href="https:&#x2F;&#x2F;news.ycombinator.com&#x2F;item?id=1">hn</a> <a href="https:&#x2F;&#x2F;co.example&#x2F;jobs&#x2F;1">x</a>';
    expect(commentToText(html)).toContain('\nApply:');
    expect(firstExternalLink(html)).toBe('https://co.example/jobs/1');
    expect(firstExternalLink('no links')).toBeUndefined();
  });
});
