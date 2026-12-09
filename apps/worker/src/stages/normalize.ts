import { and, eq, inArray, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { inferCountry, locationBucket, normalizeCompany, type JobStatus, type ProvenanceEntry, type ReasonCode } from '@career-ops/core';
import { emitEvent, schema, transitionJob, type Db, type Job } from '@career-ops/db';
import { AGGREGATOR_KINDS, ATS_KINDS, atsFromProvenance, linkedinFromProvenance } from '@career-ops/sources';
import type { RowStage, StageContext } from '../stage.ts';
import { LINK_SOURCE_ID } from './link-intake.ts';

const { jobs, jobSources } = schema;

interface DuplicateVerdict {
  of: string;
  code: ReasonCode;
  detail: string;
}

/** True when candidate (first_seen_at, id) sorts before the row: the earliest posting stays the original. */
function earlier(row: Job) {
  return or(lt(jobs.firstSeenAt, row.firstSeenAt), and(eq(jobs.firstSeenAt, row.firstSeenAt), lt(jobs.id, row.id)));
}

async function sourceKindOf(db: Db, sourceId: string): Promise<string | undefined> {
  const [s] = await db.select({ kind: jobSources.kind }).from(jobSources).where(eq(jobSources.id, sourceId));
  return s?.kind;
}

/** The three lookups (URL, fingerprint, description within company), restricted to candidates matching `base`. */
async function findIn(ctx: StageContext, row: Job, base: ReturnType<typeof and>): Promise<DuplicateVerdict | null> {
  const [byUrl] = await ctx.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(base, eq(jobs.canonicalUrl, row.canonicalUrl)))
    .orderBy(jobs.firstSeenAt, jobs.id)
    .limit(1);
  if (byUrl) return { of: byUrl.id, code: 'DUPLICATE_URL', detail: `same canonical URL as ${byUrl.id}` };

  const [byFp] = await ctx.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(base, eq(jobs.fingerprint, row.fingerprint)))
    .orderBy(jobs.firstSeenAt, jobs.id)
    .limit(1);
  if (byFp) return { of: byFp.id, code: 'DUPLICATE_FINGERPRINT', detail: `same company/title/location as ${byFp.id}` };

  // Empty or tiny descriptions all hash alike; only trust the hash for real text.
  if (row.descriptionText.trim().length >= 100) {
    const candidates = await ctx.db
      .select({ id: jobs.id, company: jobs.company })
      .from(jobs)
      .where(and(base, eq(jobs.descHash, row.descHash)))
      .orderBy(jobs.firstSeenAt, jobs.id);
    const mine = normalizeCompany(row.company);
    const hit = candidates.find((c) => normalizeCompany(c.company) === mine);
    if (hit) return { of: hit.id, code: 'DUPLICATE_DESCRIPTION', detail: `same description and company as ${hit.id}` };
  }
  return null;
}

/**
 * Dedup order: (a) canonical URL, (b) fingerprint, (c) description hash within the same company.
 * An EXPIRED/FAILED/DUPLICATE row can never be "the original": it is gone, broken, or itself a copy.
 * REJECTED originals are fine: a repost of a judged job is a duplicate of it.
 *
 * Cross-source preference: an aggregator job (remotive / weworkremotely / hn) first looks for an ATS original
 * (greenhouse / lever / ashby) regardless of discovery order, so the first-hand ATS posting always wins.
 */
export async function findDuplicate(ctx: StageContext, row: Job): Promise<DuplicateVerdict | null> {
  const common = and(ne(jobs.id, row.id), notInArray(jobs.status, ['DUPLICATE', 'EXPIRED', 'FAILED']));
  const kind = await sourceKindOf(ctx.db, row.sourceId);
  if (kind && AGGREGATOR_KINDS.includes(kind)) {
    // Strongest signal first: the apply-URL resolver proved this listing IS ats-kind posting <jobId>.
    const ats = atsFromProvenance(row.provenance);
    if (ats?.jobId && ATS_KINDS.includes(ats.kind)) {
      const atsSources = ctx.db.select({ id: jobSources.id }).from(jobSources).where(eq(jobSources.kind, ats.kind));
      const [hit] = await ctx.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(common, inArray(jobs.sourceId, atsSources), eq(jobs.sourceJobId, ats.jobId)))
        .orderBy(jobs.firstSeenAt, jobs.id)
        .limit(1);
      if (hit) return { of: hit.id, code: 'DUPLICATE_SOURCE_ID', detail: `same ${ats.kind} posting id ${ats.jobId} as ${hit.id} (ATS record wins)` };
    }
    const atsSources = ctx.db.select({ id: jobSources.id }).from(jobSources).where(inArray(jobSources.kind, [...ATS_KINDS]));
    const hit = await findIn(ctx, row, and(common, inArray(jobs.sourceId, atsSources)));
    if (hit) return hit;
    // Next: the board record wins over the aggregator copy. The apply link was a LinkedIn job page (provenance.linkedin);
    // when the logged-in LinkedIn source holds that posting, this copy is its duplicate. (ATS records were checked first.)
    const liId = kind !== 'linkedin' ? linkedinFromProvenance(row.provenance) : null;
    if (liId) {
      const liSources = ctx.db.select({ id: jobSources.id }).from(jobSources).where(eq(jobSources.kind, 'linkedin'));
      const [li] = await ctx.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(common, inArray(jobs.sourceId, liSources), eq(jobs.sourceJobId, liId)))
        .orderBy(jobs.firstSeenAt, jobs.id)
        .limit(1);
      if (li) return { of: li.id, code: 'DUPLICATE_SOURCE_ID', detail: `same LinkedIn posting id ${liId} as ${li.id} (LinkedIn record wins)` };
    }
  }
  if (kind === 'linkedin') {
    // Reverse direction: an aggregator copy that pointed at this LinkedIn posting is the superseded one.
    const aggSources = ctx.db.select({ id: jobSources.id }).from(jobSources).where(inArray(jobSources.kind, AGGREGATOR_KINDS.filter((k) => k !== 'linkedin')));
    const [hit] = await ctx.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(common, inArray(jobs.sourceId, aggSources), sql`${jobs.provenance} -> 'linkedin' -> 'value' ->> 'jobId' = ${row.sourceJobId}`))
      .orderBy(jobs.firstSeenAt, jobs.id)
      .limit(1);
    if (hit) return { of: hit.id, code: 'DUPLICATE_SOURCE_ID', detail: `aggregator copy ${hit.id} pointed at this LinkedIn posting` };
  }
  if (kind && ATS_KINDS.includes(kind)) {
    // Reverse direction: an aggregator copy that already resolved to this exact ATS posting is the superseded one
    // (normalizeRow demotes it when it is still pre-triage).
    const aggSources = ctx.db.select({ id: jobSources.id }).from(jobSources).where(inArray(jobSources.kind, [...AGGREGATOR_KINDS]));
    const [hit] = await ctx.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          common,
          inArray(jobs.sourceId, aggSources),
          sql`${jobs.provenance} -> 'ats' -> 'value' ->> 'kind' = ${kind}`,
          sql`${jobs.provenance} -> 'ats' -> 'value' ->> 'jobId' = ${row.sourceJobId}`,
        ),
      )
      .orderBy(jobs.firstSeenAt, jobs.id)
      .limit(1);
    if (hit) return { of: hit.id, code: 'DUPLICATE_SOURCE_ID', detail: `aggregator copy ${hit.id} resolved to this ${kind} posting` };
  }
  return findIn(ctx, row, and(common, earlier(row)));
}

const isConcurrent = (err: unknown): boolean => err instanceof Error && err.name === 'ConcurrentTransitionError';

async function loadJob(db: Db, id: string): Promise<Job | undefined> {
  const [j] = await db.select().from(jobs).where(eq(jobs.id, id));
  return j;
}

/**
 * ATS-over-aggregator swap: `orig` is an aggregator copy that was discovered first and is still pre-verification
 * (DISCOVERED/NORMALIZED; DUPLICATE is only reachable from NORMALIZED in the job state machine). It becomes the
 * duplicate of the incoming ATS `row`. Returns false when it cannot be swapped (already VERIFIED or later, or a
 * concurrent worker moved it); the caller then falls back to marking `row` the duplicate, as before.
 */
async function demoteAggregator(ctx: StageContext, orig: Job, row: Job, code: ReasonCode, label = 'ATS posting'): Promise<boolean> {
  // VERIFIED copies can be demoted too (not yet triaged, so no judgement is lost). Later
  // statuses keep the aggregator copy as the original to avoid discarding a decision.
  if (orig.status !== 'DISCOVERED' && orig.status !== 'NORMALIZED' && orig.status !== 'VERIFIED') return false;
  const actor = 'stage:normalize' as const;
  try {
    let from: JobStatus = orig.status;
    if (from === 'DISCOVERED') {
      await transitionJob(ctx.db, { jobId: orig.id, from, to: 'NORMALIZED', actor, runId: ctx.runId, summary: `Normalized ${orig.title} at ${orig.company}`, action: 'JOB_NORMALIZED' });
      from = 'NORMALIZED';
    }
    await transitionJob(ctx.db, {
      jobId: orig.id,
      from,
      to: 'DUPLICATE',
      actor,
      runId: ctx.runId,
      reasonCode: code,
      reasonDetail: `${label} ${row.id} preferred over this aggregator copy`,
      summary: `Aggregator copy superseded by ${label} ${row.id} (${code})`,
      action: 'JOB_DEDUPLICATED',
      result: 'skipped',
      patch: { duplicateOf: row.id },
    });
    return true;
  } catch (err) {
    if (isConcurrent(err)) return false;
    throw err;
  }
}

/**
 * Same role posted per city: same normalized company AND title, but the duplicate carries locations the original
 * lacks. Merge them into the original (nothing is lost), recompute its country, and note it in provenance.
 * An original REJECTED for MARKET_MISMATCH that gains an in-market location goes back to VERIFIED for re-triage.
 * Aggregator copies are never merged (their location strings are board-wide regions, not the employer's offices).
 * Returns the merged-in locations, or null when there is nothing to merge.
 */
async function mergeLocations(ctx: StageContext, orig: Job, row: Job): Promise<string[] | null> {
  if (normalizeCompany(orig.company) !== normalizeCompany(row.company) || orig.normalizedTitle !== row.normalizedTitle) return null;
  const kinds = await Promise.all([sourceKindOf(ctx.db, orig.sourceId), sourceKindOf(ctx.db, row.sourceId)]);
  if (kinds.some((k) => !k || AGGREGATOR_KINDS.includes(k))) return null;

  const seen = new Set(orig.locations.map((l) => locationBucket([l])));
  const added: string[] = [];
  for (const loc of row.locations) {
    const key = locationBucket([loc]);
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(loc);
  }
  if (added.length === 0) return null;

  const locations = [...orig.locations, ...added];
  const country = inferCountry(locations) ?? null;
  const at = new Date().toISOString();
  const note: ProvenanceEntry = {
    source: row.sourceId,
    method: 'derived',
    path: `merged locations from duplicate ${row.id}: ${added.join('; ')}`,
    at,
  };
  const provenance = { ...orig.provenance, [`locations.merged.${row.id}`]: note };
  const patch = { locations, country, provenance };

  const markets = ctx.settings.markets.countries.map((c) => c.toUpperCase());
  const inMarket =
    row.remotePolicy === 'remote' ||
    added.some((l) => {
      const c = inferCountry([l]);
      return /\bremote\b/i.test(l) || (c !== undefined && markets.includes(c));
    });

  if (orig.status === 'REJECTED' && orig.reasonCode === 'MARKET_MISMATCH' && inMarket) {
    try {
      await transitionJob(ctx.db, {
        jobId: orig.id,
        from: 'REJECTED',
        to: 'VERIFIED',
        actor: 'stage:normalize',
        runId: ctx.runId,
        reasonCode: 'CONTENT_CHANGED',
        reasonDetail: 'CONTENT_CHANGED: new location',
        summary: `Re-triaging: duplicate ${row.id} adds in-market location(s) ${added.join('; ')}`,
        evidence: { previousReason: orig.reasonCode, addedLocations: added, mergedFrom: row.id },
        patch: { ...patch, relevanceScore: null },
      });
      return added;
    } catch (err) {
      if (!isConcurrent(err)) throw err;
      // status moved under us: fall through to a plain merge
    }
  }
  await ctx.db.transaction(async (tx) => {
    await tx.update(jobs).set({ ...patch, updatedAt: sql`now()` }).where(eq(jobs.id, orig.id));
    await emitEvent(tx, {
      runId: ctx.runId,
      jobId: orig.id,
      actor: 'stage:normalize',
      action: 'JOB_UPDATED',
      result: 'ok',
      summary: `Merged location(s) ${added.join('; ')} from duplicate ${row.id}`,
      evidence: { addedLocations: added, mergedFrom: row.id },
    });
  });
  return added;
}

/**
 * Handles a row that is DISCOVERED or already NORMALIZED (the latter only after a crash between the two
 * transitions; see finishNormalizeStage). Non-duplicates go NORMALIZED -> VERIFIED: an API listing present
 * in the feed this very scan is live, so verified_at = now.
 */
async function normalizeRow(row: Job, ctx: StageContext): Promise<void> {
  const actor = 'stage:normalize' as const;
  let from: JobStatus = row.status;
  if (from === 'DISCOVERED') {
    await transitionJob(ctx.db, {
      jobId: row.id,
      from: 'DISCOVERED',
      to: 'NORMALIZED',
      actor,
      runId: ctx.runId,
      summary: `Normalized ${row.title} at ${row.company}`,
      action: 'JOB_NORMALIZED',
    });
    from = 'NORMALIZED';
  }

  let dup = await findDuplicate(ctx, row);
  // An ATS row that matches an earlier aggregator copy takes over as the original when that copy is still demotable.
  const rowKind = await sourceKindOf(ctx.db, row.sourceId);
  for (let i = 0; dup && i < 3 && rowKind && (ATS_KINDS.includes(rowKind) || rowKind === 'linkedin'); i++) {
    const orig = await loadJob(ctx.db, dup.of);
    const origKind = orig && (await sourceKindOf(ctx.db, orig.sourceId));
    if (!orig || !origKind || !AGGREGATOR_KINDS.includes(origKind)) break;
    // A LinkedIn row only takes over from the aggregator copy that pointed at it, never from other board matches.
    if (rowKind === 'linkedin' && (dup.code !== 'DUPLICATE_SOURCE_ID' || origKind === 'linkedin')) break;
    if (!(await demoteAggregator(ctx, orig, row, dup.code, rowKind === 'linkedin' ? 'LinkedIn posting' : 'ATS posting'))) break;
    dup = await findDuplicate(ctx, row);
  }

  if (dup) {
    let detail = dup.detail;
    const orig = await loadJob(ctx.db, dup.of);
    const merged = orig ? await mergeLocations(ctx, orig, row) : null;
    if (merged) detail = `merged locations into ${dup.of}`;
    await transitionJob(ctx.db, {
      jobId: row.id,
      from,
      to: 'DUPLICATE',
      actor,
      runId: ctx.runId,
      reasonCode: dup.code,
      reasonDetail: detail,
      summary: merged ? `Duplicate of ${dup.of} (${dup.code}); merged location(s) ${merged.join('; ')}` : `Duplicate of ${dup.of} (${dup.code})`,
      action: 'JOB_DEDUPLICATED',
      result: 'skipped',
      patch: { duplicateOf: dup.of },
    });
    return;
  }

  await transitionJob(ctx.db, {
    jobId: row.id,
    from,
    to: 'VERIFIED',
    actor,
    runId: ctx.runId,
    summary: `Verified live via ${row.discoveryMethod}: ${row.title}`,
    action: 'JOB_VERIFIED',
    patch: { verifiedAt: new Date() },
  });
}

export const normalizeStage: RowStage<'jobs'> = {
  name: 'normalize',
  table: 'jobs',
  input: 'DISCOVERED',
  // Pasted links also start in DISCOVERED; link-open reads those instead.
  source: { except: LINK_SOURCE_ID },
  batchSize: 25,
  leaseMs: 2 * 60_000,
  maxAttempts: 3,
  enabled: () => true,
  process: normalizeRow,
};

/** Crash safety net: picks up rows left in NORMALIZED if a worker died between the two transitions. */
export const finishNormalizeStage: RowStage<'jobs'> = {
  name: 'normalize-finish',
  table: 'jobs',
  input: 'NORMALIZED',
  batchSize: 25,
  leaseMs: 2 * 60_000,
  maxAttempts: 3,
  enabled: () => true,
  process: normalizeRow,
};
