import { BlockedError, type CanonicalJob, type HttpClient, type HttpResponse, type ProvenanceEntry, type RawJob, type RawJobRef, type SourceContext } from '@career-ops/core';
import { budgetOf } from './common.ts';
import { decodeEntities, htmlToText } from './greenhouse.ts';

/**
 * Apply-URL resolution for aggregator listings (JSearch / Adzuna / Jooble).
 *
 * Goal: apply through the employer's own ATS whenever the aggregator's link leads there. We only follow plain HTTP
 * redirects (no browser, no JS). On 403/429/challenge we stop and keep the last URL: no evasion, ever.
 */

export type AtsKind =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'workday'
  | 'smartrecruiters'
  | 'workable'
  | 'bamboohr'
  | 'icims'
  | 'teamtailor'
  | 'eightfold'
  | 'phenom'
  | 'successfactors';

/**
 * Company career sites that front a Greenhouse board under their own domain (no gh_jid in the listing URL).
 * host -> board slug + the path that carries the Greenhouse job id.
 */
const COMPANY_GREENHOUSE: ReadonlyArray<{ host: RegExp; slug: string; id: RegExp }> = [
  // stripe.com/careers/listing/<title>/<id>  (also stripe.com/jobs/listing/<title>/<id>)
  { host: /^(www\.)?stripe\.com$/, slug: 'stripe', id: /^\/(?:careers|jobs)\/listing\/[^/]+\/(\d+)/ },
];
export type ApplyType = 'ats' | 'board_easy_apply' | 'external_unknown';

export interface AtsRef {
  kind: AtsKind;
  slug?: string;
  jobId?: string;
  /** Canonical posting URL for kinds where we can build it (greenhouse / lever / ashby); else the cleaned URL. */
  postingUrl: string;
}

export interface ApplyCandidate {
  url: string;
  /** Publisher name as reported by the aggregator ("LinkedIn", "Company site"...). */
  publisher?: string;
  isDirect?: boolean;
}

export interface ResolvedApply {
  finalUrl: string;
  ats: AtsRef | null;
  publisher: string;
  applyType: ApplyType;
  /** The aggregator link the resolution started from. */
  resolvedFrom: string;
  hops: number;
  /** Set when a hop answered 403/429/challenge (we stopped there). */
  blocked?: boolean;
  /** Full JD pulled from the ATS's public API (greenhouse / lever / ashby), when available. */
  jd?: { text: string; html?: string };
}

// ── Pure URL detection ──────────────────────────────────────────────────────

/** Job boards whose links we never follow (login walls / anti-bot) and never prefer over a company link. */
const BOARD_HOSTS = [
  'linkedin.com',
  'indeed.com',
  'indeed.ca',
  'ziprecruiter.com',
  'ziprecruiter.ca',
  'glassdoor.com',
  'glassdoor.ca',
  'monster.com',
  'monster.ca',
  'simplyhired.com',
  'simplyhired.ca',
  'careerbuilder.com',
  'dice.com',
  'talent.com',
  'neuvoo.com',
  'jobbank.gc.ca',
  'workopolis.com',
  'lensa.com',
  'learn4good.com',
  'recruit.net',
  'jooble.org',
  'ca.jooble.org',
  'adzuna.com',
  'adzuna.ca',
  'google.com',
];

const NO_FOLLOW_HOSTS = ['linkedin.com', 'indeed.com', 'indeed.ca', 'ziprecruiter.com', 'ziprecruiter.ca', 'glassdoor.com', 'glassdoor.ca', 'monster.com', 'monster.ca', 'simplyhired.com', 'simplyhired.ca', 'google.com'];

function hostMatches(host: string, list: readonly string[]): boolean {
  const h = host.toLowerCase();
  return list.some((d) => h === d || h.endsWith(`.${d}`));
}

function tryUrl(s: string): URL | undefined {
  try {
    const u = new URL(s.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : undefined;
  } catch {
    return undefined;
  }
}

/** True for aggregator/job-board publisher links (LinkedIn, Indeed, ZipRecruiter, Glassdoor, Adzuna, Jooble...). */
export function isBoardUrl(url: string): boolean {
  const u = tryUrl(url);
  return !!u && hostMatches(u.hostname, BOARD_HOSTS);
}

/** Board links we must not follow at all (login walls, anti-bot). Adzuna/Jooble redirectors ARE followed. */
export function isNoFollowUrl(url: string): boolean {
  const u = tryUrl(url);
  return !!u && hostMatches(u.hostname, NO_FOLLOW_HOSTS);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Canonical job-boards host for a greenhouse host (EU stays EU: its boards are not on the US API). */
function ghHost(host: string): string {
  return host.includes('.eu.') ? 'job-boards.eu.greenhouse.io' : 'job-boards.greenhouse.io';
}

function greenhousePosting(host: string, slug: string, id: string): string {
  return `https://${ghHost(host)}/${slug}/jobs/${id}`;
}

/** Detect the ATS (and posting identity) a URL points at. Pure; returns null for non-ATS URLs. */
export function detectAtsFromUrl(input: string): AtsRef | null {
  const u = tryUrl(input);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  const q = (k: string): string | null => u.searchParams.get(k);

  // Greenhouse boards (US and EU job-boards hosts)
  if (host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io' || host === 'job-boards.eu.greenhouse.io' || host === 'boards.eu.greenhouse.io') {
    if (segs[0] === 'embed') {
      // /embed/job_app?for=<slug>&token=<id>  or  /embed/job_board?for=<slug>
      const slug = q('for');
      const id = q('token');
      if (slug && id && /^\d+$/.test(id)) return { kind: 'greenhouse', slug, jobId: id, postingUrl: greenhousePosting(host, slug, id) };
      if (slug) return { kind: 'greenhouse', slug, postingUrl: `https://${ghHost(host)}/${slug}` };
      return null;
    }
    const slug = segs[0];
    if (!slug) return null;
    const jobIdx = segs.indexOf('jobs');
    const id = jobIdx >= 0 ? segs[jobIdx + 1] : undefined;
    if (id && /^\d+$/.test(id)) return { kind: 'greenhouse', slug, jobId: id, postingUrl: greenhousePosting(host, slug, id) };
    const gh = q('gh_jid');
    if (gh && /^\d+$/.test(gh)) return { kind: 'greenhouse', slug, jobId: gh, postingUrl: greenhousePosting(host, slug, gh) };
    return { kind: 'greenhouse', slug, postingUrl: `https://${ghHost(host)}/${slug}` };
  }

  // Lever
  if (host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') {
    const slug = segs[0];
    if (!slug) return null;
    const id = segs[1];
    if (id && UUID.test(id)) return { kind: 'lever', slug, jobId: id.toLowerCase(), postingUrl: `https://${host}/${slug}/${id.toLowerCase()}` };
    return { kind: 'lever', slug, postingUrl: `https://${host}/${slug}` };
  }

  // Ashby
  if (host === 'jobs.ashbyhq.com') {
    const slug = segs[0];
    if (!slug) return null;
    const id = segs[1];
    if (id && UUID.test(id)) return { kind: 'ashby', slug, jobId: id.toLowerCase(), postingUrl: `https://jobs.ashbyhq.com/${slug}/${id.toLowerCase()}` };
    return { kind: 'ashby', slug, postingUrl: `https://jobs.ashbyhq.com/${slug}` };
  }

  // Workday: <tenant>.wd<N>.myworkdayjobs.com/[en-US/]<site>/job/<loc>/<title>_<reqId>
  if (host.endsWith('.myworkdayjobs.com')) {
    const tenant = host.split('.')[0]!;
    const jobIdx = segs.indexOf('job');
    const last = jobIdx >= 0 ? segs[segs.length - 1] : undefined;
    const reqId = last ? /_([A-Za-z0-9-]+)$/.exec(last)?.[1] ?? last : undefined;
    const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    return { kind: 'workday', slug: tenant, jobId: reqId, postingUrl: clean };
  }

  // SmartRecruiters: jobs.smartrecruiters.com/<Company>/<id>-<title>, careers.smartrecruiters.com/<Company>
  if (host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') {
    const slug = segs[0];
    if (!slug) return null;
    const id = segs[1] ? /^(\d+)/.exec(segs[1])?.[1] : undefined;
    return { kind: 'smartrecruiters', slug, jobId: id, postingUrl: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
  }

  // Workable: apply.workable.com/<slug>/j/<SHORTCODE>
  if (host === 'apply.workable.com' || host === 'jobs.workable.com') {
    const slug = host === 'apply.workable.com' ? segs[0] : undefined;
    const jIdx = segs.indexOf('j');
    const id = jIdx >= 0 ? segs[jIdx + 1] : undefined;
    if (host === 'jobs.workable.com') return { kind: 'workable', jobId: segs[segs.length - 1], postingUrl: `${u.origin}${u.pathname}` };
    if (!slug) return null;
    return { kind: 'workable', slug, jobId: id, postingUrl: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
  }

  // BambooHR: <slug>.bamboohr.com/careers/<id>  or  /jobs/view.php?id=<id>
  if (host.endsWith('.bamboohr.com') && host !== 'www.bamboohr.com') {
    const slug = host.split('.')[0]!;
    const id = segs[0] === 'careers' && segs[1] && /^\d+$/.test(segs[1]) ? segs[1] : q('id') && /^\d+$/.test(q('id')!) ? q('id')! : undefined;
    const viaQuery = id !== undefined && segs[0] !== 'careers';
    return { kind: 'bamboohr', slug, jobId: id, postingUrl: `${u.origin}${u.pathname}${viaQuery ? `?id=${id}` : ''}`.replace(/\/+$/, '') };
  }

  // iCIMS: careers-<slug>.icims.com/jobs/<id>/<title>/job
  if (host.endsWith('.icims.com')) {
    const sub = host.split('.')[0]!;
    const slug = sub.replace(/^careers-/, '');
    const jIdx = segs.indexOf('jobs');
    const id = jIdx >= 0 && segs[jIdx + 1] && /^\d+$/.test(segs[jIdx + 1]!) ? segs[jIdx + 1] : undefined;
    return { kind: 'icims', slug, jobId: id, postingUrl: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
  }

  // Teamtailor: <slug>.teamtailor.com/jobs/<id>-<title>
  if (host.endsWith('.teamtailor.com') && host !== 'www.teamtailor.com') {
    const slug = host.split('.')[0]!;
    const jIdx = segs.indexOf('jobs');
    const id = jIdx >= 0 && segs[jIdx + 1] ? /^(\d+)/.exec(segs[jIdx + 1]!)?.[1] : undefined;
    if (!id) return null;
    return { kind: 'teamtailor', slug, jobId: id, postingUrl: `${u.origin}/jobs/${segs[jIdx + 1]}` };
  }

  // Eightfold: <tenant>.eightfold.ai/careers/job/<id>, or a custom domain serving the same app with ?domain=<company>
  {
    const jIdx = segs.indexOf('job');
    const id = segs[0] === 'careers' && jIdx === 1 && segs[2] && /^\d{6,}$/.test(segs[2]) ? segs[2] : (segs[0] === 'careers' && q('pid') && /^\d{6,}$/.test(q('pid')!) ? q('pid')! : undefined);
    if (id && (host.endsWith('.eightfold.ai') || q('domain'))) {
      const domain = q('domain');
      const slug = host.endsWith('.eightfold.ai') ? host.split('.')[0]! : (domain ?? host);
      return { kind: 'eightfold', slug, jobId: id, postingUrl: `${u.origin}/careers/job/${id}${domain ? `?domain=${encodeURIComponent(domain)}` : ''}` };
    }
  }

  // Phenom career sites (jobs.rbc.com, jobs.bell.ca, ...): /<country>/<lang>/job/<REQ...EXTERNAL<LANG><CC>>/<title>
  if (segs[2] === 'job' && segs[3] && /^[A-Z0-9]+EXTERNAL[A-Z]{4}$/.test(segs[3])) {
    const clean = `${u.origin}/${segs.slice(0, 5).map(encodeURIComponent).join('/')}`;
    return { kind: 'phenom', slug: host, jobId: segs[3], postingUrl: clean };
  }

  // SAP SuccessFactors: career<N>.successfactors.<tld>/career?...career_job_req_id=<id>, *.sapsf.* hosts
  if (/(^|\.)successfactors\.(com|eu)$/.test(host) || /(^|\.)sapsf\.(com|eu|cn)$/.test(host)) {
    const id = q('career_job_req_id') ?? q('jobId') ?? undefined;
    return { kind: 'successfactors', slug: q('company') ?? host, jobId: id ?? undefined, postingUrl: u.href };
  }

  // Company career sites that front a Greenhouse board under their own domain.
  for (const c of COMPANY_GREENHOUSE) {
    if (!c.host.test(host)) continue;
    const id = c.id.exec(u.pathname)?.[1] ?? (q('gh_jid') && /^\d+$/.test(q('gh_jid')!) ? q('gh_jid')! : undefined);
    if (id) return { kind: 'greenhouse', slug: c.slug, jobId: id, postingUrl: greenhousePosting('job-boards.greenhouse.io', c.slug, id) };
  }

  // Company career pages that embed Greenhouse / Ashby carry the posting id in the query string.
  const ghJid = q('gh_jid');
  if (ghJid && /^\d+$/.test(ghJid)) return { kind: 'greenhouse', jobId: ghJid, postingUrl: `${u.origin}${u.pathname}?gh_jid=${ghJid}` };
  const ashbyJid = q('ashby_jid');
  if (ashbyJid && UUID.test(ashbyJid)) return { kind: 'ashby', jobId: ashbyJid.toLowerCase(), postingUrl: `${u.origin}${u.pathname}?ashby_jid=${ashbyJid.toLowerCase()}` };

  return null;
}

/**
 * Which hosted career platform serves a company career page, from markers in its HTML (pure).
 * Only platform-wide markers count (asset CDNs, app bundles), never a link to some other job.
 */
export function sniffCareerPlatform(pageUrl: string, html: string): AtsRef | null {
  const u = tryUrl(pageUrl);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  const posting = `${u.origin}${u.pathname}`;
  if (/cdn-prod-static\.phenompeople\.com|assets\.phenompeople\.com|phenom-feeds|"phApp"|phenompeople/i.test(html)) return { kind: 'phenom', slug: host, postingUrl: posting };
  if (/rmkcdn\.successfactors\.com|\.successfactors\.(com|eu)\/career|career\d*\.sapsf\./i.test(html)) {
    const id = /\/(\d{6,})\/?$/.exec(u.pathname)?.[1];
    return { kind: 'successfactors', slug: host, ...(id ? { jobId: id } : {}), postingUrl: posting };
  }
  const ef = /https:\/\/([a-z0-9-]+)\.eightfold\.ai\/careers\/job\/(\d{6,})/i.exec(html);
  if (ef) return { kind: 'eightfold', slug: ef[1]!.toLowerCase(), jobId: ef[2]!, postingUrl: u.href };
  return null;
}

/**
 * Order candidate links: ATS-detectable first, then direct non-board company links, then other non-board links,
 * then board links last. Stable within each class; duplicates removed.
 */
export function rankCandidates(cands: readonly ApplyCandidate[]): ApplyCandidate[] {
  const seen = new Set<string>();
  const uniq: ApplyCandidate[] = [];
  for (const c of cands) {
    if (!c.url || !tryUrl(c.url) || seen.has(c.url)) continue;
    seen.add(c.url);
    uniq.push(c);
  }
  const rank = (c: ApplyCandidate): number => {
    if (detectAtsFromUrl(c.url)) return 0;
    if (!isBoardUrl(c.url)) return c.isDirect ? 1 : 2;
    // Adzuna/Jooble redirectors are followable and may lead anywhere; LinkedIn/Indeed etc. are the last resort.
    return isNoFollowUrl(c.url) ? 4 : 3;
  };
  return uniq.map((c, i) => ({ c, i, r: rank(c) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.c);
}

// ── Redirect following (I/O) ────────────────────────────────────────────────

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface FollowResult {
  finalUrl: string;
  /** Every URL visited, start included. */
  chain: string[];
  blocked: boolean;
}

/**
 * Follow HTTP redirects by hand (cap `hopCap`), HEAD first with a GET fallback, through the shared polite client.
 * Stops early once a hop's URL is a recognised ATS posting. A 403/429/challenge ends the walk and keeps the last URL.
 * Clients without `request()` (simple fakes) fall back to a single get() whose final URL is used.
 */
export async function followRedirects(http: HttpClient, start: string, hopCap = 6): Promise<FollowResult> {
  const chain = [start];
  let url = start;
  try {
    for (let hop = 0; hop <= hopCap; hop++) {
      if (detectAtsFromUrl(url)) break;
      if (isNoFollowUrl(url)) break;
      let res: HttpResponse;
      if (!http.request) {
        res = await http.get(url, { respectRobots: false });
        if (res.url && res.url !== url) {
          chain.push(res.url);
          url = res.url;
        }
        break;
      }
      res = await http.request(url, { method: 'HEAD', redirect: 'manual' });
      if (res.status === 405 || res.status === 501 || res.status === 400 || res.status === 404) {
        res = await http.request(url, { method: 'GET', redirect: 'manual' });
      }
      const loc = res.headers['location'];
      if (!REDIRECTS.has(res.status) || !loc) break;
      if (hop >= hopCap) break;
      let next: string;
      try {
        next = new URL(loc, url).href;
      } catch {
        break;
      }
      if (chain.includes(next)) break; // redirect loop
      chain.push(next);
      url = next;
    }
  } catch (err) {
    if (err instanceof BlockedError) return { finalUrl: url, chain, blocked: true };
    throw err;
  }
  return { finalUrl: url, chain, blocked: false };
}

/** GET a career page and sniff its platform. Never throws; a block or error is simply "unknown". */
export async function sniffPage(http: HttpClient, url: string): Promise<AtsRef | null> {
  try {
    const res = await http.get(url, { respectRobots: false });
    if (res.status < 200 || res.status >= 300) return null;
    return sniffCareerPlatform(res.url || url, (await res.text()).slice(0, 2_000_000));
  } catch {
    return null;
  }
}

function publisherOf(c: ApplyCandidate): string {
  if (c.publisher) return c.publisher;
  const u = tryUrl(c.url);
  return u ? u.hostname.replace(/^www\./, '') : 'unknown';
}

export interface ResolveOptions {
  hopCap?: number;
  /** At most this many candidates are walked (best-ranked first). */
  maxCandidates?: number;
}

/**
 * Resolve a listing's apply links to the best final destination. Returns the first candidate that lands on a known
 * ATS; otherwise the best non-board destination; otherwise the board link itself (-> board_easy_apply).
 * Never throws for network trouble: a failed walk simply keeps the URL it reached.
 */
export async function resolveApplyUrl(http: HttpClient, candidates: readonly ApplyCandidate[], opts: ResolveOptions = {}): Promise<ResolvedApply | null> {
  const ranked = rankCandidates(candidates).slice(0, opts.maxCandidates ?? 3);
  if (ranked.length === 0) return null;
  let best: ResolvedApply | undefined;
  for (const cand of ranked) {
    let walk: FollowResult;
    try {
      walk = await followRedirects(http, cand.url, opts.hopCap ?? 6);
    } catch {
      walk = { finalUrl: cand.url, chain: [cand.url], blocked: false };
    }
    // The ATS may appear mid-chain (e.g. a company page with gh_jid that then bounces to a login wall).
    let ats: AtsRef | null = null;
    for (let i = walk.chain.length - 1; i >= 0 && !ats; i--) ats = detectAtsFromUrl(walk.chain[i]!);
    // A company career page: one plain GET tells which hosted platform (Phenom, SuccessFactors, Eightfold) serves it.
    if (!ats && !walk.blocked && !isBoardUrl(walk.finalUrl)) ats = await sniffPage(http, walk.finalUrl);
    const finalUrl = ats ? ats.postingUrl : walk.finalUrl;
    const board = isBoardUrl(finalUrl);
    const applyType: ApplyType = ats ? 'ats' : board ? 'board_easy_apply' : 'external_unknown';
    const resolved: ResolvedApply = {
      finalUrl,
      ats,
      publisher: publisherOf(cand),
      applyType,
      resolvedFrom: cand.url,
      hops: walk.chain.length - 1,
      ...(walk.blocked ? { blocked: true } : {}),
    };
    if (ats) return resolved;
    if (!best || (best.applyType === 'board_easy_apply' && applyType === 'external_unknown')) best = resolved;
  }
  return best ?? null;
}

// ── Full JD from the employer's ATS (greenhouse / lever / ashby) ────────────

/** Fetch the complete JD from the ATS's public API when slug + job id are known. Returns undefined on any trouble. */
export async function fetchAtsDescription(http: HttpClient, ats: AtsRef): Promise<{ text: string; html?: string } | undefined> {
  if (!ats.slug || !ats.jobId) return undefined;
  const slug = encodeURIComponent(ats.slug);
  const id = encodeURIComponent(ats.jobId);
  try {
    if (ats.kind === 'greenhouse') {
      const res = await http.get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}`, { respectRobots: false });
      if (res.status < 200 || res.status >= 300) return undefined;
      const j = await res.json<{ content?: string }>();
      if (!j?.content) return undefined;
      const html = decodeEntities(j.content);
      return { text: htmlToText(html), html };
    }
    if (ats.kind === 'lever') {
      const res = await http.get(`https://api.lever.co/v0/postings/${slug}/${id}`, { respectRobots: false });
      if (res.status < 200 || res.status >= 300) return undefined;
      const p = await res.json<{ description?: string; descriptionPlain?: string; lists?: { text?: string; content?: string }[]; additional?: string; additionalPlain?: string }>();
      const html = [p.description, ...(p.lists ?? []).map((l) => `<h3>${l.text ?? ''}</h3><ul>${l.content ?? ''}</ul>`), p.additional].filter(Boolean).join('\n');
      const text = html ? htmlToText(html) : [p.descriptionPlain, p.additionalPlain].filter(Boolean).join('\n\n');
      return text ? { text, html: html || undefined } : undefined;
    }
    if (ats.kind === 'ashby') {
      // Ashby exposes no single-posting endpoint; the board listing is one request and carries full descriptions.
      const res = await http.get(`https://api.ashbyhq.com/posting-api/job-board/${slug}`, { respectRobots: false });
      if (res.status < 200 || res.status >= 300) return undefined;
      const body = await res.json<{ jobs?: { id: string; descriptionHtml?: string; descriptionPlain?: string }[] }>();
      const j = body?.jobs?.find((x) => String(x.id).toLowerCase() === ats.jobId);
      if (!j) return undefined;
      const text = j.descriptionPlain?.trim() || (j.descriptionHtml ? htmlToText(j.descriptionHtml) : '');
      return text ? { text, html: j.descriptionHtml } : undefined;
    }
  } catch (err) {
    if (err instanceof BlockedError) return undefined; // keep the aggregator snippet; the block is not our source's fault
    return undefined;
  }
  return undefined;
}

/** Resolve a listing's links and, for greenhouse/lever/ashby, attach the full JD. */
export async function resolveListing(http: HttpClient, candidates: readonly ApplyCandidate[], opts: ResolveOptions = {}): Promise<ResolvedApply | null> {
  const r = await resolveApplyUrl(http, candidates, opts);
  if (r?.ats && (r.ats.kind === 'greenhouse' || r.ats.kind === 'lever' || r.ats.kind === 'ashby')) {
    const jd = await fetchAtsDescription(http, r.ats);
    if (jd) r.jd = jd;
  }
  return r;
}

// ── Pure: apply a stored resolution to a canonical job ──────────────────────

/**
 * Mutates `job` (a freshly built aggregator CanonicalJob) from a stored resolution. Pure.
 * ATS detected -> url/applicationUrl become the ATS posting URL (so URL dedup can match the ATS record) and
 * provenance.ats / provenance.applyType are recorded. With a full JD, it replaces the aggregator snippet.
 */
export function applyResolution(job: CanonicalJob, resolved: ResolvedApply | null | undefined, source: string, at: string): CanonicalJob {
  const prov = (path: string, value: unknown): ProvenanceEntry => ({ source: 'derived', method: 'derived', path, at, value });
  if (!resolved) {
    job.provenance.applyType = prov('apply link not resolved', { applyType: isBoardUrl(job.applicationUrl ?? job.url) ? 'board_easy_apply' : 'external_unknown' });
    return job;
  }
  if (resolved.ats) {
    job.url = resolved.ats.postingUrl;
    job.applicationUrl = resolved.ats.postingUrl;
    job.provenance.ats = prov(`resolved ${resolved.resolvedFrom}`, {
      kind: resolved.ats.kind,
      slug: resolved.ats.slug ?? null,
      jobId: resolved.ats.jobId ?? null,
      resolvedFrom: resolved.resolvedFrom,
    });
    job.provenance.applicationUrl = prov('resolve-apply', { source });
  } else if (!resolved.blocked || !isBoardUrl(resolved.finalUrl)) {
    job.applicationUrl = resolved.finalUrl;
    job.provenance.applicationUrl = prov('resolve-apply', { source });
  }
  job.provenance.applyType = prov('resolve-apply', { applyType: resolved.applyType, publisher: resolved.publisher, hops: resolved.hops, blocked: resolved.blocked ?? false });
  if (resolved.jd) {
    job.descriptionText = resolved.jd.text;
    job.descriptionHtml = resolved.jd.html;
    job.provenance.descriptionText = { source: `${resolved.ats?.kind ?? 'ats'}:${resolved.ats?.slug ?? ''}`, method: 'api_field', path: 'public posting API', at };
  }
  return job;
}

/** Read the {kind, slug, jobId} recorded by applyResolution() from a provenance map (used by normalize/discovery). */
export function atsFromProvenance(provenance: Record<string, unknown> | null | undefined): { kind: string; slug: string | null; jobId: string | null } | null {
  const v = (provenance?.ats as { value?: { kind?: unknown; slug?: unknown; jobId?: unknown } } | undefined)?.value;
  if (!v || typeof v.kind !== 'string') return null;
  return { kind: v.kind, slug: typeof v.slug === 'string' ? v.slug : null, jobId: typeof v.jobId === 'string' ? v.jobId : null };
}

// ── Shared adapter plumbing ─────────────────────────────────────────────────

/** What fetch() stores in job_snapshots for an aggregator listing: the raw listing plus the (I/O) resolution. */
export interface AggregatorPayload<T> {
  listing: T;
  resolved: ResolvedApply | null;
}

export const DEFAULT_RESOLVES_PER_SCAN = 40;

/** fetch() for aggregator adapters: resolve apply links (budgeted per scan) and bundle with the listing. */
export async function fetchAggregatorPayload(
  ref: RawJobRef,
  ctx: SourceContext,
  candidates: readonly ApplyCandidate[],
): Promise<RawJob> {
  if (ref.inline === undefined) throw new Error('aggregator refs always carry inline payloads');
  const budget = budgetOf(ctx.config);
  let resolved: ResolvedApply | null = null;
  const canResolve = !budget || budget.resolveRemaining === undefined || budget.resolveRemaining > 0;
  if (canResolve && candidates.length > 0) {
    if (budget && budget.resolveRemaining !== undefined) budget.resolveRemaining--;
    resolved = await resolveListing(ctx.http, candidates);
  }
  const payload: AggregatorPayload<unknown> = { listing: ref.inline, resolved };
  return { ref, payload, fetchedAt: new Date().toISOString() };
}

// ── Company sites that hide a Greenhouse form (…?gh_jid=123, grnh.se short links) ────────────────────────

/** Candidate board slugs for a company name: "Mozilla / Thunderbird" -> mozilla, mozillathunderbird, … */
export function slugCandidates(company: string): string[] {
  const words = company.toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter(Boolean)
    .filter((w) => !['inc', 'llc', 'ltd', 'corp', 'corporation', 'co', 'the', 'technologies', 'technology', 'labs'].includes(w));
  const out = new Set<string>();
  if (words[0]) out.add(words[0]);
  if (words.length > 1) {
    out.add(words.join(''));
    out.add(words.slice(0, 2).join(''));
    out.add(words.join('-'));
  }
  return [...out];
}

/**
 * Turn a company career link that embeds a Greenhouse form into the Greenhouse posting URL. Follows plain redirects
 * (grnh.se), reads the gh_jid, and finds the board slug from the page's Greenhouse embed script or the company name.
 * A slug counts only when Greenhouse's public API confirms that board has that job. Returns null otherwise.
 */
export async function resolveGreenhouseCompanyLink(url: string, company: string, fetchFn: typeof fetch = fetch): Promise<AtsRef | null> {
  let u = tryUrl(url);
  if (!u) return null;
  let html = '';
  const get = (href: string, redirect: 'follow' | 'manual') => fetchFn(href, { redirect, headers: { accept: 'text/html' }, signal: AbortSignal.timeout(15000) });
  if (u.hostname === 'grnh.se' || !u.searchParams.get('gh_jid')) {
    try {
      const res = await get(u.href, 'follow');
      if (res.ok) html = (await res.text()).slice(0, 2_000_000);
      const landed = tryUrl(res.url);
      if (landed) u = landed;
    } catch {
      return null;
    }
  }
  const direct = detectAtsFromUrl(u.href);
  if (direct?.kind === 'greenhouse' && direct.jobId && direct.slug && /greenhouse\.io$/.test(u.hostname)) return direct;
  const id = u.searchParams.get('gh_jid');
  if (!id || !/^\d+$/.test(id)) return null;
  if (!html) {
    try {
      const res = await get(u.href, 'follow');
      if (res.ok) html = (await res.text()).slice(0, 2_000_000);
    } catch {
      // page not readable: fall back to the company name
    }
  }
  const fromPage = [...html.matchAll(/greenhouse\.io\/(?:embed\/job_(?:board|app)(?:\/js)?\?for=|v1\/boards\/)([A-Za-z0-9_-]+)/g)].map((m) => m[1]!.toLowerCase());
  for (const slug of [...new Set([...fromPage, ...slugCandidates(company)])].slice(0, 8)) {
    try {
      const res = await fetchFn(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs/${id}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
      if (res.ok) return { kind: 'greenhouse', slug, jobId: id, postingUrl: `https://job-boards.greenhouse.io/${slug}/jobs/${id}` };
    } catch {
      // try the next slug
    }
  }
  return null;
}

/** Accepts the wrapped payload (normal) or a bare listing (tolerated for hand-built fixtures). */
export function unwrapPayload<T>(p: unknown): AggregatorPayload<T> {
  if (p && typeof p === 'object' && 'listing' in p) return p as AggregatorPayload<T>;
  return { listing: p as T, resolved: null };
}
