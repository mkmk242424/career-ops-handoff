import { describe, expect, it } from 'vitest';
import { CanonicalJob, type HttpClient, type SourceContext } from '@career-ops/core';
import {
  BoardGuard,
  ChallengeStop,
  createGuardedLoader,
  detectChallenge,
  decodeApplyHref,
  indeedSource,
  linkedinSource,
  localClock,
  parseIndeedDetail,
  parseIndeedResults,
  parseLinkedInDetail,
  parseLinkedInResults,
  parseRelativeDate,
  parseZipRecruiterDetail,
  parseZipRecruiterResults,
  readLimits,
  ziprecruiterSource,
  type BoardDriver,
  type BoardListing,
  type LoadedPage,
} from '../src/boards/index.ts';
import { BOARD_BROWSER_KINDS, getSource } from '../src/registry.ts';
import * as F from './fixtures/boards.ts';

// 2026-10-07 is EDT (UTC-4): 16:00Z = 12:00 Toronto.
const NOON = new Date('2026-10-07T16:00:00Z');
const at = (iso: string) => () => new Date(iso);

describe('registry', () => {
  it('registers the three boards as browser sources', () => {
    for (const k of ['linkedin', 'indeed', 'ziprecruiter']) {
      expect(getSource(k)?.strategy).toBe('browser');
      expect(BOARD_BROWSER_KINDS).toContain(k);
    }
  });
});

describe('guard: hours', () => {
  it('Toronto 08:00-22:00 only', () => {
    const g = (iso: string) => new BoardGuard('linkedin', {}, at(iso)).inHours();
    expect(g('2026-10-07T11:59:00Z')).toBe(false); // 07:59
    expect(g('2026-10-07T12:00:00Z')).toBe(true); // 08:00
    expect(g('2026-10-08T01:59:00Z')).toBe(true); // 21:59
    expect(g('2026-10-08T02:00:00Z')).toBe(false); // 22:00
    expect(localClock(new Date('2026-10-08T03:30:00Z'), 'America/Toronto')).toEqual({ day: '2026-10-07', hour: 23 });
  });
});

describe('guard: caps + counters', () => {
  it('linkedin: 2 sessions and 60 views per day', () => {
    const g = new BoardGuard('linkedin', {}, at(NOON.toISOString()));
    expect(g.canStartSession()).toBe(true);
    g.recordSession();
    g.recordSession();
    expect(g.canStartSession()).toBe(false);
    expect(g.blockReason()).toMatch(/session cap/);
    const h = new BoardGuard('linkedin', {}, at(NOON.toISOString()));
    for (let i = 0; i < 60; i++) {
      expect(h.canView()).toBe(true);
      h.recordView();
    }
    expect(h.canView()).toBe(false);
    expect(h.viewsLeft()).toBe(0);
  });

  it('indeed / ziprecruiter: 100 views per day', () => {
    expect(readLimits('indeed', {}).maxDetailViewsPerDay).toBe(100);
    expect(readLimits('ziprecruiter', {}).maxDetailViewsPerDay).toBe(100);
  });

  it('persists via toState and resumes from config.guard; rolls over on a new Toronto day', () => {
    const a = new BoardGuard('linkedin', {}, at(NOON.toISOString()));
    a.recordSession();
    a.recordView();
    a.recordView();
    const state = a.toState();
    expect(state).toMatchObject({ day: '2026-10-07', sessions: 1, views: 2 });
    const same = new BoardGuard('linkedin', { guard: state }, at('2026-10-07T20:00:00Z'));
    expect(same.state.views).toBe(2);
    const next = new BoardGuard('linkedin', { guard: state }, at('2026-10-08T16:00:00Z'));
    expect(next.state).toMatchObject({ day: '2026-10-08', sessions: 0, views: 0 });
  });

  it('rolls over mid-run when the day changes', () => {
    let now = new Date('2026-10-08T01:30:00Z'); // 21:30 on the 7th
    const g = new BoardGuard('linkedin', {}, () => now);
    for (let i = 0; i < 60; i++) g.recordView();
    expect(g.canView()).toBe(false);
    now = new Date('2026-10-08T12:30:00Z'); // 08:30 on the 8th
    expect(g.canView()).toBe(true);
  });

  it('config can lower limits but never the 8 s page-load floor', () => {
    const l = readLimits('linkedin', { limits: { maxDetailViewsPerDay: 10, minGapMs: 1000 } });
    expect(l.maxDetailViewsPerDay).toBe(10);
    expect(l.minGapMs).toBe(8000);
  });

  it('keeps lastChallenge across days', () => {
    const g = new BoardGuard('linkedin', {}, at(NOON.toISOString()));
    g.recordChallenge({ kind: 'captcha', detail: 'x', url: 'https://www.linkedin.com/' });
    const next = new BoardGuard('linkedin', { guard: g.toState() }, at('2026-10-09T16:00:00Z'));
    expect(next.state.lastChallenge?.kind).toBe('captcha');
    expect(g.pauseUntil().toISOString()).toBe('2026-10-09T16:00:00.000Z'); // 48 h
  });
});

describe('challenge detector (synthetic snippets)', () => {
  const d = (html: string, url = 'https://www.linkedin.com/jobs/view/1/', status: number | null = 200) => detectChallenge({ url, status, html });
  it('status codes', () => {
    expect(d('<html></html>', undefined, 429)?.kind).toBe('rate_limited');
    expect(d('<html></html>', undefined, 999)?.kind).toBe('blocked');
  });
  it('login / checkpoint redirects', () => {
    expect(d('<html></html>', 'https://www.linkedin.com/login?session_redirect=x')?.kind).toBe('login_required');
    expect(d('<html></html>', 'https://www.linkedin.com/authwall?trk=x')?.kind).toBe('login_required');
    expect(d('<html></html>', 'https://www.linkedin.com/checkpoint/challenge/abc')?.kind).toBe('checkpoint');
    expect(d('<html></html>', 'https://secure.indeed.com/auth?continue=x')?.kind).toBe('login_required');
    expect(d('<html></html>', 'https://www.ziprecruiter.com/authn/login')?.kind).toBe('login_required');
  });
  it('page contents', () => {
    expect(d(F.CH_LINKEDIN_CHECKPOINT)?.kind).toBe('checkpoint');
    expect(d(F.CH_RECAPTCHA)?.kind).toBe('captcha');
    expect(d(F.CH_HCAPTCHA)?.kind).toBe('captcha');
    expect(d(F.CH_CLOUDFLARE)?.kind).toBe('captcha');
    expect(d(F.CH_LOGIN_FORM)?.kind).toBe('login_required');
    expect(d(F.CH_UNUSUAL, 'https://ca.indeed.com/jobs?q=x')?.kind).toBe('checkpoint');
  });
  it('normal pages and prose mentioning captcha are fine', () => {
    expect(d(F.NOT_CHALLENGE)).toBeNull();
    expect(d(F.LINKEDIN_DETAIL_EXTERNAL)).toBeNull();
    expect(d(F.INDEED_RESULTS, 'https://ca.indeed.com/jobs?q=ai')).toBeNull();
    expect(d(F.ZIP_RESULTS, 'https://www.ziprecruiter.com/jobs-search?search=ai')).toBeNull();
  });
  it('the invisible reCAPTCHA badge on a real job page is not a challenge, but a real challenge frame still is', () => {
    expect(d(F.NOT_CHALLENGE_RECAPTCHA_BADGE, 'https://job-boards.greenhouse.io/acme/jobs/1')).toBeNull();
    expect(d(F.CH_RECAPTCHA_BFRAME)?.kind).toBe('captcha');
    // The same badge on a sparse page (no content around it) still looks like an interstitial.
    const sparse = `<html><body><div class="grecaptcha-logo"><iframe src="https://www.recaptcha.net/recaptcha/enterprise/anchor?k=x&size=invisible"></iframe></div></body></html>`;
    expect(d(sparse)?.kind).toBe('captcha');
  });
});

function fakeDriver(pages: Record<string, string | Partial<LoadedPage>>, log: string[] = []) {
  let closed = 0;
  const driver: BoardDriver = {
    async goto(url) {
      log.push(url);
      const hit = Object.entries(pages).find(([k]) => url.startsWith(k));
      const v = hit?.[1];
      if (v === undefined) return { url, status: 404, html: '<html><body>not found</body></html>' };
      return typeof v === 'string' ? { url, status: 200, html: v } : { url, status: 200, html: '<html></html>', ...v };
    },
    async close() {
      closed++;
    },
  };
  return { driver, log, closedCount: () => closed };
}

describe('guarded loader', () => {
  it('waits at least 8 s between loads and stops on a challenge without retrying', async () => {
    const f = fakeDriver({ 'https://www.linkedin.com/ok': '<html><body>ok</body></html>', 'https://www.linkedin.com/bad': F.CH_RECAPTCHA });
    const guard = new BoardGuard('linkedin', {}, at(NOON.toISOString()));
    const sleeps: number[] = [];
    let t = 1_000_000;
    const load = createGuardedLoader(f.driver, guard, { sleep: async (ms) => void (sleeps.push(ms), (t += ms)), random: () => 0, clock: () => t });
    await load('https://www.linkedin.com/ok');
    await load('https://www.linkedin.com/ok');
    expect(sleeps).toEqual([8000]);
    await expect(load('https://www.linkedin.com/bad')).rejects.toBeInstanceOf(ChallengeStop);
    expect(guard.challenge?.kind).toBe('captcha');
    await expect(load('https://www.linkedin.com/ok')).rejects.toBeInstanceOf(ChallengeStop);
    expect(f.log.filter((u) => u.endsWith('/bad'))).toHaveLength(1);
    expect(f.log).toHaveLength(3); // nothing loaded after the challenge
  });
});

describe('apply-link decoding', () => {
  const gh = 'https://job-boards.greenhouse.io/acme/jobs/4001?gh_src=li';
  it('LinkedIn externalApply / safety/go', () => {
    expect(decodeApplyHref(`https://www.linkedin.com/jobs/view/externalApply/3900000001?url=${encodeURIComponent(gh)}&urlHash=x`, 'https://www.linkedin.com/')).toBe(gh);
    expect(decodeApplyHref(`/safety/go/?url=${encodeURIComponent(gh)}`, 'https://www.linkedin.com/jobs/view/1/')).toBe(gh);
  });
  it('Indeed applyUrl, /rc/clk is not decodable', () => {
    expect(decodeApplyHref(`https://ca.indeed.com/applystart?jk=a&applyUrl=${encodeURIComponent(gh)}`, 'https://ca.indeed.com/')).toBe(gh);
    expect(decodeApplyHref('https://ca.indeed.com/rc/clk?jk=aaaa&fccid=1', 'https://ca.indeed.com/')).toBeUndefined();
  });
  it('ZipRecruiter double-encoded apply_url; board targets are rejected; plain employer links pass through', () => {
    expect(decodeApplyHref(`https://www.ziprecruiter.com/ek/r?apply_url=${encodeURIComponent(encodeURIComponent(gh))}`, 'https://www.ziprecruiter.com/')).toBe(gh);
    expect(decodeApplyHref(`https://www.linkedin.com/safety/go/?url=${encodeURIComponent('https://www.linkedin.com/jobs/view/1')}`, 'https://www.linkedin.com/')).toBeUndefined();
    expect(decodeApplyHref('https://careers.example.com/apply/1', 'https://www.linkedin.com/')).toBe('https://careers.example.com/apply/1');
  });
  it('relative dates', () => {
    expect(parseRelativeDate('Posted 3 days ago', NOON)).toBe('2026-10-04T16:00:00.000Z');
    expect(parseRelativeDate('Reposted 1 week ago', NOON)).toBe('2026-09-30T16:00:00.000Z');
    expect(parseRelativeDate('Just posted', NOON)).toBe(NOON.toISOString());
    expect(parseRelativeDate('whenever', NOON)).toBeUndefined();
  });
});

describe('extractors (synthetic HTML)', () => {
  it('LinkedIn results + details', () => {
    const cards = parseLinkedInResults(F.LINKEDIN_RESULTS, 'https://www.linkedin.com/jobs/search/');
    expect(cards.map((c) => c.id)).toEqual(['3900000001', '3900000002']);
    expect(cards[0]).toMatchObject({ title: 'Senior AI Engineer', company: 'Acme Robotics', location: 'Toronto, ON (Hybrid)', url: 'https://www.linkedin.com/jobs/view/3900000001/' });

    const ext = parseLinkedInDetail(F.LINKEDIN_DETAIL_EXTERNAL, 'https://www.linkedin.com/jobs/view/3900000001/');
    expect(ext).toMatchObject({ title: 'Senior AI Engineer', company: 'Acme Robotics', location: 'Toronto, Ontario, Canada', postedText: '3 days ago', workplaceText: 'Hybrid' });
    expect(ext.apply).toMatchObject({ type: 'external', href: 'https://job-boards.greenhouse.io/acme/jobs/4001?gh_src=li' });
    expect(ext.descriptionHtml).toContain('LLM');

    expect(parseLinkedInDetail(F.LINKEDIN_DETAIL_EASY, 'https://www.linkedin.com/jobs/view/3900000002/').apply.type).toBe('easy');
    const btn = parseLinkedInDetail(F.LINKEDIN_DETAIL_BUTTON_ONLY, 'https://www.linkedin.com/jobs/view/5/');
    expect(btn.apply).toMatchObject({ type: 'external' });
    expect(btn.apply.href).toBeUndefined();
  });

  it('Indeed results + details', () => {
    const cards = parseIndeedResults(F.INDEED_RESULTS, 'https://ca.indeed.com/jobs?q=ai');
    expect(cards.map((c) => c.id)).toEqual(['aaaa1111bbbb2222', 'cccc3333dddd4444']);
    expect(cards[0]).toMatchObject({ title: 'AI Engineer', company: 'Hooli', location: 'Toronto, ON', url: 'https://ca.indeed.com/viewjob?jk=aaaa1111bbbb2222' });
    const ext = parseIndeedDetail(F.INDEED_DETAIL_EXTERNAL, 'https://ca.indeed.com/viewjob?jk=aaaa1111bbbb2222');
    expect(ext).toMatchObject({ title: 'AI Engineer', company: 'Hooli', location: 'Toronto, ON', postedText: 'Posted 5 days ago' });
    expect(ext.apply).toMatchObject({ type: 'external', href: 'https://jobs.lever.co/hooli/0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11?lever-source=indeed' });
    expect(parseIndeedDetail(F.INDEED_DETAIL_APPLY, 'https://ca.indeed.com/viewjob?jk=cccc3333dddd4444').apply.type).toBe('easy');
  });

  it('ZipRecruiter results + details', () => {
    const cards = parseZipRecruiterResults(F.ZIP_RESULTS, 'https://www.ziprecruiter.com/jobs-search');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ id: 'zr-111', title: 'ML Engineer', company: 'Stark Industries' });
    expect(cards[1]!.url).toBe('https://www.ziprecruiter.com/c/Wayne/Job/Backend-Engineer/-in-Remote?lvk=ZyXw987');
    expect(parseZipRecruiterDetail(F.ZIP_DETAIL_ONECLICK, 'https://www.ziprecruiter.com/x').apply.type).toBe('easy');
    const ext = parseZipRecruiterDetail(F.ZIP_DETAIL_EXTERNAL, 'https://www.ziprecruiter.com/x');
    expect(ext.apply).toMatchObject({ type: 'external', href: 'https://jobs.ashbyhq.com/wayne/0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11' });
  });
});

// ── Source integration with a fake driver ───────────────────────────────────

const noHttp: HttpClient = {
  async get(url) {
    return { status: 404, url, headers: {}, text: async () => '', json: async <T,>() => ({}) as T };
  },
};

function ctxFor(config: Record<string, unknown>, now = NOON): SourceContext {
  return { http: noHttp, config, signal: new AbortController().signal, now: () => now };
}

const QUERIES = [{ term: 'AI Engineer', country: 'ca', location: 'Toronto, Ontario', remote: false }];

async function collect(it: AsyncIterable<unknown>) {
  const out: any[] = [];
  for await (const r of it) out.push(r);
  return out;
}

describe('board source: discover', () => {
  const pages = {
    'https://www.linkedin.com/jobs/search/': F.LINKEDIN_RESULTS,
    'https://www.linkedin.com/jobs/view/3900000001/': F.LINKEDIN_DETAIL_EXTERNAL,
    'https://www.linkedin.com/jobs/view/3900000002/': F.LINKEDIN_DETAIL_EASY,
  };
  const base = (extra: Record<string, unknown> = {}, driver?: BoardDriver) => ({
    session_ok: true,
    queries: QUERIES,
    __loader: { sleep: async () => undefined, random: () => 0 },
    ...(driver ? { __openDriver: async () => driver } : {}),
    ...extra,
  });

  it('not connected: quiet no-op, no browser opened', async () => {
    let opened = false;
    const refs = await collect(linkedinSource.discover(ctxFor({ queries: QUERIES, __openDriver: async () => ((opened = true), fakeDriver({}).driver) })));
    expect(refs).toEqual([]);
    expect(opened).toBe(false);
    expect((await linkedinSource.healthCheck!(ctxFor({}))).detail).toMatch(/npm run connect -- linkedin/);
  });

  it('outside hours: nothing', async () => {
    const f = fakeDriver(pages);
    const refs = await collect(linkedinSource.discover(ctxFor(base({}, f.driver), new Date('2026-10-07T08:00:00Z'))));
    expect(refs).toEqual([]);
    expect(f.log).toEqual([]);
  });

  it('yields jobs, counts views + session, closes the browser, skips known ids', async () => {
    const f = fakeDriver(pages);
    const guard = new BoardGuard('linkedin', {}, () => NOON);
    const refs = await collect(linkedinSource.discover(ctxFor(base({ __guard: guard, __knownIds: new Set(['3900000002']) }, f.driver))));
    expect(refs.map((r) => r.sourceJobId)).toEqual(['3900000001']);
    expect(guard.state).toMatchObject({ sessions: 1, views: 1 });
    expect(f.closedCount()).toBe(1);
    expect(f.log[0]).toMatch(/^https:\/\/www\.linkedin\.com\/jobs\/search\/\?keywords=AI\+Engineer&location=Toronto%2C\+Ontario&f_TPR=r259200/);
    expect(f.log[0]).toContain('f_AL=true'); // Easy Apply jobs only
    // read-only: only the search URL and the job detail URL were requested
    expect(f.log.slice(1)).toEqual(['https://www.linkedin.com/jobs/view/3900000001/']);
  });

  it('stops at the detail-view cap', async () => {
    const f = fakeDriver(pages);
    const guard = new BoardGuard('linkedin', { limits: { maxDetailViewsPerDay: 1 } }, () => NOON);
    const refs = await collect(linkedinSource.discover(ctxFor(base({ __guard: guard }, f.driver))));
    expect(refs).toHaveLength(1);
    expect(guard.state.views).toBe(1);
  });

  it('pending aggregator ids: after search results, deduped against known/seen ids, capped by the guard', async () => {
    const detail = (id: string) => `https://www.linkedin.com/jobs/view/${id}/`;
    const all = { ...pages, [detail('3900000003')]: F.LINKEDIN_DETAIL_EXTERNAL, [detail('3900000004')]: F.LINKEDIN_DETAIL_EASY };
    const f = fakeDriver(all);
    const guard = new BoardGuard('linkedin', {}, () => NOON);
    const pending = ['3900000003', '3900000001', '3900000009', 'abc', '3900000004'];
    const refs = await collect(linkedinSource.discover(ctxFor(base({ __guard: guard, __knownIds: new Set(['3900000009']), __pendingIds: pending }, f.driver))));
    // search results first (01, 02), then pending (03, 04); 01 already seen, 09 known, 'abc' invalid
    expect(refs.map((r) => r.sourceJobId)).toEqual(['3900000001', '3900000002', '3900000003', '3900000004']);
    expect(f.log.slice(-2)).toEqual([detail('3900000003'), detail('3900000004')]);
    expect(guard.state.views).toBe(4);

    // cap: only 3 views allowed -> search results use 2, one pending id fits
    const g2 = new BoardGuard('linkedin', { limits: { maxDetailViewsPerDay: 3 } }, () => NOON);
    const r2 = await collect(linkedinSource.discover(ctxFor(base({ __guard: g2, __pendingIds: ['3900000003', '3900000004'] }, fakeDriver(all).driver))));
    expect(r2.map((r) => r.sourceJobId)).toEqual(['3900000001', '3900000002', '3900000003']);
    expect(g2.state.views).toBe(3);
    // the normal LinkedIn job comes out of a pending detail view (apply type resolved as for any LinkedIn job)
    expect(r2[2].inline.detail.apply.type).toBe('external');
  });

  it('challenge on a detail page: keeps earlier jobs, stops immediately, leaves the window open', async () => {
    const f = fakeDriver({ ...pages, 'https://www.linkedin.com/jobs/view/3900000002/': F.CH_RECAPTCHA });
    const guard = new BoardGuard('linkedin', {}, () => NOON);
    const refs = await collect(linkedinSource.discover(ctxFor(base({ __guard: guard }, f.driver))));
    expect(refs.map((r) => r.sourceJobId)).toEqual(['3900000001']);
    expect(guard.challenge?.kind).toBe('captcha');
    expect(f.closedCount()).toBe(0);
    expect(f.log).toHaveLength(3);
    // a second scan in the same guard does nothing
    expect(await collect(linkedinSource.discover(ctxFor(base({ __guard: guard }, fakeDriver(pages).driver))))).toEqual([]);
  });

  it('login wall on the first page', async () => {
    const f = fakeDriver({ 'https://www.linkedin.com/jobs/search/': { url: 'https://www.linkedin.com/login?x=1', html: F.CH_LOGIN_FORM } });
    const guard = new BoardGuard('linkedin', {}, () => NOON);
    expect(await collect(linkedinSource.discover(ctxFor(base({ __guard: guard }, f.driver))))).toEqual([]);
    expect(guard.challenge?.kind).toBe('login_required');
    expect(guard.state.lastChallenge?.kind).toBe('login_required');
  });
});

describe('board source: fetch + extract', () => {
  async function run(source: typeof linkedinSource, listing: BoardListing, config: Record<string, unknown> = {}) {
    const ctx = ctxFor(config);
    const raw = await source.fetch({ sourceJobId: listing.id, url: listing.url, inline: listing }, ctx);
    const job = source.extract(raw, { config, now: () => NOON });
    expect(() => CanonicalJob.parse(job)).not.toThrow();
    return job;
  }

  it('LinkedIn external apply to Greenhouse: ATS url + provenance.ats + applyType ats', async () => {
    const detail = parseLinkedInDetail(F.LINKEDIN_DETAIL_EXTERNAL, 'https://www.linkedin.com/jobs/view/3900000001/');
    const job = await run(linkedinSource, { platform: 'linkedin', id: '3900000001', url: 'https://www.linkedin.com/jobs/view/3900000001/', card: { id: '3900000001', url: '' }, detail });
    expect(job).toMatchObject({ sourceKind: 'linkedin', sourceJobId: '3900000001', title: 'Senior AI Engineer', company: 'Acme Robotics', discoveryMethod: 'browser', remotePolicy: 'hybrid', url: 'https://job-boards.greenhouse.io/acme/jobs/4001', applicationUrl: 'https://job-boards.greenhouse.io/acme/jobs/4001' });
    expect((job.provenance.ats as any).value).toMatchObject({ kind: 'greenhouse', slug: 'acme', jobId: '4001' });
    expect((job.provenance.applyType as any).value.applyType).toBe('ats');
    expect(job.postedAt).toBe('2026-10-04T16:00:00.000Z');
    expect(job.descriptionText).toContain('Build LLM systems.');
  });

  it('Easy Apply stays on the board: applicationUrl = job url, board_easy_apply', async () => {
    const detail = parseLinkedInDetail(F.LINKEDIN_DETAIL_EASY, 'https://www.linkedin.com/jobs/view/3900000002/');
    const job = await run(linkedinSource, { platform: 'linkedin', id: '3900000002', url: 'https://www.linkedin.com/jobs/view/3900000002/', card: { id: '3900000002', url: '' }, detail });
    expect(job.url).toBe('https://www.linkedin.com/jobs/view/3900000002/');
    expect(job.applicationUrl).toBe(job.url);
    expect((job.provenance.applyType as any).value.applyType).toBe('board_easy_apply');
    expect(job.remotePolicy).toBe('remote');
    expect(job.country).toBeDefined();
  });

  it('button-only external apply: external_unknown, applicationUrl = job url', async () => {
    const detail = parseLinkedInDetail(F.LINKEDIN_DETAIL_BUTTON_ONLY, 'https://www.linkedin.com/jobs/view/5000000/');
    const job = await run(linkedinSource, { platform: 'linkedin', id: '5000000', url: 'https://www.linkedin.com/jobs/view/5000000/', card: { id: '5000000', url: '' }, detail });
    expect((job.provenance.applyType as any).value.applyType).toBe('external_unknown');
    expect(job.applicationUrl).toBe('https://www.linkedin.com/jobs/view/5000000/');
  });

  it('Indeed external (lever) and ZipRecruiter external (ashby) resolve to their ATS', async () => {
    const idetail = parseIndeedDetail(F.INDEED_DETAIL_EXTERNAL, 'https://ca.indeed.com/viewjob?jk=aaaa1111bbbb2222');
    const ij = await run(indeedSource, { platform: 'indeed', id: 'aaaa1111bbbb2222', url: 'https://ca.indeed.com/viewjob?jk=aaaa1111bbbb2222', card: { id: 'aaaa1111bbbb2222', url: '' }, detail: idetail });
    expect((ij.provenance.ats as any).value.kind).toBe('lever');
    expect(ij.url).toBe('https://jobs.lever.co/hooli/0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11');
    const zdetail = parseZipRecruiterDetail(F.ZIP_DETAIL_EXTERNAL, 'https://www.ziprecruiter.com/c/Wayne/Job/Backend-Engineer/-in-Remote?lvk=ZyXw987');
    const zj = await run(ziprecruiterSource, { platform: 'ziprecruiter', id: 'zr-2', url: 'https://www.ziprecruiter.com/c/Wayne/Job/Backend-Engineer/-in-Remote?lvk=ZyXw987', card: { id: 'zr-2', url: '' }, detail: zdetail });
    expect((zj.provenance.ats as any).value.kind).toBe('ashby');
    const one = parseZipRecruiterDetail(F.ZIP_DETAIL_ONECLICK, 'https://www.ziprecruiter.com/x');
    const oj = await run(ziprecruiterSource, { platform: 'ziprecruiter', id: 'zr-1', url: 'https://www.ziprecruiter.com/c/Stark/Job/ML-Engineer/-in-Toronto,ON?lvk=AbCdEf123', card: { id: 'zr-1', url: '' }, detail: one });
    expect((oj.provenance.applyType as any).value.applyType).toBe('board_easy_apply');
  });
});

// Synthetic copies of the 2026 LinkedIn "search-results" markup (obfuscated classes; structure verified live 2026-10-07).
describe('linkedin 2026 UI', () => {
  const card = (id: string, title: string, company: string, loc: string) =>
    `<div class="x1" componentkey="job-card-component-ref-${id}"><div componentkey="job-card-component-ref-${id}"><p class="a"><span class="b">${title} (Verified job)</span><span aria-hidden="true">${title}</span></p><div><p class="c">${company}</p></div><p class="d">${loc}</p></div></div>`;
  it('reads cards keyed by componentkey', () => {
    const html = `<ul>${card('4473345869', 'Selected, MCP/AI Developer', 'Autodesk', 'Toronto, ON (On-site)')}${card('4465405752', 'Machine Learning Engineer', 'Qualcomm', 'Markham, ON')}</ul>`;
    const cards = parseLinkedInResults(html, 'https://www.linkedin.com/jobs/search-results/');
    expect(cards).toEqual([
      { id: '4473345869', url: 'https://www.linkedin.com/jobs/view/4473345869/', title: 'MCP/AI Developer', company: 'Autodesk', location: 'Toronto, ON (On-site)' },
      { id: '4465405752', url: 'https://www.linkedin.com/jobs/view/4465405752/', title: 'Machine Learning Engineer', company: 'Qualcomm', location: 'Markham, ON' },
    ]);
  });
  it('reads the detail page from title, testid description, the dot-separated line and chips', () => {
    const html = `<html><head><title>Machine Learning Engineer | Qualcomm | LinkedIn</title></head><body>
      <div><p class="x"><span>Markham, ON</span><span> · </span><span>Reposted 3 days ago</span><span> · </span><span>Over 100 people clicked apply</span></p>
      <span class="q">On-site</span><span class="q">Full-time</span>
      <a href="https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fcareers%2Equalcomm%2Ecom%2Fcareers%2Fjob%2F446721063770&amp;urlhash=x" aria-label="Apply on company website">Apply</a></div>
      <div componentkey="JobDetails_AboutTheJob_abc"><h2>About the job</h2><p><span data-testid="expandable-text-box"><strong>Company</strong> Qualcomm Canada ULC</span></p></div>
      <p>Posted 1 week ago1 week ago</p></body></html>`;
    const d = parseLinkedInDetail(html, 'https://www.linkedin.com/jobs/view/4465405752/');
    expect(d).toMatchObject({ title: 'Machine Learning Engineer', company: 'Qualcomm', location: 'Markham, ON', postedText: 'Reposted 3 days ago', workplaceText: 'On-site', employmentText: 'Full-time' });
    expect(d.descriptionHtml).toContain('Qualcomm Canada ULC');
    expect(d.apply).toMatchObject({ type: 'external', href: 'https://careers.qualcomm.com/careers/job/446721063770' });
  });
});
