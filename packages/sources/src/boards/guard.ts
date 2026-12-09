/**
 * Safety envelope for the logged-in board sources (LinkedIn / Indeed / ZipRecruiter). Pure except for the clock.
 *
 * Rules enforced here (the user's own spec, and account protection):
 *  - volume caps per day (sessions + job-detail views), counters persisted in job_sources.config.guard
 *  - only between 08:00 and 22:00 America/Toronto
 *  - minimum gap between page loads
 *  - challenge detection (login wall, checkpoint, CAPTCHA, 429/999): stop immediately, pause the platform 48 h
 * Nothing here evades anything: no retries around a challenge, no fingerprint tricks.
 */
import { HTMLElement, parse } from 'node-html-parser';

export const BOARD_PLATFORMS = ['linkedin', 'indeed', 'ziprecruiter'] as const;
export type BoardPlatform = (typeof BOARD_PLATFORMS)[number];

export const PLATFORM_LABEL: Record<BoardPlatform, string> = { linkedin: 'LinkedIn', indeed: 'Indeed', ziprecruiter: 'ZipRecruiter' };

export interface BoardLimits {
  maxSessionsPerDay: number;
  maxDetailViewsPerDay: number;
  /** Local hour [start, end) in `timezone` during which the platform may be touched. */
  hoursStart: number;
  hoursEnd: number;
  timezone: string;
  /** Minimum wait between two page loads (rate limiting). */
  minGapMs: number;
  /** Extra random wait 0..spreadMs added to the gap. */
  spreadMs: number;
  /** Platform pause after a challenge. */
  pauseHours: number;
  /** Search result pages loaded per session. */
  searchesPerSession: number;
}

export const DEFAULT_LIMITS: Record<BoardPlatform, BoardLimits> = {
  linkedin: { maxSessionsPerDay: 2, maxDetailViewsPerDay: 60, hoursStart: 8, hoursEnd: 22, timezone: 'America/Toronto', minGapMs: 8000, spreadMs: 3000, pauseHours: 48, searchesPerSession: 3 },
  indeed: { maxSessionsPerDay: 4, maxDetailViewsPerDay: 100, hoursStart: 8, hoursEnd: 22, timezone: 'America/Toronto', minGapMs: 8000, spreadMs: 3000, pauseHours: 48, searchesPerSession: 4 },
  ziprecruiter: { maxSessionsPerDay: 4, maxDetailViewsPerDay: 100, hoursStart: 8, hoursEnd: 22, timezone: 'America/Toronto', minGapMs: 8000, spreadMs: 3000, pauseHours: 48, searchesPerSession: 4 },
};

export type ChallengeKind = 'login_required' | 'checkpoint' | 'captcha' | 'rate_limited' | 'blocked';

export interface Challenge {
  kind: ChallengeKind;
  detail: string;
  url: string;
  status?: number | null;
}

export interface GuardState {
  /** Local calendar day the counters belong to. */
  day: string;
  sessions: number;
  views: number;
  loads: number;
  lastChallenge?: { at: string; kind: ChallengeKind; detail: string; url: string };
}

export function isBoardPlatform(k: string): k is BoardPlatform {
  return (BOARD_PLATFORMS as readonly string[]).includes(k);
}

export function readLimits(platform: BoardPlatform, config: Record<string, unknown>): BoardLimits {
  const d = DEFAULT_LIMITS[platform];
  const o = (config.limits && typeof config.limits === 'object' ? config.limits : {}) as Record<string, unknown>;
  const n = (k: keyof BoardLimits, min = 0): number => {
    const v = o[k];
    return typeof v === 'number' && Number.isFinite(v) && v >= min ? v : (d[k] as number);
  };
  return {
    maxSessionsPerDay: n('maxSessionsPerDay'),
    maxDetailViewsPerDay: n('maxDetailViewsPerDay'),
    hoursStart: n('hoursStart'),
    hoursEnd: n('hoursEnd'),
    timezone: typeof o.timezone === 'string' && o.timezone ? o.timezone : d.timezone,
    // The 8 s floor is part of the spec: a config edit may raise it, never lower it.
    minGapMs: Math.max(d.minGapMs, n('minGapMs')),
    spreadMs: n('spreadMs'),
    pauseHours: n('pauseHours'),
    searchesPerSession: Math.max(1, n('searchesPerSession')),
  };
}

/** Local calendar day (YYYY-MM-DD) and hour in `timezone`. */
export function localClock(now: Date, timezone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}

export function readGuardState(config: Record<string, unknown>, day: string): GuardState {
  const g = (config.guard && typeof config.guard === 'object' ? config.guard : {}) as Partial<GuardState>;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const same = g.day === day;
  return { day, sessions: same ? n(g.sessions) : 0, views: same ? n(g.views) : 0, loads: same ? n(g.loads) : 0, ...(g.lastChallenge ? { lastChallenge: g.lastChallenge } : {}) };
}

export class BoardGuard {
  readonly limits: BoardLimits;
  state: GuardState;
  /** Set when a challenge was detected this scan; the discovery stage pauses the source and raises the human task. */
  challenge?: Challenge;
  readonly platform: BoardPlatform;
  private readonly now: () => Date;

  constructor(platform: BoardPlatform, config: Record<string, unknown>, now: () => Date) {
    this.platform = platform;
    this.now = now;
    this.limits = readLimits(platform, config);
    this.state = readGuardState(config, localClock(now(), this.limits.timezone).day);
  }

  /** Roll counters over when the local day changed. */
  private roll(): void {
    const day = localClock(this.now(), this.limits.timezone).day;
    if (day !== this.state.day) this.state = { ...this.state, day, sessions: 0, views: 0, loads: 0 };
  }

  inHours(): boolean {
    const { hour } = localClock(this.now(), this.limits.timezone);
    return hour >= this.limits.hoursStart && hour < this.limits.hoursEnd;
  }

  canStartSession(): boolean {
    return this.blockReason() === undefined;
  }

  /** Why a session cannot start (for logs / UI), or undefined when it can. */
  blockReason(): string | undefined {
    this.roll();
    if (this.challenge) return 'challenge detected';
    if (!this.inHours()) return `outside ${this.limits.hoursStart}:00-${this.limits.hoursEnd}:00 ${this.limits.timezone}`;
    if (this.state.sessions >= this.limits.maxSessionsPerDay) return `session cap reached (${this.state.sessions}/${this.limits.maxSessionsPerDay} today)`;
    if (this.state.views >= this.limits.maxDetailViewsPerDay) return `detail-view cap reached (${this.state.views}/${this.limits.maxDetailViewsPerDay} today)`;
    return undefined;
  }

  recordSession(): void {
    this.roll();
    this.state.sessions++;
  }

  canView(): boolean {
    this.roll();
    return !this.challenge && this.inHours() && this.state.views < this.limits.maxDetailViewsPerDay;
  }

  recordView(): void {
    this.roll();
    this.state.views++;
  }

  recordLoad(): void {
    this.roll();
    this.state.loads++;
  }

  viewsLeft(): number {
    this.roll();
    return Math.max(0, this.limits.maxDetailViewsPerDay - this.state.views);
  }

  recordChallenge(c: Challenge): void {
    this.challenge = c;
    this.state.lastChallenge = { at: this.now().toISOString(), kind: c.kind, detail: c.detail, url: c.url };
  }

  pauseUntil(): Date {
    return new Date(this.now().getTime() + this.limits.pauseHours * 3_600_000);
  }

  toState(): GuardState {
    return { ...this.state };
  }
}

// ── Challenge detection ─────────────────────────────────────────────────────

const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|authwall|authn|uas\/login|account\/login|auth)(\/|$)/i;
const CHECKPOINT_PATH = /(^|\/)(checkpoint|uas\/captcha|challenge|security-check|verify)(\/|$)/i;
const CAPTCHA_SIGNATURES = [
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="arkoselabs"]',
  'iframe[src*="funcaptcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="captcha"]',
  '.g-recaptcha',
  '.h-captcha',
  '#cf-challenge-running',
  '#challenge-form',
  '.cf-browser-verification',
  '#px-captcha',
];
const CHALLENGE_PHRASES = [
  /unusual activity/i,
  /security verification/i,
  /security check/i,
  /verify (that )?you.?re (a )?human/i,
  /verify you are (a )?human/i,
  /are you a robot/i,
  /checking your browser/i,
  /^just a moment/i,
  /access denied/i,
  /press (&|and) hold/i,
  /confirm you.?re not a robot/i,
  /temporarily (restricted|blocked)/i,
];

/**
 * The invisible reCAPTCHA badge that ordinary application forms embed (Greenhouse, Lever, ...). It renders as an
 * iframe (`.../recaptcha/enterprise/anchor?...&size=invisible`) inside `.grecaptcha-logo` / `.grecaptcha-badge`.
 * It is not a challenge: the visible anchor or the `bframe` challenge frame is, and this does not match either.
 */
function isInvisibleRecaptchaBadge(el: HTMLElement): boolean {
  if (el.tagName.toLowerCase() !== 'iframe') return false;
  const src = el.getAttribute('src') ?? '';
  if (!/recaptcha/i.test(src)) return false;
  if (/[?&]size=invisible(?:&|#|$)/i.test(src)) return true;
  return el.closest('.grecaptcha-badge, .grecaptcha-logo') !== null;
}

export function detectChallenge(input: { url: string; status?: number | null; html: string }): Challenge | null {
  const { url, status, html } = input;
  const mk = (kind: ChallengeKind, detail: string): Challenge => ({ kind, detail, url, status });
  if (status === 429) return mk('rate_limited', 'HTTP 429 Too Many Requests');
  if (status === 999) return mk('blocked', 'HTTP 999 (LinkedIn request denied)');
  if (status === 401 || status === 403) return mk('blocked', `HTTP ${status}`);

  let path = '';
  try {
    path = new URL(url).pathname.replace(/^\/+/, '');
  } catch {
    /* non-URL (about:blank etc.) */
  }
  if (CHECKPOINT_PATH.test(path)) return mk('checkpoint', `security checkpoint page (${path})`);
  if (LOGIN_PATH.test(path)) return mk('login_required', `redirected to a login page (${path})`);

  const root = parse(html);
  const bodyText = (root.querySelector('body')?.text ?? '').replace(/\s+/g, ' ').trim();
  // Invisible reCAPTCHA badges on a real page (a job description around an application form) are not a challenge.
  // The exemption needs content on the page, so a sparse interstitial with the same markup is still caught.
  const hasContent = bodyText.length >= 1000;
  for (const sel of CAPTCHA_SIGNATURES) {
    const blocking = root.querySelectorAll(sel).find((el) => !(hasContent && isInvisibleRecaptchaBadge(el)));
    if (blocking) return mk('captcha', `CAPTCHA / bot challenge element (${sel})`);
  }
  if (root.querySelector('input[type="password"]')) return mk('login_required', 'login form shown (password field present)');
  if (root.querySelector('[class*="authwall"], [id*="authwall"]')) return mk('login_required', 'authwall shown');

  const heads = [root.querySelector('title')?.text ?? '', ...root.querySelectorAll('h1, h2, h3').map((h) => h.text)].map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
  // Interstitials are sparse; a long page with a phrase in its prose (a job description) is not one.
  const candidates = bodyText.length < 1500 ? [...heads, bodyText] : heads;
  for (const text of candidates) {
    for (const re of CHALLENGE_PHRASES) if (re.test(text)) return mk('checkpoint', `challenge text: "${text.slice(0, 80)}"`);
  }
  return null;
}

export class ChallengeStop extends Error {
  readonly challenge: Challenge;
  constructor(challenge: Challenge) {
    super(`challenge: ${challenge.detail}`);
    this.name = 'ChallengeStop';
    this.challenge = challenge;
  }
}

export interface LoadedPage {
  url: string;
  status: number | null;
  html: string;
}

export interface BoardDriver {
  goto(url: string): Promise<LoadedPage>;
  /** Close the browser. Not called after a challenge (the page is left as is for the human). */
  close(): Promise<void>;
}

export interface GuardedLoaderOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  clock?: () => number;
}

/** Page loader: enforces the min gap + hours, detects challenges on EVERY load, throws ChallengeStop (never retries). */
export function createGuardedLoader(driver: BoardDriver, guard: BoardGuard, opts: GuardedLoaderOptions = {}) {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const clock = opts.clock ?? Date.now;
  let last = 0;
  return async function load(url: string): Promise<LoadedPage> {
    if (guard.challenge) throw new ChallengeStop(guard.challenge);
    if (last > 0) {
      const wait = last + guard.limits.minGapMs + Math.floor(random() * guard.limits.spreadMs) - clock();
      if (wait > 0) await sleep(wait);
    }
    if (!guard.inHours()) throw new Error('outside allowed hours');
    last = clock();
    guard.recordLoad();
    const page = await driver.goto(url);
    const c = detectChallenge(page);
    if (c) {
      guard.recordChallenge(c);
      throw new ChallengeStop(c);
    }
    return page;
  };
}
