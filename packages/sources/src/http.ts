import { BlockedError, type HttpClient, type HttpRequestOptions, type HttpResponse } from '@career-ops/core';

export const DEFAULT_USER_AGENT = 'career-ops-agent/0.1 (+personal job search; contact: set via env CAREER_OPS_CONTACT)';

export interface HttpClientOptions {
  userAgent?: string;
  perHostIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Injectable clock/sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
/** Markers that identify an anti-bot interstitial. A bare mention of "captcha" is NOT one (job pages talk about it). */
const CHALLENGE_MARKERS = [
  /cf-challenge/i,
  /cf-browser-verification/i,
  /just a moment\.\.\./i,
  /<title>\s*just a moment/i,
  /attention required! \| cloudflare/i,
  /<form\b[^>]*>(?:(?!<\/form>)[\s\S])*?g-recaptcha/i,
];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export function looksLikeChallenge(body: string): boolean {
  return CHALLENGE_MARKERS.some((re) => re.test(body));
}

interface RobotsRules {
  disallow: string[];
  allow: string[];
  fetchedAt: number;
}

/** Parse robots.txt, returning the rules of the `*` group (simple prefix matching). */
export function parseRobots(text: string): { disallow: string[]; allow: string[] } {
  const disallow: string[] = [];
  const allow: string[] = [];
  let inStar = false;
  let groupHasRules = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'user-agent') {
      if (groupHasRules) {
        inStar = false;
        groupHasRules = false;
      }
      if (value === '*') inStar = true;
    } else if (key === 'disallow') {
      groupHasRules = true;
      if (inStar && value) disallow.push(value);
    } else if (key === 'allow') {
      groupHasRules = true;
      if (inStar && value) allow.push(value);
    }
  }
  return { disallow, allow };
}

export function robotsAllows(rules: { disallow: string[]; allow: string[] }, path: string): boolean {
  let bestDis = -1;
  for (const d of rules.disallow) if (path.startsWith(d) && d.length > bestDis) bestDis = d.length;
  if (bestDis < 0) return true;
  let bestAllow = -1;
  for (const a of rules.allow) if (path.startsWith(a) && a.length > bestAllow) bestAllow = a.length;
  return bestAllow >= bestDis;
}

function retryAfterMs(h: string | null | undefined, now: number): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(h);
  return Number.isNaN(when) ? undefined : Math.max(0, when - now);
}

/** BlockedError carrying an optional Retry-After (ms). */
export class RetryAfterBlockedError extends BlockedError {
  readonly retryAfterMs?: number;
  constructor(url: string, reason: string, status?: number, retryAfterMs?: number) {
    super(url, reason, status);
    this.retryAfterMs = retryAfterMs;
  }
}

export function createHttpClient(opts: HttpClientOptions = {}): HttpClient {
  const userAgent = opts.userAgent ?? process.env.CAREER_OPS_USER_AGENT ?? buildUa();
  const interval = opts.perHostIntervalMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());

  const hostTail = new Map<string, Promise<unknown>>();
  const hostNext = new Map<string, number>();
  const robotsCache = new Map<string, RobotsRules>();

  function buildUa(): string {
    const contact = process.env.CAREER_OPS_CONTACT;
    return contact ? DEFAULT_USER_AGENT.replace('set via env CAREER_OPS_CONTACT', contact) : DEFAULT_USER_AGENT;
  }

  /** Serialize work per host and enforce the min interval between request starts. */
  function schedule<T>(host: string, fn: () => Promise<T>): Promise<T> {
    const prev = hostTail.get(host) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        const wait = (hostNext.get(host) ?? 0) - now();
        if (wait > 0) await sleep(wait);
        hostNext.set(host, now() + interval);
        return fn();
      });
    hostTail.set(host, run);
    return run;
  }

  async function rawFetch(url: string, headers: Record<string, string>, redirect: 'follow' | 'manual' = 'follow', init: { method?: string; body?: string } = {}): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { method: init.method, body: init.body, headers: { 'user-agent': userAgent, accept: '*/*', ...headers }, signal: ctrl.signal, redirect });
    } finally {
      clearTimeout(timer);
    }
  }

  async function robotsFor(u: URL): Promise<RobotsRules | null> {
    const cached = robotsCache.get(u.origin);
    if (cached && now() - cached.fetchedAt < ROBOTS_TTL_MS) return cached;
    const robotsUrl = `${u.origin}/robots.txt`;
    let rules: RobotsRules;
    try {
      const res = await schedule(u.host, () => rawFetch(robotsUrl, {}));
      if (res.status >= 200 && res.status < 300) {
        rules = { ...parseRobots(await res.text()), fetchedAt: now() };
      } else {
        // 404 etc. = no restrictions. 401/403 on robots.txt is treated as "no rules" too (RFC 9309 says
        // 4xx = unavailable = allow), but real access is still subject to our block handling below.
        rules = { disallow: [], allow: [], fetchedAt: now() };
      }
    } catch {
      return null; // unreachable robots: do not cache, allow (the real request will surface errors)
    }
    robotsCache.set(u.origin, rules);
    return rules;
  }

  return {
    /** HEAD/POST/manual-redirect variant of get(): same per-host schedule and block detection, no robots handling. */
    async request(url, o: HttpRequestOptions = {}) {
      const u = new URL(url);
      const method = o.method ?? 'GET';
      const headers = { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) };
      const res = await schedule(u.host, () => rawFetch(url, headers, o.redirect ?? 'follow', { method, body: o.body }));
      const ra = retryAfterMs(res.headers.get('retry-after'), now());
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        throw new RetryAfterBlockedError(u.href, `HTTP ${res.status}`, res.status, ra);
      }
      const body = method === 'HEAD' ? '' : await res.text();
      const ct = res.headers.get('content-type') ?? '';
      if (method !== 'HEAD' && (/html/i.test(ct) || /^\s*<(!doctype|html)/i.test(body)) && looksLikeChallenge(body)) {
        throw new RetryAfterBlockedError(u.href, 'anti-bot challenge page', res.status, ra);
      }
      const headersOut: Record<string, string> = {};
      res.headers.forEach((v, k) => (headersOut[k] = v));
      const out: HttpResponse = {
        status: res.status,
        url: res.url || url,
        headers: headersOut,
        text: async () => body,
        json: async <T = unknown>() => JSON.parse(body) as T,
      };
      return out;
    },
    async get(url, o = {}) {
      let u = new URL(url);
      const origin = u.host;
      let res: Response;
      if (o.respectRobots) {
        // Follow redirects by hand so robots.txt is re-checked for every hop (a redirect may leave the host
        // we were allowed on); caller headers are not forwarded across hosts.
        for (let hop = 0; ; hop++) {
          const rules = await robotsFor(u);
          if (rules && !robotsAllows(rules, u.pathname + u.search)) {
            throw new BlockedError(u.href, 'disallowed by robots.txt');
          }
          const target = u;
          res = await schedule(target.host, () => rawFetch(target.href, target.host === origin ? (o.headers ?? {}) : {}, 'manual'));
          const loc = res.headers.get('location');
          if (!REDIRECT_STATUSES.has(res.status) || !loc) break;
          if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects fetching ${url}`);
          u = new URL(loc, target);
        }
      } else {
        res = await schedule(u.host, () => rawFetch(url, o.headers ?? {}));
      }
      const ra = retryAfterMs(res.headers.get('retry-after'), now());
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        throw new RetryAfterBlockedError(u.href, `HTTP ${res.status}`, res.status, ra);
      }
      const body = await res.text();
      const ct = res.headers.get('content-type') ?? '';
      if (/html/i.test(ct) || /^\s*<(!doctype|html)/i.test(body)) {
        // 503 is Cloudflare's usual challenge status; other statuses only count with an explicit marker.
        if (looksLikeChallenge(body)) {
          throw new RetryAfterBlockedError(u.href, 'anti-bot challenge page', res.status, ra);
        }
      }
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => (headers[k] = v));
      const out: HttpResponse = {
        status: res.status,
        url: o.respectRobots ? u.href : res.url || url,
        headers,
        text: async () => body,
        json: async <T = unknown>() => JSON.parse(body) as T,
      };
      return out;
    },
  };
}
