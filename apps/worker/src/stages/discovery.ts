import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import {
  BlockedError,
  canonicalizeUrl,
  descHash,
  fingerprint,
  normalizeTitle,
  type CanonicalJob,
  type HttpClient,
  type JobSource,
  type RawJobRef,
  type SourceContext,
} from '@career-ops/core';
import { createHumanTask, emitEvent, schema, transitionJob, type Db } from '@career-ops/db';
import {
  BOARD_BROWSER_KINDS,
  BoardGuard,
  PLATFORM_LABEL,
  isBoardPlatform,
  DEFAULT_RESOLVES_PER_SCAN,
  LINKEDIN_HOLD_MS,
  ROLLING_AGGREGATOR_KINDS,
  atsFromProvenance,
  createHttpClient,
  getSource,
  missingEnv,
  quotaStatus,
  readQueriesPerDay,
  sourceApiHost,
  withSpentRequests,
  type QuotaKind,
  type RequestBudget,
} from '@career-ops/sources';
import type { StageContext, TickStage } from '../stage.ts';

const { jobs, jobSources, jobSnapshots, blockedEvents } = schema;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const SOURCE_FAILURES_BEFORE_TASK = 3;
const ERROR_BACKOFF_BASE_MS = 15 * 60 * 1000;
const ERROR_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
/** REJECTED reasons derived from the posting's own data: when the posting changes they are worth re-checking. */
const DATA_DERIVED_REJECTIONS: readonly string[] = [
  'TITLE_NEGATIVE',
  'TITLE_NO_POSITIVE',
  'MARKET_MISMATCH',
  'REMOTE_POLICY_MISMATCH',
  'SENIORITY_MISMATCH',
  'EMPLOYMENT_TYPE_MISMATCH',
  'BELOW_SALARY_FLOOR',
  'LOW_RELEVANCE',
];
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export interface DiscoveryOptions {
  http?: HttpClient;
  now?: () => Date;
  /** Override source lookup (tests). */
  getAdapter?: (kind: string) => JobSource | undefined;
  /** Override the kind -> API host mapping used for per-host backoff (tests). */
  apiHostOf?: (kind: string) => string | undefined;
  /** Env used for aggregator API-key checks (tests); defaults to process.env. Also handed to adapters as config.__env. */
  env?: Record<string, string | undefined>;
}

/** Backoff after a non-block failure: min(15min * 2^(failures-1), 24h). */
export function errorBackoffMs(consecutiveFailures: number): number {
  return Math.min(ERROR_BACKOFF_BASE_MS * 2 ** Math.max(consecutiveFailures - 1, 0), ERROR_BACKOFF_MAX_MS);
}

interface TickState {
  counters: Record<string, number>;
  /** API hosts that blocked us during this tick: every remaining source on them is skipped. */
  blockedHosts: Set<string>;
  hostOf: (kind: string) => string | undefined;
}

type SourceRow = typeof jobSources.$inferSelect;

/** Backoff after a block: max(Retry-After, 6h * 2^min(failures, 4)). */
export function blockBackoffMs(consecutiveFailures: number, retryAfterMs?: number): number {
  return Math.max(retryAfterMs ?? 0, SIX_HOURS_MS * 2 ** Math.min(consecutiveFailures, 4));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const REMOTIVE_DAILY_REQUESTS = 4;

/**
 * Per-source scan policy. Remotive's ToS allow 4 requests/day and ONE SCAN costs one request per query,
 * so queries are capped at 4 and the gap between scans is 24h / floor(4 / nQueries)
 * (1 query: 6h, 2: 12h, 3-4: 24h). A larger configured minIntervalMs still wins.
 */
export function scanPolicy(src: { kind: string; config: Record<string, unknown> }): { minGapMs: number; config: Record<string, unknown> } {
  const configured = Number((src.config as { minIntervalMs?: unknown }).minIntervalMs);
  let minGapMs = Number.isFinite(configured) && configured > 0 ? configured : 0;
  let config = src.config;
  if (src.kind === 'remotive') {
    const queries = Array.isArray(src.config.queries) ? (src.config.queries as unknown[]) : [];
    const n = Math.min(Math.max(queries.length, 1), REMOTIVE_DAILY_REQUESTS);
    if (queries.length > REMOTIVE_DAILY_REQUESTS) config = { ...src.config, queries: queries.slice(0, REMOTIVE_DAILY_REQUESTS) };
    minGapMs = Math.max(minGapMs, DAY_MS / Math.floor(REMOTIVE_DAILY_REQUESTS / n));
  }
  return { minGapMs, config };
}

export function createDiscoveryStage(opts: DiscoveryOptions = {}): TickStage {
  let sharedHttp: HttpClient | undefined = opts.http;
  const clock = opts.now ?? (() => new Date());
  const adapterFor = opts.getAdapter ?? getSource;
  const hostOf = opts.apiHostOf ?? sourceApiHost;

  return {
    name: 'discovery',
    enabled: (s) => s.stages.discovery,
    async tick(ctx) {
      sharedHttp ??= createHttpClient();
      const http = sharedHttp;
      const counters: Record<string, number> = {
        sources_scanned: 0,
        jobs_discovered: 0,
        jobs_updated: 0,
        jobs_reopened: 0,
        jobs_update_deferred: 0,
        sources_blocked: 0,
        sources_skipped_host_blocked: 0,
        sources_skipped_interval: 0,
        source_errors: 0,
        sources_skipped_no_key: 0,
        sources_skipped_quota: 0,
        boards_discovered: 0,
        sources_skipped_not_connected: 0,
        sources_skipped_board_limits: 0,
        board_challenges: 0,
      };
      const state: TickState = { counters, blockedHosts: new Set(), hostOf };

      const nowDate = clock();
      let sources = await ctx.db
        .select()
        .from(jobSources)
        .where(and(eq(jobSources.enabled, true), or(isNull(jobSources.blockedUntil), lte(jobSources.blockedUntil, nowDate))))
        .orderBy(sql`${jobSources.lastRunAt} asc nulls first`, jobSources.id);
      sources = sources.filter((s) => adapterFor(s.kind));
      const limit = Number(process.env.CAREER_OPS_SOURCE_LIMIT);
      if (Number.isFinite(limit) && limit > 0) sources = sources.slice(0, limit);

      for (const src of sources) {
        if (ctx.signal.aborted) break;
        const host = hostOf(src.kind);
        if (host && state.blockedHosts.has(host)) {
          counters.sources_skipped_host_blocked!++;
          ctx.log('source skipped: host blocked this tick', { source: src.id, host });
          continue;
        }
        // Per-source politeness floor (e.g. Remotive's 4-requests/day ToS): too soon after the last successful scan
        // = skip silently, as if unchanged (no SOURCE_SCANNED event, so the expire stage sees no new scan).
        const policy = scanPolicy(src);
        const minGap = policy.minGapMs;
        // Gate on the last ATTEMPT (last_run_at, set on success and failure alike), not only the last success:
        // a failing Remotive scan still spent requests from the daily budget.
        const lastAttempt = Math.max(src.lastRunAt?.getTime() ?? 0, src.lastSuccessAt?.getTime() ?? 0);
        if (Number.isFinite(minGap) && minGap > 0 && lastAttempt > 0 && nowDate.getTime() - lastAttempt < minGap) {
          counters.sources_skipped_interval!++;
          ctx.log('source skipped: min interval not elapsed', { source: src.id, minIntervalMs: minGap });
          continue;
        }
        const scanRow = policy.config === src.config ? src : { ...src, config: policy.config };
        if (BOARD_BROWSER_KINDS.includes(src.kind) && isBoardPlatform(src.kind)) {
          await scanBoardSource(ctx, http, scanRow, adapterFor(src.kind)!, clock, state, src.kind);
          continue;
        }
        if (!ROLLING_AGGREGATOR_KINDS.includes(src.kind)) {
          await scanSource(ctx, http, scanRow, adapterFor(src.kind)!, clock, state);
          continue;
        }

        // Keyed search aggregators: quiet no-op without keys; one scan per UTC day (the query window rotates daily);
        // never more requests than the source's quota allows today.
        const kind = src.kind as QuotaKind;
        if (missingEnv(kind, opts.env ?? process.env).length > 0) {
          counters.sources_skipped_no_key!++;
          ctx.log('source skipped: missing API key', { source: src.id, missing: missingEnv(kind, opts.env ?? process.env) });
          continue;
        }
        if (lastAttempt > 0 && new Date(lastAttempt).toISOString().slice(0, 10) === nowDate.toISOString().slice(0, 10)) {
          counters.sources_skipped_interval!++;
          ctx.log('source skipped: already scanned today', { source: src.id });
          continue;
        }
        const quota = quotaStatus(kind, src.config, nowDate);
        if (quota.exhausted) {
          counters.sources_skipped_quota!++;
          ctx.log('source skipped: request quota exhausted', { source: src.id, usedToday: quota.usedToday, usedMonth: quota.usedMonth });
          await emitEvent(ctx.db, {
            runId: ctx.runId,
            actor: 'stage:discovery',
            action: 'SOURCE_SCANNED', // result 'skipped' is ignored by the expire stage (it only reads result 'ok')
            result: 'skipped',
            summary: `${src.name}: request quota exhausted for today (${quota.usedToday} today, ${quota.usedMonth} this month); skipping`,
            evidence: { sourceId: src.id, skipped: 'quota_exhausted', usedToday: quota.usedToday, usedMonth: quota.usedMonth, limits: quota.limits },
            idempotencyKey: `quota-exhausted:${src.id}:${nowDate.toISOString().slice(0, 10)}`,
          });
          continue;
        }
        const budget: RequestBudget = {
          remaining: Math.min(quota.allowanceToday, readQueriesPerDay(src.config)),
          used: 0,
          resolveRemaining: DEFAULT_RESOLVES_PER_SCAN,
        };
        const runConfig: Record<string, unknown> = { ...scanRow.config, __budget: budget, ...(opts.env ? { __env: opts.env } : {}) };
        await scanSource(ctx, http, scanRow, adapterFor(src.kind)!, clock, state, runConfig);
        // Persist what was spent (requests count even when the scan failed). jsonb_set keeps concurrent config edits intact.
        if (budget.used > 0) {
          const next = withSpentRequests(src.config, clock(), budget.used).quota;
          await ctx.db
            .update(jobSources)
            .set({ config: sql`jsonb_set(${jobSources.config}, '{quota}', ${JSON.stringify(next)}::jsonb)` })
            .where(eq(jobSources.id, src.id));
        }
      }
      return { counters };
    },
  };
}

async function scanSource(
  ctx: StageContext,
  http: HttpClient,
  src: SourceRow,
  adapter: JobSource,
  clock: () => Date,
  state: TickState,
  /** Rolling aggregators only: src.config plus the per-scan request budget / env (never persisted). */
  runConfig?: Record<string, unknown>,
): Promise<void> {
  const counters = state.counters;
  const db = ctx.db;
  const actor = 'stage:discovery' as const;
  const scanStartedAt = clock();
  const rolling = ROLLING_AGGREGATOR_KINDS.includes(src.kind) || BOARD_BROWSER_KINDS.includes(src.kind);
  const sctx: SourceContext = { http, config: runConfig ?? src.config, signal: ctx.signal, now: clock };

  try {
    const refs: RawJobRef[] = [];
    for await (const ref of adapter.discover(sctx)) refs.push(ref);
    const responseHash = sha256(JSON.stringify(refs.map((r) => [r.sourceJobId, r.url, r.inline ?? null])));

    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let deferred = 0;
    const unchangedResponse = responseHash === src.lastResponseHash;

    // Every job listed in this response is live: bump last_seen_at regardless of status (the expire stage
    // depends on it; jobs absent from the response keep their old value) and reopen EXPIRED ones so they
    // flow through normalize again.
    const listedIds = refs.map((r) => r.sourceJobId);
    const reopened = await bumpListedAndReopen(db, ctx, src, listedIds, clock);
    const listedExisting = reopened.listedCount;

    if (unchangedResponse) {
      // Same payload as last scan: nothing to extract.
      unchanged = listedExisting - reopened.reopened;
    } else {
      const existingRows = await db
        .select({ id: jobs.id, sourceJobId: jobs.sourceJobId, descHash: jobs.descHash })
        .from(jobs)
        .where(eq(jobs.sourceId, src.id));
      const existing = new Map(existingRows.map((r) => [r.sourceJobId, r]));

      for (const ref of refs) {
        // Rolling aggregator listings are immutable for our purposes: a job we already hold is not re-fetched, so
        // the apply-URL resolver (several HTTP calls) runs once per job and a truncated snippet never overwrites
        // the full JD pulled from the employer's ATS.
        if (rolling && existing.has(ref.sourceJobId)) {
          unchanged++;
          continue;
        }
        const raw = await adapter.fetch(ref, sctx);
        const job = adapter.extract(raw, { config: src.config, now: clock });
        const hash = descHash(job.descriptionText);
        const payloadJson = JSON.stringify(raw.payload);
        const snapshotSha = sha256(payloadJson);
        const prior = existing.get(job.sourceJobId);

        if (!prior) {
          const wasNew = await insertNewJob(db, ctx, src, job, hash, snapshotSha, raw.payload, raw.fetchedAt, clock());
          if (wasNew) {
            created++;
            if (rolling) counters.boards_discovered = (counters.boards_discovered ?? 0) + (await discoverBoard(ctx, src, job));
          } else unchanged++;
        } else if (prior.descHash !== hash) {
          const outcome = await updateChangedJob(db, ctx, src, prior.id, job, hash, snapshotSha, raw.payload, raw.fetchedAt, clock());
          if (outcome === 'deferred') deferred++;
          else updated++;
        } else {
          unchanged++;
        }
      }
    }
    counters.jobs_reopened = (counters.jobs_reopened ?? 0) + reopened.reopened;
    counters.jobs_update_deferred = (counters.jobs_update_deferred ?? 0) + deferred;

    await db
      .update(jobSources)
      .set({
        lastRunAt: clock(),
        lastSuccessAt: clock(),
        // A deferred (leased) content update must be re-extracted next scan, so forget the response hash.
        lastResponseHash: deferred > 0 ? null : responseHash,
        consecutiveFailures: 0,
        lastError: null,
        blockedUntil: null,
      })
      .where(eq(jobSources.id, src.id));
    await emitEvent(db, {
      runId: ctx.runId,
      actor,
      action: 'SOURCE_SCANNED',
      result: 'ok',
      summary: `Scanned ${src.name}: ${created} new, ${updated} updated, ${unchanged} unchanged${reopened.reopened ? `, ${reopened.reopened} reappeared` : ''}${deferred ? `, ${deferred} update(s) deferred (row in flight)` : ''}`,
      // Rolling aggregators list a different query window every day, so absence from a scan means nothing: report
      // total 0 so the expire stage (which ignores empty scans) never expires their jobs for "not seen in feed".
      evidence: { sourceId: src.id, new: created, updated, unchanged, reopened: reopened.reopened, deferred, total: rolling ? 0 : refs.length, listed: refs.length, unchangedResponse, scanStartedAt: scanStartedAt.toISOString() },
    });
    counters.sources_scanned = (counters.sources_scanned ?? 0) + 1;
    counters.jobs_discovered = (counters.jobs_discovered ?? 0) + created;
    counters.jobs_updated = (counters.jobs_updated ?? 0) + updated;
    ctx.log('source scanned', { source: src.id, new: created, updated, unchanged });
  } catch (err) {
    if (err instanceof BlockedError) {
      const ra = (err as { retryAfterMs?: number }).retryAfterMs;
      const backoff = blockBackoffMs(src.consecutiveFailures, ra);
      const now = clock();
      const blockedUntil = new Date(now.getTime() + backoff);
      const host = hostFromUrl(err.url) ?? state.hostOf(src.kind) ?? null;
      await db.insert(blockedEvents).values({
        sourceId: src.id,
        url: err.url,
        reason: err.reason,
        httpStatus: err.status ?? null,
        retryAfter: ra !== undefined ? new Date(now.getTime() + ra) : null,
      });
      await db
        .update(jobSources)
        .set({ lastRunAt: now, blockedUntil, consecutiveFailures: src.consecutiveFailures + 1, lastError: err.message })
        .where(eq(jobSources.id, src.id));

      // One block on an API host backs off every enabled source on that host (we are one client, one IP).
      const siblingIds: string[] = [];
      if (host) {
        state.blockedHosts.add(host);
        const enabled = await db.select({ id: jobSources.id, kind: jobSources.kind, blockedUntil: jobSources.blockedUntil }).from(jobSources).where(eq(jobSources.enabled, true));
        for (const o of enabled) {
          if (o.id === src.id || state.hostOf(o.kind) !== host) continue;
          const until = o.blockedUntil && o.blockedUntil > blockedUntil ? o.blockedUntil : blockedUntil;
          await db.update(jobSources).set({ blockedUntil: until, lastError: `host ${host} blocked via ${src.id}: ${err.reason}` }).where(eq(jobSources.id, o.id));
          siblingIds.push(o.id);
        }
      }
      const affected = 1 + siblingIds.length;
      await emitEvent(db, {
        runId: ctx.runId,
        actor,
        action: 'SOURCE_BLOCKED',
        result: 'blocked',
        summary: `${src.name} blocked: ${err.reason}; ${host ? `host ${host}: ` : ''}${affected} source(s) backing off until ${blockedUntil.toISOString()}`,
        evidence: {
          sourceId: src.id,
          url: err.url,
          status: err.status ?? null,
          blockedUntil: blockedUntil.toISOString(),
          host,
          sourcesBlocked: affected,
          sourceIds: [src.id, ...siblingIds],
        },
      });
      counters.sources_blocked = (counters.sources_blocked ?? 0) + 1;
      ctx.log('source blocked', { source: src.id, host, affected, reason: err.reason, blockedUntil: blockedUntil.toISOString() });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const failures = src.consecutiveFailures + 1;
    const errNow = clock();
    const retryAt = new Date(errNow.getTime() + errorBackoffMs(failures));
    await db
      .update(jobSources)
      .set({ lastRunAt: errNow, consecutiveFailures: failures, lastError: message, blockedUntil: retryAt })
      .where(eq(jobSources.id, src.id));
    await emitEvent(db, {
      runId: ctx.runId,
      actor,
      action: 'SOURCE_ERROR',
      result: 'error',
      summary: `${src.name} failed: ${message}; retrying after ${retryAt.toISOString()}`,
      evidence: { sourceId: src.id, failures, retryAt: retryAt.toISOString() },
    });
    counters.source_errors = (counters.source_errors ?? 0) + 1;
    ctx.log('source error', { source: src.id, error: message });
    // Persistent failures (e.g. a stale board slug returning 404) need a human, not more retries.
    if (src.consecutiveFailures + 1 >= SOURCE_FAILURES_BEFORE_TASK) {
      await createHumanTask(db, {
        type: 'SOURCE_BROKEN',
        title: `Job source "${src.name}" keeps failing`,
        reason: `${src.consecutiveFailures + 1} consecutive failures. Last error: ${message}. Fix the board URL in portals.yml or disable the source.`,
        links: [{ label: 'Sources', href: '/sources' }],
        dedupeKey: `source-broken:${src.id}`,
      });
    }
  }
}

/**
 * Logged-in browser boards (LinkedIn / Indeed / ZipRecruiter). Quiet skip unless connected and inside the safety
 * envelope (hours, session + detail-view caps); the BoardGuard counters are persisted after every scan; a challenge
 * detected by the adapter pauses the platform (48 h), raises ONE human task and is never retried around.
 */
async function scanBoardSource(
  ctx: StageContext,
  http: HttpClient,
  src: SourceRow,
  adapter: JobSource,
  clock: () => Date,
  state: TickState,
  platform: 'linkedin' | 'indeed' | 'ziprecruiter',
): Promise<void> {
  const counters = state.counters;
  const label = PLATFORM_LABEL[platform];
  if (src.config.session_ok !== true) {
    counters.sources_skipped_not_connected = (counters.sources_skipped_not_connected ?? 0) + 1;
    ctx.log(`source skipped: not connected - run npm run connect -- ${platform}`, { source: src.id });
    return;
  }
  const guard = new BoardGuard(platform, src.config, clock);
  const why = guard.blockReason();
  if (why) {
    counters.sources_skipped_board_limits = (counters.sources_skipped_board_limits ?? 0) + 1;
    ctx.log('source skipped: board safety envelope', { source: src.id, reason: why });
    return;
  }
  const rows = await ctx.db.select({ id: jobs.sourceJobId }).from(jobs).where(eq(jobs.sourceId, src.id));
  const budget: RequestBudget = { remaining: 0, used: 0, resolveRemaining: DEFAULT_RESOLVES_PER_SCAN };
  const runConfig: Record<string, unknown> = { ...src.config, __guard: guard, __knownIds: new Set(rows.map((r) => r.id)), __budget: budget };
  if (platform === 'linkedin') {
    // Aggregator copies (jsearch ...) whose apply link is a LinkedIn job page: fetch those postings through this
    // source too. Only copies still held (VERIFIED, inside the hold window), newest first; the guard caps the views.
    const known = runConfig.__knownIds as Set<string>;
    const since = new Date(clock().getTime() - LINKEDIN_HOLD_MS);
    const pend = await ctx.db
      .select({ id: sql<string>`${jobs.provenance} -> 'linkedin' -> 'value' ->> 'jobId'` })
      .from(jobs)
      .where(and(inArray(jobs.status, ['DISCOVERED', 'NORMALIZED', 'VERIFIED']), gte(jobs.firstSeenAt, since), sql`${jobs.provenance} -> 'linkedin' -> 'value' ->> 'jobId' is not null`))
      .orderBy(desc(jobs.firstSeenAt))
      .limit(Math.max(0, guard.viewsLeft()));
    runConfig.__pendingIds = [...new Set(pend.map((p) => p.id).filter((id) => /^\d+$/.test(id) && !known.has(id)))];
  }
  try {
    await scanSource(ctx, http, src, adapter, clock, state, runConfig);
  } finally {
    await ctx.db
      .update(jobSources)
      .set({ config: sql`jsonb_set(${jobSources.config}, '{guard}', ${JSON.stringify(guard.toState())}::jsonb)` })
      .where(eq(jobSources.id, src.id));
  }
  const c = guard.challenge;
  if (!c) return;
  const until = guard.pauseUntil();
  counters.board_challenges = (counters.board_challenges ?? 0) + 1;
  counters.sources_blocked = (counters.sources_blocked ?? 0) + 1;
  await ctx.db.insert(blockedEvents).values({ sourceId: src.id, url: c.url, reason: `${c.kind}: ${c.detail}`, httpStatus: c.status ?? null, retryAfter: until });
  await ctx.db.update(jobSources).set({ blockedUntil: until, lastError: `${c.kind}: ${c.detail}`, consecutiveFailures: src.consecutiveFailures + 1 }).where(eq(jobSources.id, src.id));
  await emitEvent(ctx.db, {
    runId: ctx.runId,
    actor: 'stage:discovery',
    action: 'SOURCE_BLOCKED',
    result: 'blocked',
    summary: `${label} challenge (${c.kind}): ${c.detail}; paused until ${until.toISOString()}`,
    evidence: { sourceId: src.id, url: c.url, status: c.status ?? null, kind: c.kind, blockedUntil: until.toISOString() },
  });
  await createHumanTask(ctx.db, {
    type: 'SOURCE_BLOCKED',
    title: `${label} needs you to sign in / verify`,
    reason: `${c.kind}: ${c.detail}. Discovery on ${label} is paused until ${until.toISOString()}. The browser window was left open at the page. Sign in / complete the verification yourself, then run: npm run connect -- ${platform}`,
    links: [{ label: 'Sources', href: '/sources' }],
    dedupeKey: `board-challenge:${src.id}`,
  });
  ctx.log('board challenge: source paused', { source: src.id, kind: c.kind, until: until.toISOString() });
}

function jobColumns(job: CanonicalJob, snapshotSha: string, hash: string) {
  const provenance = Object.fromEntries(Object.entries(job.provenance).map(([k, v]) => [k, { ...v, snapshotSha }]));
  return {
    company: job.company,
    title: job.title,
    normalizedTitle: normalizeTitle(job.title),
    descriptionText: job.descriptionText,
    descriptionHtml: job.descriptionHtml ?? null,
    url: job.url,
    canonicalUrl: canonicalizeUrl(job.url),
    applicationUrl: job.applicationUrl ?? null,
    locations: job.locations,
    country: job.country ?? null,
    remotePolicy: job.remotePolicy,
    employmentType: job.employmentType,
    seniority: job.seniority,
    salaryMin: job.salaryMin ?? null,
    salaryMax: job.salaryMax ?? null,
    currency: job.currency ?? null,
    technologies: job.technologies,
    postedAt: job.postedAt ? new Date(job.postedAt) : null,
    discoveryMethod: job.discoveryMethod,
    provenance,
    fingerprint: fingerprint(job.company, job.title, job.locations),
    descHash: hash,
  };
}

/** Returns false when a concurrent writer already inserted the same (source, source_job_id). */
async function insertNewJob(
  db: Db,
  ctx: StageContext,
  src: SourceRow,
  job: CanonicalJob,
  hash: string,
  snapshotSha: string,
  payload: unknown,
  fetchedAt: string,
  now: Date,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(jobs)
      .values({
        sourceId: src.id,
        sourceJobId: job.sourceJobId,
        ...jobColumns(job, snapshotSha, hash),
        status: 'DISCOVERED',
        runId: ctx.runId,
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: jobs.id });
    if (!row) return false;
    await tx
      .insert(jobSnapshots)
      .values({ sha256: snapshotSha, jobId: row.id, sourceId: src.id, payload: payload as never, fetchedAt: new Date(fetchedAt) })
      .onConflictDoNothing();
    await emitEvent(tx, {
      runId: ctx.runId,
      jobId: row.id,
      actor: 'stage:discovery',
      action: 'JOB_DISCOVERED',
      result: 'ok',
      summary: `Discovered ${job.title} at ${job.company}`,
      evidence: { sourceId: src.id, sourceJobId: job.sourceJobId, snapshot: snapshotSha },
      idempotencyKey: `discovered:${row.id}`,
    });
    return true;
  });
}

const DIRECT_BOARD_KINDS: readonly string[] = ['greenhouse', 'lever', 'ashby'];

/**
 * An aggregator job resolved to a greenhouse/lever/ashby board we do not scan yet: add it as a job_sources row so the
 * employer's board is scanned directly from now on (first-hand data, full JDs, no aggregator quota). Idempotent: the
 * row id (`<kind>:<slug>`) is the key, and an existing row for the same slug in any letter case wins. Returns 1 when added.
 */
async function discoverBoard(ctx: StageContext, src: SourceRow, job: CanonicalJob): Promise<number> {
  const ats = atsFromProvenance(job.provenance);
  if (!ats?.slug || !DIRECT_BOARD_KINDS.includes(ats.kind)) return 0;
  const host = hostFromUrl(job.url) ?? '';
  // EU greenhouse boards are not served by the US boards API the adapter uses.
  if (ats.kind === 'greenhouse' && host.includes('.eu.')) return 0;
  const slug = ats.slug;
  const [known] = await ctx.db
    .select({ id: jobSources.id })
    .from(jobSources)
    .where(and(eq(jobSources.kind, ats.kind), sql`lower(${jobSources.config} ->> 'slug') = ${slug.toLowerCase()}`))
    .limit(1);
  if (known) return 0;
  const config: Record<string, unknown> = { slug, company: job.company, discoveredVia: src.kind };
  if (ats.kind === 'lever' && host.includes('.eu.')) config.region = 'eu';
  const [row] = await ctx.db
    .insert(jobSources)
    .values({ id: `${ats.kind}:${slug}`, kind: ats.kind, name: job.company, config, enabled: true })
    .onConflictDoNothing()
    .returning({ id: jobSources.id });
  if (!row) return 0;
  await emitEvent(ctx.db, {
    runId: ctx.runId,
    actor: 'stage:discovery',
    action: 'SETTINGS_CHANGED', // closest audit action for "job_sources row added by the agent"
    result: 'ok',
    summary: `Discovered ${ats.kind} board "${slug}" (${job.company}) via ${src.name}; it will now be scanned directly`,
    evidence: { sourceId: row.id, discoveredVia: src.kind, discoveredFrom: src.id, kind: ats.kind, slug },
    idempotencyKey: `board-discovered:${row.id}`,
  });
  return 1;
}

function hostFromUrl(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * Bump last_seen_at for every listed job of the source (any status), then reopen the EXPIRED ones
 * (EXPIRED -> DISCOVERED, so they go through normalize again). Returns how many listed rows exist / were reopened.
 */
async function bumpListedAndReopen(
  db: Db,
  ctx: StageContext,
  src: SourceRow,
  listed: string[],
  clock: () => Date,
): Promise<{ listedCount: number; reopened: number }> {
  let listedCount = 0;
  let reopened = 0;
  for (let i = 0; i < listed.length; i += 500) {
    const chunk = listed.slice(i, i + 500);
    const wasExpired = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.sourceId, src.id), inArray(jobs.sourceJobId, chunk), eq(jobs.status, 'EXPIRED')));
    const bumped = await db
      .update(jobs)
      .set({ lastSeenAt: clock() })
      .where(and(eq(jobs.sourceId, src.id), inArray(jobs.sourceJobId, chunk)))
      .returning({ id: jobs.id, title: jobs.title, company: jobs.company });
    listedCount += bumped.length;
    const titles = new Map(bumped.map((b) => [b.id, b]));
    for (const { id } of wasExpired) {
      const t = titles.get(id);
      try {
        await transitionJob(db, {
          jobId: id,
          from: 'EXPIRED',
          to: 'DISCOVERED',
          actor: 'stage:discovery',
          runId: ctx.runId,
          reasonCode: 'REAPPEARED',
          reasonDetail: 'REAPPEARED: listed again in its source feed',
          action: 'JOB_DISCOVERED',
          result: 'ok',
          summary: `REAPPEARED: ${t?.title ?? id} at ${t?.company ?? ''} is listed again; reopening`,
          evidence: { sourceId: src.id },
        });
        reopened++;
      } catch (err) {
        if (!(err instanceof Error) || err.name !== 'ConcurrentTransitionError') throw err;
      }
    }
  }
  return { listedCount, reopened };
}

const CONTENT_STATUSES: readonly string[] = ['DISCOVERED', 'NORMALIZED', 'VERIFIED'];

/**
 * A listed job's description changed. Content must never silently bypass the pipeline:
 *  - DISCOVERED/NORMALIZED/VERIFIED: content is updated in place (later stages read fresh data).
 *  - REJECTED for a data-derived reason: content is updated and the job goes back to VERIFIED for re-triage.
 *  - anything else: store the snapshot + description only; identity fields (title, canonical_url,
 *    fingerprint) stay put and later milestones decide on re-evaluation.
 * A row that is currently leased is left alone ('deferred'): an in-flight stage would race the rewrite.
 */
async function updateChangedJob(
  db: Db,
  ctx: StageContext,
  src: SourceRow,
  jobId: string,
  job: CanonicalJob,
  hash: string,
  snapshotSha: string,
  payload: unknown,
  fetchedAt: string,
  now: Date,
): Promise<'updated' | 'deferred'> {
  return db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ row: jobs, leased: sql<boolean>`coalesce(${jobs.leaseUntil} > now(), false)` })
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .for('update');
    if (!cur) return 'deferred';
    if (cur.leased) return 'deferred'; // last_seen_at was already bumped; content is picked up next scan

    const prior = cur.row;
    const cols = jobColumns(job, snapshotSha, hash);
    const changedFields = (Object.keys(cols) as Array<keyof typeof cols>)
      .filter((k) => k !== 'provenance' && JSON.stringify((prior as Record<string, unknown>)[k] ?? null) !== JSON.stringify(cols[k] ?? null))
      .map(String);

    const identityPreserved = !CONTENT_STATUSES.includes(prior.status) && !(prior.status === 'REJECTED' && DATA_DERIVED_REJECTIONS.includes(prior.reasonCode ?? ''));
    if (identityPreserved) {
      await tx
        .update(jobs)
        .set({
          descriptionText: cols.descriptionText,
          descriptionHtml: cols.descriptionHtml,
          descHash: hash,
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(eq(jobs.id, jobId));
    } else {
      await tx
        .update(jobs)
        .set({ ...cols, lastSeenAt: now, updatedAt: now })
        .where(eq(jobs.id, jobId));
    }
    await tx
      .insert(jobSnapshots)
      .values({ sha256: snapshotSha, jobId, sourceId: src.id, payload: payload as never, fetchedAt: new Date(fetchedAt) })
      .onConflictDoNothing();
    await emitEvent(tx, {
      runId: ctx.runId,
      jobId,
      actor: 'stage:discovery',
      action: 'JOB_UPDATED',
      result: 'ok',
      summary: `Posting content changed: ${job.title} at ${job.company}${identityPreserved ? ` (status ${prior.status}: identity fields kept)` : ''}`,
      evidence: { sourceId: src.id, snapshot: snapshotSha, descHash: hash, changedFields, status: prior.status },
      idempotencyKey: `updated:${jobId}:${snapshotSha}:${now.getTime()}`,
    });

    if (prior.status === 'REJECTED' && DATA_DERIVED_REJECTIONS.includes(prior.reasonCode ?? '')) {
      await transitionJob(tx, {
        jobId,
        from: 'REJECTED',
        to: 'VERIFIED',
        actor: 'stage:discovery',
        runId: ctx.runId,
        reasonCode: 'CONTENT_CHANGED',
        reasonDetail: 'CONTENT_CHANGED',
        summary: `Re-triaging: posting changed since it was rejected (${prior.reasonCode})`,
        evidence: { previousReason: prior.reasonCode, changedFields },
        patch: { relevanceScore: null },
      });
    }
    return 'updated';
  });
}

export const discoveryStage: TickStage = createDiscoveryStage();
