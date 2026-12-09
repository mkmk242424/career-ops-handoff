import { describe, expect, it } from 'vitest';
import { BlockedError, type HttpClient, type HttpResponse } from '@career-ops/core';
import { RetryAfterBlockedError } from '../src/http.ts';
import {
  detectAtsFromUrl,
  followRedirects,
  isBoardUrl,
  rankCandidates,
  resolveApplyUrl,
  resolveListing,
  sniffCareerPlatform,
} from '../src/resolve-apply.ts';

const LEVER_ID = '0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11';

describe('detectAtsFromUrl (table)', () => {
  const cases: Array<[string, string, ReturnType<typeof detectAtsFromUrl>]> = [
    ['greenhouse boards', 'https://boards.greenhouse.io/acme/jobs/4001', { kind: 'greenhouse', slug: 'acme', jobId: '4001', postingUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001' }],
    ['greenhouse job-boards + tracking', 'https://job-boards.greenhouse.io/acme/jobs/4001?gh_src=x&utm_source=google', { kind: 'greenhouse', slug: 'acme', jobId: '4001', postingUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001' }],
    ['greenhouse EU stays EU', 'https://job-boards.eu.greenhouse.io/acme/jobs/77', { kind: 'greenhouse', slug: 'acme', jobId: '77', postingUrl: 'https://job-boards.eu.greenhouse.io/acme/jobs/77' }],
    ['greenhouse board index (no job id)', 'https://boards.greenhouse.io/acme', { kind: 'greenhouse', slug: 'acme', postingUrl: 'https://job-boards.greenhouse.io/acme' }],
    ['greenhouse slug with gh_jid', 'https://boards.greenhouse.io/acme?gh_jid=123', { kind: 'greenhouse', slug: 'acme', jobId: '123', postingUrl: 'https://job-boards.greenhouse.io/acme/jobs/123' }],
    ['greenhouse embed with token', 'https://boards.greenhouse.io/embed/job_app?for=acme&token=4001', { kind: 'greenhouse', slug: 'acme', jobId: '4001', postingUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001' }],
    ['greenhouse embed board only', 'https://boards.greenhouse.io/embed/job_board?for=acme', { kind: 'greenhouse', slug: 'acme', postingUrl: 'https://job-boards.greenhouse.io/acme' }],
    ['company page with gh_jid', 'https://www.stripe-like.example/careers/job?gh_jid=555&gh_src=abc', { kind: 'greenhouse', jobId: '555', postingUrl: 'https://www.stripe-like.example/careers/job?gh_jid=555' }],
    ['company page with non-numeric gh_jid is ignored', 'https://company.example/jobs?gh_jid=abc', null],
    ['lever', `https://jobs.lever.co/globex/${LEVER_ID}`, { kind: 'lever', slug: 'globex', jobId: LEVER_ID, postingUrl: `https://jobs.lever.co/globex/${LEVER_ID}` }],
    ['lever apply suffix + utm', `https://jobs.lever.co/globex/${LEVER_ID.toUpperCase()}/apply?lever-source=x`, { kind: 'lever', slug: 'globex', jobId: LEVER_ID, postingUrl: `https://jobs.lever.co/globex/${LEVER_ID}` }],
    ['lever EU', `https://jobs.eu.lever.co/globex/${LEVER_ID}`, { kind: 'lever', slug: 'globex', jobId: LEVER_ID, postingUrl: `https://jobs.eu.lever.co/globex/${LEVER_ID}` }],
    ['lever board index', 'https://jobs.lever.co/globex', { kind: 'lever', slug: 'globex', postingUrl: 'https://jobs.lever.co/globex' }],
    ['ashby', `https://jobs.ashbyhq.com/openai-like/${LEVER_ID}`, { kind: 'ashby', slug: 'openai-like', jobId: LEVER_ID, postingUrl: `https://jobs.ashbyhq.com/openai-like/${LEVER_ID}` }],
    ['ashby application suffix', `https://jobs.ashbyhq.com/openai-like/${LEVER_ID}/application`, { kind: 'ashby', slug: 'openai-like', jobId: LEVER_ID, postingUrl: `https://jobs.ashbyhq.com/openai-like/${LEVER_ID}` }],
    ['ashby_jid on company page', `https://company.example/careers?ashby_jid=${LEVER_ID}`, { kind: 'ashby', jobId: LEVER_ID, postingUrl: `https://company.example/careers?ashby_jid=${LEVER_ID}` }],
    ['workday', 'https://magna.wd3.myworkdayjobs.com/en-US/Magna/job/Markham-ON/Senior-AI-Engineer_R-12345', { kind: 'workday', slug: 'magna', jobId: 'R-12345', postingUrl: 'https://magna.wd3.myworkdayjobs.com/en-US/Magna/job/Markham-ON/Senior-AI-Engineer_R-12345' }],
    ['smartrecruiters', 'https://jobs.smartrecruiters.com/Visa/743999876543210-senior-ml-engineer', { kind: 'smartrecruiters', slug: 'Visa', jobId: '743999876543210', postingUrl: 'https://jobs.smartrecruiters.com/Visa/743999876543210-senior-ml-engineer' }],
    ['workable', 'https://apply.workable.com/acme-co/j/ABCD1234/', { kind: 'workable', slug: 'acme-co', jobId: 'ABCD1234', postingUrl: 'https://apply.workable.com/acme-co/j/ABCD1234' }],
    ['bamboohr careers path', 'https://acme.bamboohr.com/careers/42', { kind: 'bamboohr', slug: 'acme', jobId: '42', postingUrl: 'https://acme.bamboohr.com/careers/42' }],
    ['bamboohr legacy view.php', 'https://acme.bamboohr.com/jobs/view.php?id=42', { kind: 'bamboohr', slug: 'acme', jobId: '42', postingUrl: 'https://acme.bamboohr.com/jobs/view.php?id=42' }],
    ['icims', 'https://careers-acme.icims.com/jobs/1234/ai-engineer/job', { kind: 'icims', slug: 'acme', jobId: '1234', postingUrl: 'https://careers-acme.icims.com/jobs/1234/ai-engineer/job' }],
    ['LinkedIn publisher link is not an ATS', 'https://www.linkedin.com/jobs/view/3900001', null],
    ['Indeed publisher link is not an ATS', 'https://ca.indeed.com/viewjob?jk=abcdef', null],
    ['plain company page', 'https://careers.globex.example/apply/77', null],
    ['garbage', 'not a url', null],
    ['non-http scheme', 'javascript:alert(1)', null],
  ];
  it.each(cases)('%s', (_name, url, expected) => {
    expect(detectAtsFromUrl(url)).toEqual(expected);
  });
  it('has at least 20 cases', () => expect(cases.length).toBeGreaterThanOrEqual(20));
});

describe('board classification and candidate ranking', () => {
  it('flags LinkedIn/Indeed/ZipRecruiter/Glassdoor and aggregator redirectors as boards, not company sites', () => {
    for (const u of ['https://www.linkedin.com/jobs/view/1', 'https://ca.indeed.com/viewjob?jk=1', 'https://www.ziprecruiter.com/c/x/Job/y', 'https://www.glassdoor.ca/job-listing/x', 'https://www.adzuna.ca/land/ad/1', 'https://jooble.org/away/1']) {
      expect(isBoardUrl(u)).toBe(true);
    }
    expect(isBoardUrl('https://careers.globex.example/apply/77')).toBe(false);
    expect(isBoardUrl('https://notlinkedin.com/x')).toBe(false);
  });

  it('prefers ATS links, then direct company links, then other company links, then followable boards, then LinkedIn/Indeed', () => {
    const ranked = rankCandidates([
      { url: 'https://www.linkedin.com/jobs/view/1', publisher: 'LinkedIn' },
      { url: 'https://ca.indeed.com/viewjob?jk=1', publisher: 'Indeed' },
      { url: 'https://jooble.org/away/9' },
      { url: 'https://other.example/job/1' },
      { url: 'https://careers.globex.example/apply/77', isDirect: true },
      { url: 'https://boards.greenhouse.io/acme/jobs/4001' },
      { url: 'https://other.example/job/1' }, // duplicate
      { url: 'nonsense' },
    ]);
    expect(ranked.map((c) => c.url)).toEqual([
      'https://boards.greenhouse.io/acme/jobs/4001',
      'https://careers.globex.example/apply/77',
      'https://other.example/job/1',
      'https://jooble.org/away/9',
      'https://www.linkedin.com/jobs/view/1',
      'https://ca.indeed.com/viewjob?jk=1',
    ]);
  });
});

interface Route {
  status: number;
  location?: string;
  body?: string;
  throw?: Error;
}

/** HttpClient with request()+get() over a route table keyed "METHOD url" (GET routes also answer HEAD). */
function fakeNet(routes: Record<string, Route>) {
  const calls: string[] = [];
  const respond = (method: string, url: string): HttpResponse => {
    calls.push(`${method} ${url}`);
    const r = routes[`${method} ${url}`] ?? routes[`GET ${url}`] ?? { status: 404 };
    if (r.throw) throw r.throw;
    const body = method === 'HEAD' ? '' : (r.body ?? '');
    return {
      status: r.status,
      url,
      headers: r.location ? { location: r.location } : {},
      text: async () => body,
      json: async <T>() => JSON.parse(body) as T,
    };
  };
  const http: HttpClient = {
    async get(url) {
      return respond('GET', url);
    },
    async request(url, o) {
      return respond(o?.method ?? 'GET', url);
    },
  };
  return { http, calls };
}

describe('followRedirects', () => {
  it('follows a redirect chain and stops as soon as an ATS URL appears (no request to the ATS)', async () => {
    const { http, calls } = fakeNet({
      'GET https://www.adzuna.ca/land/ad/1': { status: 302, location: 'https://track.example/r?u=1' },
      'GET https://track.example/r?u=1': { status: 301, location: `https://jobs.lever.co/globex/${LEVER_ID}` },
    });
    const r = await followRedirects(http, 'https://www.adzuna.ca/land/ad/1');
    expect(r.finalUrl).toBe(`https://jobs.lever.co/globex/${LEVER_ID}`);
    expect(r.chain).toHaveLength(3);
    expect(r.blocked).toBe(false);
    expect(calls).toEqual(['HEAD https://www.adzuna.ca/land/ad/1', 'HEAD https://track.example/r?u=1']);
  });

  it('falls back to GET when HEAD is rejected with 405', async () => {
    const { http, calls } = fakeNet({
      'HEAD https://h.example/a': { status: 405 },
      'GET https://h.example/a': { status: 302, location: 'https://h.example/b' },
      'HEAD https://h.example/b': { status: 200 },
    });
    const r = await followRedirects(http, 'https://h.example/a');
    expect(r.finalUrl).toBe('https://h.example/b');
    expect(calls).toEqual(['HEAD https://h.example/a', 'GET https://h.example/a', 'HEAD https://h.example/b']);
  });

  it('caps hops (6 by default) and keeps the last URL reached', async () => {
    const routes: Record<string, Route> = {};
    for (let i = 0; i < 20; i++) routes[`HEAD https://loop.example/${i}`] = { status: 302, location: `https://loop.example/${i + 1}` };
    const { http, calls } = fakeNet(routes);
    const r = await followRedirects(http, 'https://loop.example/0');
    expect(r.finalUrl).toBe('https://loop.example/6');
    expect(r.chain).toHaveLength(7);
    expect(calls).toHaveLength(7);
    expect(r.blocked).toBe(false);
  });

  it('breaks redirect loops', async () => {
    const { http } = fakeNet({
      'HEAD https://l.example/a': { status: 302, location: 'https://l.example/b' },
      'HEAD https://l.example/b': { status: 302, location: 'https://l.example/a' },
    });
    const r = await followRedirects(http, 'https://l.example/a');
    expect(r.finalUrl).toBe('https://l.example/b');
  });

  it('stops on 429 / 403 (BlockedError), keeps the last URL, and does not retry or evade', async () => {
    const { http, calls } = fakeNet({
      'HEAD https://a.example/1': { status: 302, location: 'https://b.example/2' },
      'HEAD https://b.example/2': { status: 429, throw: new RetryAfterBlockedError('https://b.example/2', 'HTTP 429', 429, 60_000) },
    });
    const r = await followRedirects(http, 'https://a.example/1');
    expect(r).toMatchObject({ finalUrl: 'https://b.example/2', blocked: true });
    expect(calls).toEqual(['HEAD https://a.example/1', 'HEAD https://b.example/2']);
  });

  it('never requests LinkedIn / Indeed links', async () => {
    const { http, calls } = fakeNet({});
    const r = await followRedirects(http, 'https://www.linkedin.com/jobs/view/1');
    expect(r.finalUrl).toBe('https://www.linkedin.com/jobs/view/1');
    expect(calls).toHaveLength(0);
  });

  it('falls back to a single get() (its final URL) for clients without request()', async () => {
    const http: HttpClient = {
      async get(url) {
        return { status: 200, url: 'https://boards.greenhouse.io/acme/jobs/9', headers: {}, text: async () => '', json: async () => ({}) as never };
      },
    };
    const r = await followRedirects(http, 'https://tracker.example/x');
    expect(r.finalUrl).toBe('https://boards.greenhouse.io/acme/jobs/9');
  });
});

describe('resolveApplyUrl / resolveListing', () => {
  it('returns the ATS candidate even when it is not first, with publisher and resolvedFrom', async () => {
    const { http } = fakeNet({});
    const r = await resolveApplyUrl(http, [
      { url: 'https://www.linkedin.com/jobs/view/1', publisher: 'LinkedIn' },
      { url: 'https://boards.greenhouse.io/acme/jobs/4001?gh_src=x', publisher: 'Acme Careers', isDirect: true },
    ]);
    expect(r).toMatchObject({
      applyType: 'ats',
      finalUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001',
      publisher: 'Acme Careers',
      resolvedFrom: 'https://boards.greenhouse.io/acme/jobs/4001?gh_src=x',
      ats: { kind: 'greenhouse', slug: 'acme', jobId: '4001' },
    });
  });

  it('LinkedIn/Indeed-only links become board_easy_apply without any request', async () => {
    const { http, calls } = fakeNet({});
    const r = await resolveApplyUrl(http, [
      { url: 'https://www.linkedin.com/jobs/view/1', publisher: 'LinkedIn' },
      { url: 'https://ca.indeed.com/viewjob?jk=1', publisher: 'Indeed' },
    ]);
    expect(r).toMatchObject({ applyType: 'board_easy_apply', ats: null, publisher: 'LinkedIn' });
    expect(calls).toHaveLength(0);
  });

  it('a company link that never reaches an ATS is external_unknown', async () => {
    const { http } = fakeNet({ 'HEAD https://careers.globex.example/apply/77': { status: 200 } });
    const r = await resolveApplyUrl(http, [{ url: 'https://careers.globex.example/apply/77', isDirect: true }]);
    expect(r).toMatchObject({ applyType: 'external_unknown', ats: null, finalUrl: 'https://careers.globex.example/apply/77', hops: 0 });
  });

  it('detects gh_jid on the redirect target of a company link', async () => {
    const { http } = fakeNet({
      'HEAD https://careers.globex.example/apply/77': { status: 301, location: 'https://careers.globex.example/jobs?gh_jid=555' },
    });
    const r = await resolveApplyUrl(http, [{ url: 'https://careers.globex.example/apply/77', isDirect: true }]);
    expect(r?.ats).toMatchObject({ kind: 'greenhouse', jobId: '555' });
    expect(r?.ats?.slug).toBeUndefined();
    expect(r?.applyType).toBe('ats');
  });

  it('a blocked walk keeps the URL and flags it, never throwing', async () => {
    const { http } = fakeNet({ 'HEAD https://careers.globex.example/x': { status: 403, throw: new BlockedError('https://careers.globex.example/x', 'HTTP 403', 403) } });
    const r = await resolveApplyUrl(http, [{ url: 'https://careers.globex.example/x' }]);
    expect(r).toMatchObject({ blocked: true, applyType: 'external_unknown', finalUrl: 'https://careers.globex.example/x' });
  });

  it('fetches the full JD from the ATS public API for greenhouse / lever / ashby', async () => {
    const { http, calls } = fakeNet({
      'GET https://boards-api.greenhouse.io/v1/boards/acme/jobs/4001': { status: 200, body: JSON.stringify({ content: '&lt;p&gt;Full &amp;amp; complete JD&lt;/p&gt;' }) },
      [`GET https://api.lever.co/v0/postings/globex/${LEVER_ID}`]: { status: 200, body: JSON.stringify({ description: '<p>Lever intro</p>', lists: [{ text: 'You will', content: '<li>build agents</li>' }], additional: '<p>Perks</p>' }) },
      'GET https://api.ashbyhq.com/posting-api/job-board/openai-like': { status: 200, body: JSON.stringify({ jobs: [{ id: LEVER_ID, descriptionPlain: 'Ashby plain JD' }] }) },
    });
    const gh = await resolveListing(http, [{ url: 'https://boards.greenhouse.io/acme/jobs/4001' }]);
    expect(gh?.jd?.text).toBe('Full & complete JD');
    const lv = await resolveListing(http, [{ url: `https://jobs.lever.co/globex/${LEVER_ID}` }]);
    expect(lv?.jd?.text).toContain('Lever intro');
    expect(lv?.jd?.text).toContain('- build agents');
    const ab = await resolveListing(http, [{ url: `https://jobs.ashbyhq.com/openai-like/${LEVER_ID}` }]);
    expect(ab?.jd?.text).toBe('Ashby plain JD');
    expect(calls.filter((c) => c.startsWith('GET https://'))).toHaveLength(3);
  });

  it('skips the JD fetch when the slug is unknown (gh_jid on a company page) or the kind has no public API', async () => {
    const { http, calls } = fakeNet({});
    const r = await resolveListing(http, [{ url: 'https://company.example/job?gh_jid=555' }]);
    expect(r?.jd).toBeUndefined();
    const w = await resolveListing(http, [{ url: 'https://magna.wd3.myworkdayjobs.com/en-US/Magna/job/X/Y_R-1' }]);
    expect(w?.ats?.kind).toBe('workday');
    expect(w?.jd).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe('career-site platforms (real URLs from the queue)', () => {
  it('Stripe career listing -> Greenhouse board stripe', () => {
    expect(detectAtsFromUrl('https://stripe.com/careers/listing/ai-engineer/8144196?gh_src=73vnei')).toMatchObject({ kind: 'greenhouse', slug: 'stripe', jobId: '8144196', postingUrl: 'https://job-boards.greenhouse.io/stripe/jobs/8144196' });
    expect(detectAtsFromUrl('https://stripe.com/jobs/search?gh_jid=8144196')).toMatchObject({ kind: 'greenhouse', slug: 'stripe', jobId: '8144196' });
  });
  it('Teamtailor (Axmed)', () => {
    expect(detectAtsFromUrl('https://axmed.teamtailor.com/jobs/8175859-ai-engineer')).toMatchObject({ kind: 'teamtailor', slug: 'axmed', jobId: '8175859' });
  });
  it('Eightfold on a custom domain (Insight)', () => {
    expect(detectAtsFromUrl('https://careers.insight.com/careers/job/171841764664?domain=insight.com')).toMatchObject({ kind: 'eightfold', slug: 'insight.com', jobId: '171841764664' });
    expect(detectAtsFromUrl('https://insight.eightfold.ai/careers/job/171841764664')).toMatchObject({ kind: 'eightfold', slug: 'insight' });
  });
  it('Phenom (RBC, Bell)', () => {
    expect(detectAtsFromUrl('https://jobs.rbc.com/ca/en/job/RBCAA0088R0000186389EXTERNALENCA/Full-Stack-Developer-Conversational-AI?utm_source=LinkedIn')).toMatchObject({ kind: 'phenom', slug: 'jobs.rbc.com', jobId: 'RBCAA0088R0000186389EXTERNALENCA', postingUrl: 'https://jobs.rbc.com/ca/en/job/RBCAA0088R0000186389EXTERNALENCA/Full-Stack-Developer-Conversational-AI' });
    expect(detectAtsFromUrl('https://jobs.bell.ca/ca/en/job/BECACA432255EXTERNALENCA/AI-and-Automation-Developer')).toMatchObject({ kind: 'phenom', slug: 'jobs.bell.ca' });
  });
  it('Scotiabank (SuccessFactors) needs the page: URL alone is unknown, the HTML says successfactors', () => {
    const url = 'https://jobs.scotiabank.com/job/Toronto-Software-Engineer-%28AI-Engineer%29-ON-M5H-1H1/605446017/';
    expect(detectAtsFromUrl(url)).toBeNull();
    expect(sniffCareerPlatform(url, '<link href="//rmkcdn.successfactors.com/c37ab1bb/x.css">')).toMatchObject({ kind: 'successfactors', jobId: '605446017' });
  });
  it('sniff: Phenom and Eightfold markers; plain pages stay unknown', () => {
    expect(sniffCareerPlatform('https://jobs.example.com/x', '<script src="https://cdn-prod-static.phenompeople.com/a.js">')).toMatchObject({ kind: 'phenom' });
    expect(sniffCareerPlatform('https://careers.x.com/j/1', '<a href="https://x.eightfold.ai/careers/job/123456789">')).toMatchObject({ kind: 'eightfold', slug: 'x', jobId: '123456789' });
    expect(sniffCareerPlatform('https://careers.x.com/j/1', '<html>apply</html>')).toBeNull();
  });
});
