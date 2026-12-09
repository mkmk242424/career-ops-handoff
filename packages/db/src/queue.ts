import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import {
  NON_RECLAIMABLE_APPLICATION_STATUSES,
  type ApplicationStatus,
  type JobStatus,
} from '@career-ops/core';
import type { Db } from './client.ts';
import { createHumanTask } from './repos.ts';
import { applications, jobs } from './schema.ts';
import { transitionApplication, transitionJob } from './transition.ts';

export type Job = typeof jobs.$inferSelect;
export type Application = typeof applications.$inferSelect;

export interface ClaimOptions<S> {
  status: S;
  owner: string;
  limit: number;
  leaseMs: number;
  /** Rows already claimed this many times (crash loops) are skipped; see failPoisonRows. Default 10. */
  maxAttempts?: number;
  /** Jobs only: claim just the rows from this source id (`only`) or every row except it (`except`). */
  source?: SourceFilter;
  /** Claim only the rows for this job (jobs.id, or applications.job_id). Used by the one-URL CLI. */
  jobId?: string;
}

export interface SourceFilter {
  only?: string;
  except?: string;
}

export const DEFAULT_CLAIM_MAX_ATTEMPTS = 10;

function rowsOf(res: unknown): Array<{ id: string }> {
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<{ id: string }>;
}

/**
 * Lease up to `limit` due rows. The MATERIALIZED CTE with FOR UPDATE SKIP LOCKED is evaluated exactly once,
 * which guarantees at most `limit` rows are updated (a plain IN-subquery may be re-planned per outer row).
 */
async function claimRows(db: Db, table: 'jobs' | 'applications', o: ClaimOptions<string>): Promise<string[]> {
  const tbl = sql.raw(table);
  const max = o.maxAttempts ?? DEFAULT_CLAIM_MAX_ATTEMPTS;
  if (o.source && table !== 'jobs') throw new Error('claimRows: a source filter applies to jobs only');
  const only = o.source?.only !== undefined ? sql`AND source_id = ${o.source.only}` : sql``;
  const except = o.source?.except !== undefined ? sql`AND source_id IS DISTINCT FROM ${o.source.except}` : sql``;
  const job = o.jobId ? (table === 'jobs' ? sql`AND id = ${o.jobId}` : sql`AND job_id = ${o.jobId}`) : sql``;
  const res = await db.execute(sql`
    WITH due AS MATERIALIZED (
      SELECT id FROM ${tbl}
      WHERE status = ${o.status}
        ${only} ${except} ${job}
        AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
        AND attempts < ${max}
      ORDER BY next_attempt_at ASC, created_at ASC
      LIMIT ${o.limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${tbl} AS t
    SET lease_owner = ${o.owner}, lease_until = now() + make_interval(secs => ${o.leaseMs / 1000}::float8), attempts = t.attempts + 1
    FROM due WHERE t.id = due.id
    RETURNING t.id
  `);
  return rowsOf(res).map((r) => r.id);
}

/** Atomically lease up to `limit` due jobs in `status` (FOR UPDATE SKIP LOCKED). */
export async function claimJobs(db: Db, o: ClaimOptions<JobStatus>): Promise<Job[]> {
  const ids = await claimRows(db, 'jobs', o);
  if (ids.length === 0) return [];
  return db.select().from(jobs).where(inArray(jobs.id, ids)).orderBy(asc(jobs.nextAttemptAt), asc(jobs.createdAt));
}

/** Same for applications. Refuses statuses whose leases must never be auto-reclaimed (SUBMITTING). */
export async function claimApplications(db: Db, o: ClaimOptions<ApplicationStatus>): Promise<Application[]> {
  if (NON_RECLAIMABLE_APPLICATION_STATUSES.includes(o.status)) {
    throw new Error(`claimApplications: ${o.status} applications are never auto-claimed`);
  }
  const ids = await claimRows(db, 'applications', o);
  if (ids.length === 0) return [];
  return db.select().from(applications).where(inArray(applications.id, ids)).orderBy(asc(applications.nextAttemptAt), asc(applications.createdAt));
}

/**
 * Crash-loop guard: rows in `status` that were claimed >= maxAttempts times without ever being failed or
 * transitioned (the worker keeps dying on them) move to FAILED (MAX_ATTEMPTS) with a human task.
 * Only rows with no live lease are touched. Returns the number of rows failed.
 */
export async function failPoisonRows(
  db: Db,
  table: QueueTable,
  status: JobStatus | ApplicationStatus,
  maxAttempts: number = DEFAULT_CLAIM_MAX_ATTEMPTS,
): Promise<number> {
  const rows =
    table === 'jobs'
      ? await db
          .select({ id: jobs.id, attempts: jobs.attempts, lastError: jobs.lastError, jobId: jobs.id })
          .from(jobs)
          .where(and(eq(jobs.status, status as JobStatus), gte(jobs.attempts, maxAttempts), or(isNull(jobs.leaseUntil), lt(jobs.leaseUntil, sql`now()`))))
      : await db
          .select({ id: applications.id, attempts: applications.attempts, lastError: applications.lastError, jobId: applications.jobId })
          .from(applications)
          .where(
            and(
              eq(applications.status, status as ApplicationStatus),
              gte(applications.attempts, maxAttempts),
              or(isNull(applications.leaseUntil), lt(applications.leaseUntil, sql`now()`)),
            ),
          );
  let failed = 0;
  for (const r of rows) {
    const error = r.lastError ?? 'worker crashed or timed out repeatedly while processing this row';
    try {
      await db.transaction(async (tx) => {
        if (table === 'jobs') {
          await transitionJob(tx, {
            jobId: r.id,
            from: status as JobStatus,
            to: 'FAILED',
            actor: 'system',
            reasonCode: 'MAX_ATTEMPTS',
            reasonDetail: error,
            summary: `Job failed: claimed ${r.attempts} times without completing (${error})`,
            action: 'ERROR',
            result: 'error',
          });
          await tx.update(jobs).set({ lastError: error }).where(eq(jobs.id, r.id));
        } else {
          await transitionApplication(tx, {
            applicationId: r.id,
            from: status as ApplicationStatus,
            to: 'FAILED',
            actor: 'system',
            reasonDetail: `MAX_ATTEMPTS: ${error}`,
            summary: `Application failed: claimed ${r.attempts} times without completing (${error})`,
            action: 'APPLICATION_FAILED',
            result: 'error',
          });
          await tx.update(applications).set({ lastError: error }).where(eq(applications.id, r.id));
        }
        await createHumanTask(tx, {
          type: 'FAILURE',
          title: `${table === 'jobs' ? 'Job' : 'Application'} keeps crashing the worker (${r.attempts} attempts)`,
          reason: error,
          jobId: r.jobId,
          applicationId: table === 'jobs' ? null : r.id,
          dedupeKey: `failure:${table}:${r.id}`,
        });
      });
      failed++;
    } catch (err) {
      if (!(err instanceof Error) || (err.name !== 'ConcurrentTransitionError' && err.name !== 'InvalidTransitionError')) throw err;
    }
  }
  return failed;
}

export type QueueTable = 'jobs' | 'applications';

/** Give up a lease without counting it as a failure (attempt is refunded). */
export async function releaseLease(db: Db, table: QueueTable, id: string, owner: string): Promise<boolean> {
  const t = table === 'jobs' ? jobs : applications;
  const rows = await db
    .update(t)
    .set({ leaseOwner: null, leaseUntil: null, attempts: sql`greatest(${t.attempts} - 1, 0)` })
    .where(and(eq(t.id, id), eq(t.leaseOwner, owner)))
    .returning({ id: t.id });
  return rows.length > 0;
}

/**
 * Give up a lease and schedule the next attempt without counting a failure, persisting the reason on the row
 * (`last_error`) so the CLI and dashboard can explain why it is waiting. Used for infrastructure problems
 * (provider outage, platform budget, a human check) that must not burn attempts.
 */
export async function deferLease(db: Db, table: QueueTable, id: string, owner: string, reason: string, delayMs: number): Promise<boolean> {
  const t = table === 'jobs' ? jobs : applications;
  const rows = await db
    .update(t)
    .set({
      leaseOwner: null,
      leaseUntil: null,
      attempts: sql`greatest(${t.attempts} - 1, 0)`,
      lastError: reason,
      nextAttemptAt: sql`now() + make_interval(secs => ${delayMs / 1000}::float8)`,
    })
    .where(and(eq(t.id, id), eq(t.leaseOwner, owner)))
    .returning({ id: t.id });
  return rows.length > 0;
}

export interface FailOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
}

export type FailResult = 'retry' | 'failed' | 'not_owner';

const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

/**
 * Record a failed attempt by the lease owner. Under `maxAttempts` the row is released with
 * exponential backoff; otherwise it moves to FAILED and a FAILURE human task is opened.
 */
export async function failAttempt(
  db: Db,
  table: QueueTable,
  id: string,
  owner: string,
  error: string,
  opts: FailOptions = {},
): Promise<FailResult> {
  const maxAttempts = opts.maxAttempts ?? 5;
  const baseDelayMs = opts.baseDelayMs ?? 30_000;
  const t = table === 'jobs' ? jobs : applications;

  return db.transaction(async (tx) => {
    const [row] =
      table === 'jobs'
        ? await tx
            .select({ status: jobs.status, attempts: jobs.attempts, jobId: jobs.id })
            .from(jobs)
            .where(and(eq(jobs.id, id), eq(jobs.leaseOwner, owner)))
            .for('update')
        : await tx
            .select({ status: applications.status, attempts: applications.attempts, jobId: applications.jobId })
            .from(applications)
            .where(and(eq(applications.id, id), eq(applications.leaseOwner, owner)))
            .for('update');
    if (!row) return 'not_owner';

    if (row.attempts < maxAttempts) {
      const delay = Math.min(baseDelayMs * 2 ** Math.max(row.attempts - 1, 0), MAX_BACKOFF_MS);
      await tx
        .update(t)
        .set({
          leaseOwner: null,
          leaseUntil: null,
          lastError: error,
          nextAttemptAt: sql`now() + make_interval(secs => ${delay / 1000}::float8)`,
        })
        .where(eq(t.id, id));
      return 'retry';
    }

    if (table === 'jobs') {
      await transitionJob(tx, {
        jobId: id,
        from: row.status as JobStatus,
        to: 'FAILED',
        actor: 'system',
        reasonCode: 'MAX_ATTEMPTS',
        reasonDetail: error,
        summary: `Job failed after ${row.attempts} attempts: ${error}`,
        action: 'ERROR',
        result: 'error',
      });
      await tx.update(jobs).set({ lastError: error }).where(eq(jobs.id, id));
    } else {
      await transitionApplication(tx, {
        applicationId: id,
        from: row.status as ApplicationStatus,
        to: 'FAILED',
        actor: 'system',
        reasonDetail: `MAX_ATTEMPTS: ${error}`,
        summary: `Application failed after ${row.attempts} attempts: ${error}`,
        action: 'APPLICATION_FAILED',
        result: 'error',
      });
      await tx.update(applications).set({ lastError: error }).where(eq(applications.id, id));
    }
    await createHumanTask(tx, {
      type: 'FAILURE',
      title: `${table === 'jobs' ? 'Job' : 'Application'} failed after ${row.attempts} attempts`,
      reason: error,
      jobId: row.jobId,
      applicationId: table === 'jobs' ? null : id,
      dedupeKey: `failure:${table}:${id}`,
    });
    return 'failed';
  });
}

/**
 * Watchdog: SUBMITTING applications whose lease expired are NEVER retried. They become
 * SUBMISSION_UNCONFIRMED and a human is asked to check the portal/email. Returns the count.
 */
export async function expireStaleSubmissions(db: Db): Promise<number> {
  const stale = await db
    .select({ id: applications.id, jobId: applications.jobId })
    .from(applications)
    .where(and(eq(applications.status, 'SUBMITTING'), lt(applications.leaseUntil, sql`now()`)));
  let count = 0;
  for (const app of stale) {
    try {
      await db.transaction(async (tx) => {
        await transitionApplication(tx, {
          applicationId: app.id,
          from: 'SUBMITTING',
          to: 'SUBMISSION_UNCONFIRMED',
          actor: 'system',
          summary: 'Submission lease expired before confirmation; marked unconfirmed',
          action: 'SUBMISSION_UNCONFIRMED',
          result: 'blocked',
        });
        await createHumanTask(tx, {
          type: 'SUBMISSION_UNCONFIRMED',
          title: 'Confirm whether the application was submitted',
          question: 'Check your email/portal — the agent never auto-resubmits.',
          reason: 'The submit attempt did not report a result before its lease expired.',
          jobId: app.jobId,
          applicationId: app.id,
          dedupeKey: `submission_unconfirmed:${app.id}`,
        });
      });
      count++;
    } catch (err) {
      // Another watchdog / the submitter finished first — nothing to do.
      if (!(err instanceof Error) || err.name !== 'ConcurrentTransitionError') throw err;
    }
  }
  return count;
}
