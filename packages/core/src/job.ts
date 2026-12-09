import { z } from 'zod';

// ── Canonical job ───────────────────────────────────────────────────────────

export const SOURCE_KINDS = [
  'greenhouse',
  'lever',
  'ashby',
  'remotive',
  'weworkremotely',
  'hn_whoishiring',
  'jsearch',
  'adzuna',
  'jooble',
  'linkedin',
  'indeed',
  'ziprecruiter',
  // Indeed / ZipRecruiter alert e-mails: leads looked up on employer boards (not a scanned source itself)
  'email_alerts',
  'manual',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const DISCOVERY_STRATEGIES = ['api', 'feed', 'http', 'scrapling', 'browser', 'search', 'manual'] as const;
export type DiscoveryStrategy = (typeof DISCOVERY_STRATEGIES)[number];

export const REMOTE_POLICIES = ['remote', 'hybrid', 'onsite', 'unknown'] as const;
export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'internship', 'temporary', 'unknown'] as const;
export const SENIORITIES = ['intern', 'junior', 'mid', 'senior', 'staff', 'principal', 'lead', 'manager', 'director', 'executive', 'unknown'] as const;

/** Where a field value came from. Keyed by CanonicalJob field name. */
export const ProvenanceEntry = z.object({
  source: z.string(), // job_sources.id or 'derived'
  method: z.enum(['api_field', 'html_parse', 'regex', 'llm', 'derived', 'manual']),
  path: z.string().optional(), // e.g. JSON path in raw payload
  snapshotSha: z.string().optional(),
  at: z.string(), // ISO timestamp
  /** Structured payload for derived facts that are not a plain field value (e.g. provenance.ats, provenance.applyType). */
  value: z.unknown().optional(),
});
export type ProvenanceEntry = z.infer<typeof ProvenanceEntry>;

export const CanonicalJob = z.object({
  sourceKind: z.enum(SOURCE_KINDS),
  sourceJobId: z.string().min(1),
  company: z.string().min(1),
  title: z.string().min(1),
  descriptionText: z.string().default(''),
  descriptionHtml: z.string().optional(),
  url: z.string().url(),
  applicationUrl: z.string().url().optional(),
  locations: z.array(z.string()).default([]),
  country: z.string().length(2).optional(), // ISO-3166 alpha-2 when determinable
  remotePolicy: z.enum(REMOTE_POLICIES).default('unknown'),
  employmentType: z.enum(EMPLOYMENT_TYPES).default('unknown'),
  seniority: z.enum(SENIORITIES).default('unknown'),
  salaryMin: z.number().nonnegative().optional(),
  salaryMax: z.number().nonnegative().optional(),
  currency: z.string().length(3).optional(),
  technologies: z.array(z.string()).default([]),
  postedAt: z.string().optional(), // ISO
  discoveryMethod: z.enum(DISCOVERY_STRATEGIES),
  provenance: z.record(z.string(), ProvenanceEntry).default({}),
});
export type CanonicalJob = z.infer<typeof CanonicalJob>;

// ── Reason codes (REJECTED / ARCHIVED / DUPLICATE / EXPIRED / BLOCKED / FAILED) ──

export const REASON_CODES = [
  // deterministic rules
  'TITLE_NEGATIVE',
  'TITLE_NO_POSITIVE',
  'MARKET_MISMATCH',
  'REMOTE_POLICY_MISMATCH',
  'SENIORITY_MISMATCH',
  'EMPLOYMENT_TYPE_MISMATCH',
  'BELOW_SALARY_FLOOR',
  'DEAL_BREAKER',
  'JOB_TOO_OLD',
  // LLM-assisted
  'LOW_RELEVANCE',
  'LOW_SCORE',
  'OPTIONAL_BAND',
  // lifecycle
  'DUPLICATE_SOURCE_ID',
  'DUPLICATE_URL',
  'DUPLICATE_FINGERPRINT',
  'DUPLICATE_DESCRIPTION',
  'NOT_SEEN_IN_FEED',
  'POSTING_CLOSED',
  'SOURCE_BLOCKED',
  'UNVERIFIABLE_EVIDENCE',
  'MAX_ATTEMPTS',
  'HUMAN_OVERRIDE',
  'REAPPEARED',
  'CONTENT_CHANGED',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

// ── Source adapter contract ─────────────────────────────────────────────────

/** A board/listing reference produced by discover(). */
export interface RawJobRef {
  sourceJobId: string;
  url: string;
  /** Payload already obtained during discovery (APIs usually return full jobs in the list). */
  inline?: unknown;
}

export interface RawJob {
  ref: RawJobRef;
  payload: unknown; // stored verbatim in job_snapshots
  fetchedAt: string;
}

export interface SourceContext {
  /** Polite HTTP client: rate-limited, honest UA, robots-aware, throws BlockedError on 403/429/challenge. */
  http: HttpClient;
  /** job_sources row config (e.g. { slug: 'anthropic', company: 'Anthropic' }). */
  config: Record<string, unknown>;
  signal: AbortSignal;
  now(): Date;
}

export interface HttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export interface HttpRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** 'manual' returns 3xx responses as-is (Location in headers) instead of following them. Default 'follow'. */
  redirect?: 'follow' | 'manual';
}

export interface HttpClient {
  get(url: string, opts?: { headers?: Record<string, string>; respectRobots?: boolean }): Promise<HttpResponse>;
  /** Same politeness (per-host rate limit, honest UA, block detection) for HEAD/POST/manual-redirect calls. Optional so simple fakes need not implement it. */
  request?(url: string, opts?: HttpRequestOptions): Promise<HttpResponse>;
}

/** Thrown by HttpClient (or adapters) when access is denied. Never retried to evade. */
export class BlockedError extends Error {
  readonly url: string;
  readonly reason: string;
  readonly status?: number;
  constructor(url: string, reason: string, status?: number) {
    super(`Blocked: ${reason} (${url})`);
    this.name = 'BlockedError';
    this.url = url;
    this.reason = reason;
    this.status = status;
  }
}

export type VerifyResult = 'active' | 'expired' | 'uncertain' | 'blocked';

export interface SourceHealth {
  ok: boolean;
  detail?: string;
}

export interface JobSource {
  readonly kind: SourceKind;
  readonly strategy: DiscoveryStrategy;
  /** Enumerate current listings. Must be safe to call repeatedly (incremental via upsert). */
  discover(ctx: SourceContext): AsyncIterable<RawJobRef>;
  /** Fetch full payload; may return ref.inline without network when discover() already had it. */
  fetch(ref: RawJobRef, ctx: SourceContext): Promise<RawJob>;
  /** Pure: payload → canonical job (with provenance). Must not do I/O. */
  extract(raw: RawJob, ctx: Pick<SourceContext, 'config' | 'now'>): CanonicalJob;
  verify?(job: CanonicalJob, ctx: SourceContext): Promise<VerifyResult>;
  healthCheck?(ctx: SourceContext): Promise<SourceHealth>;
}
