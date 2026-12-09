import { BlockedError, type CanonicalJob, type HttpClient, type ProvenanceEntry } from '@career-ops/core';
import { RetryAfterBlockedError } from './http.ts';

/** GET a JSON document, failing loudly (never silently empty) on non-2xx or an unexpected shape. */
export async function getJson<T>(
  http: HttpClient,
  url: string,
  label: string,
  opts: { respectRobots?: boolean; validate?: (body: unknown) => boolean; headers?: Record<string, string> } = {},
): Promise<T> {
  const res = await http.get(url, { respectRobots: opts.respectRobots ?? false, headers: opts.headers });
  if (res.status < 200 || res.status >= 300) throw new Error(`${label}: HTTP ${res.status}`);
  const body = await res.json<unknown>();
  if (opts.validate && !opts.validate(body)) throw new Error(`${label}: unexpected response shape`);
  return body as T;
}

export function toIso(v: string | number | undefined | null): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) return undefined;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of items) {
    const t = s.trim();
    const k = t.toLowerCase();
    if (!t || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** Provenance helper bound to one source id and timestamp. */
export function provenanceFactory(source: string, at: string) {
  return {
    api: (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at }),
    parsed: (path: string): ProvenanceEntry => ({ source, method: 'html_parse', path, at }),
    regex: (path: string): ProvenanceEntry => ({ source, method: 'regex', path, at }),
    derived: (path: string): ProvenanceEntry => ({ source: 'derived', method: 'derived', path, at }),
  };
}

export type EmploymentType = CanonicalJob['employmentType'];

/** Free-text employment descriptor ("Full Time", "Permanent", "Contract", "Intern") -> canonical type. */
export function employmentFromText(s: string | undefined | null): EmploymentType {
  const t = (s ?? '').toLowerCase();
  if (!t) return 'unknown';
  if (/intern/.test(t)) return 'internship';
  if (/contract|freelance|consult/.test(t)) return 'contract';
  if (/part[ _-]?time/.test(t)) return 'part_time';
  if (/temp|short[ _-]?term|seasonal/.test(t)) return 'temporary';
  if (/full[ _-]?time|permanent|regular/.test(t)) return 'full_time';
  return 'unknown';
}

export function workplaceFromText(s: string | undefined | null): CanonicalJob['remotePolicy'] | undefined {
  const t = (s ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (t === 'remote') return 'remote';
  if (t === 'hybrid') return 'hybrid';
  if (t === 'onsite' || t === 'inoffice') return 'onsite';
  return undefined;
}

// ── Keyed aggregator APIs: env keys, request quota, secret redaction ────────

export type QuotaKind = 'jsearch' | 'adzuna' | 'jooble';

/** Env vars each keyed aggregator needs. A missing one makes the source a quiet no-op (never an error/BLOCKED). */
export const AGGREGATOR_ENV: Record<QuotaKind, readonly string[]> = {
  jsearch: ['JSEARCH_API_KEY'],
  adzuna: ['ADZUNA_APP_ID', 'ADZUNA_APP_KEY'],
  jooble: ['JOOBLE_API_KEY'],
};

export type EnvLike = Record<string, string | undefined>;

/** Env source for adapters: `config.__env` (tests) wins over process.env. */
export function envOf(config: Record<string, unknown>): EnvLike {
  const o = config.__env;
  return o && typeof o === 'object' ? (o as EnvLike) : process.env;
}

export function missingEnv(kind: QuotaKind, env: EnvLike = process.env): string[] {
  return AGGREGATOR_ENV[kind].filter((k) => !env[k]?.trim());
}

export function missingKeyDetail(kind: QuotaKind, env: EnvLike = process.env): string | undefined {
  const m = missingEnv(kind, env);
  return m.length ? `missing API key (set ${m.join(', ')} in .env)` : undefined;
}

export interface QuotaLimits {
  /** Requests per calendar month (UTC); spend at most monthlyQuota/30 per day. */
  monthlyQuota?: number;
  /** Requests per day (UTC). */
  dailyQuota?: number;
}

export const DEFAULT_QUOTAS: Record<QuotaKind, QuotaLimits> = {
  jsearch: { monthlyQuota: 190 },
  adzuna: { dailyQuota: 200 },
  jooble: { dailyQuota: 100 },
};

/**
 * Request counter, persisted in job_sources.config.quota by the discovery stage (the one place that already owns
 * the source row). Keys roll over lazily: a stale `day`/`month` reads as zero used.
 */
export interface QuotaCounter {
  day: string;
  usedToday: number;
  month: string;
  usedMonth: number;
}

export interface QuotaStatus {
  limits: QuotaLimits;
  usedToday: number;
  usedMonth: number;
  /** Requests this source may still spend today (>= 0). */
  allowanceToday: number;
  exhausted: boolean;
}

const dayKey = (d: Date): string => d.toISOString().slice(0, 10);
const monthKey = (d: Date): string => d.toISOString().slice(0, 7);

export function quotaLimits(kind: QuotaKind, config: Record<string, unknown>): QuotaLimits {
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
  const monthly = num(config.monthlyQuota);
  const daily = num(config.dailyQuota);
  if (monthly !== undefined || daily !== undefined) return { monthlyQuota: monthly, dailyQuota: daily };
  return DEFAULT_QUOTAS[kind];
}

export function readCounter(config: Record<string, unknown>, now: Date): { usedToday: number; usedMonth: number } {
  const q = config.quota as Partial<QuotaCounter> | undefined;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    usedToday: q && q.day === dayKey(now) ? n(q.usedToday) : 0,
    usedMonth: q && q.month === monthKey(now) ? n(q.usedMonth) : 0,
  };
}

export function quotaStatus(kind: QuotaKind, config: Record<string, unknown>, now: Date): QuotaStatus {
  const limits = quotaLimits(kind, config);
  const { usedToday, usedMonth } = readCounter(config, now);
  let allowance = Number.POSITIVE_INFINITY;
  if (limits.monthlyQuota !== undefined) {
    allowance = Math.min(allowance, Math.floor(limits.monthlyQuota / 30) - usedToday, limits.monthlyQuota - usedMonth);
  }
  if (limits.dailyQuota !== undefined) allowance = Math.min(allowance, limits.dailyQuota - usedToday);
  if (!Number.isFinite(allowance)) allowance = 0;
  allowance = Math.max(0, allowance);
  return { limits, usedToday, usedMonth, allowanceToday: allowance, exhausted: allowance === 0 };
}

/** New config with `used` requests added to the counter (call after a scan, even a failed one: requests were spent). */
export function withSpentRequests(config: Record<string, unknown>, now: Date, used: number): Record<string, unknown> {
  const cur = readCounter(config, now);
  const quota: QuotaCounter = { day: dayKey(now), usedToday: cur.usedToday + used, month: monthKey(now), usedMonth: cur.usedMonth + used };
  return { ...config, quota };
}

/** Per-scan allowance object the discovery stage injects as config.__budget; adapters call takeRequest() per HTTP call. */
export interface RequestBudget {
  remaining: number;
  used: number;
  /** Max apply-URL resolutions (each may cost several non-aggregator requests) this scan. */
  resolveRemaining?: number;
}

export function budgetOf(config: Record<string, unknown>): RequestBudget | undefined {
  const b = config.__budget;
  return b && typeof b === 'object' ? (b as RequestBudget) : undefined;
}

/** Reserve one aggregator API request. Without a budget (direct adapter use) requests are unmetered. */
export function takeRequest(config: Record<string, unknown>): boolean {
  const b = budgetOf(config);
  if (!b) return true;
  if (b.remaining <= 0) return false;
  b.remaining--;
  b.used++;
  return true;
}

/** Strip API secrets (query params and the Jooble key path segment) from URLs before they reach logs / blocked_events. */
export function redactSecrets(s: string): string {
  return s
    .replace(/([?&](?:app_key|app_id|api_key|key|token)=)[^&\s]+/gi, '$1***')
    .replace(/(jooble\.org\/api\/)[^/?\s]+/gi, '$1***');
}

/** Run an API call, re-throwing BlockedError with a redacted URL. */
export async function redactedBlocks<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BlockedError) {
      throw new RetryAfterBlockedError(redactSecrets(err.url), err.reason, err.status, (err as { retryAfterMs?: number }).retryAfterMs);
    }
    throw err;
  }
}
