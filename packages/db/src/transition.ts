import { and, eq, sql } from 'drizzle-orm';
import {
  canTransitionApplication,
  canTransitionJob,
  JOB_REASON_REQUIRED,
  type Actor,
  type ApplicationStatus,
  type EventAction,
  type EventResult,
  type JobStatus,
  type ReasonCode,
} from '@career-ops/core';
import type { Db } from './client.ts';
import { emitEvent } from './events.ts';
import { applicationStatusHistory, applications, humanTasks, jobStatusHistory, jobs } from './schema.ts';

export class InvalidTransitionError extends Error {
  readonly entity: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  constructor(entity: string, id: string, from: string, to: string) {
    super(`Invalid ${entity} transition ${from} -> ${to} (${id})`);
    this.name = 'InvalidTransitionError';
    this.entity = entity;
    this.id = id;
    this.from = from;
    this.to = to;
  }
}

export class ConcurrentTransitionError extends Error {
  readonly entity: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  constructor(entity: string, id: string, from: string, to: string) {
    super(`Concurrent ${entity} transition: ${id} is no longer in ${from} (wanted ${to})`);
    this.name = 'ConcurrentTransitionError';
    this.entity = entity;
    this.id = id;
    this.from = from;
    this.to = to;
  }
}

export class MissingReasonError extends Error {
  readonly to: string;
  constructor(to: string) {
    super(`A reasonCode is required when transitioning to ${to}`);
    this.name = 'MissingReasonError';
    this.to = to;
  }
}

type Lease = { owner: string; until: Date };

interface BaseTransition {
  actor: Actor;
  runId?: string | null;
  reasonCode?: ReasonCode;
  reasonDetail?: string;
  summary: string;
  action?: EventAction;
  result?: EventResult;
  evidence?: Record<string, unknown>;
  /** Set a fresh lease together with the status change (e.g. SUBMITTING needs a watchdog lease). */
  lease?: Lease;
}

type JobPatch = Partial<
  Omit<
    typeof jobs.$inferInsert,
    'id' | 'status' | 'leaseOwner' | 'leaseUntil' | 'attempts' | 'lastError' | 'reasonCode' | 'reasonDetail' | 'createdAt' | 'updatedAt'
  >
>;
type ApplicationPatch = Partial<
  Omit<
    typeof applications.$inferInsert,
    'id' | 'status' | 'leaseOwner' | 'leaseUntil' | 'attempts' | 'lastError' | 'reasonDetail' | 'createdAt' | 'updatedAt'
  >
>;

export interface JobTransition extends BaseTransition {
  jobId: string;
  from: JobStatus;
  to: JobStatus;
  patch?: JobPatch;
}

export interface ApplicationTransition extends BaseTransition {
  applicationId: string;
  from: ApplicationStatus;
  to: ApplicationStatus;
  patch?: ApplicationPatch;
}

/**
 * Atomically move a job `from` -> `to`: validates the state machine, compare-and-sets the row,
 * clears its lease/attempts, appends job_status_history and an agent_events row.
 */
export async function transitionJob(db: Db, t: JobTransition): Promise<void> {
  if (!canTransitionJob(t.from, t.to)) throw new InvalidTransitionError('job', t.jobId, t.from, t.to);
  if (JOB_REASON_REQUIRED.includes(t.to) && !t.reasonCode) throw new MissingReasonError(t.to);

  await db.transaction(async (tx) => {
    const updated = await tx
      .update(jobs)
      .set({
        status: t.to,
        reasonCode: t.reasonCode ?? null,
        reasonDetail: t.reasonDetail ?? null,
        updatedAt: sql`now()`,
        leaseOwner: t.lease?.owner ?? null,
        leaseUntil: t.lease?.until ?? null,
        attempts: 0,
        lastError: null,
        ...(t.patch ?? {}),
      })
      .where(and(eq(jobs.id, t.jobId), eq(jobs.status, t.from)))
      .returning({ id: jobs.id });
    if (updated.length === 0) throw new ConcurrentTransitionError('job', t.jobId, t.from, t.to);

    await tx.insert(jobStatusHistory).values({
      jobId: t.jobId,
      fromStatus: t.from,
      toStatus: t.to,
      reasonCode: t.reasonCode ?? null,
      actor: t.actor,
      runId: t.runId ?? null,
    });
    await emitEvent(tx, {
      runId: t.runId ?? null,
      jobId: t.jobId,
      actor: t.actor,
      action: t.action ?? 'STATUS_CHANGED',
      result: t.result ?? 'ok',
      summary: t.summary,
      evidence: { from: t.from, to: t.to, reasonCode: t.reasonCode ?? null, reasonDetail: t.reasonDetail ?? null, ...(t.evidence ?? {}) },
    });
  });
}

/** Same as transitionJob, for the application machine. */
export async function transitionApplication(db: Db, t: ApplicationTransition): Promise<void> {
  if (!canTransitionApplication(t.from, t.to)) throw new InvalidTransitionError('application', t.applicationId, t.from, t.to);

  const reason = t.reasonCode ? (t.reasonDetail ? `${t.reasonCode}: ${t.reasonDetail}` : t.reasonCode) : (t.reasonDetail ?? null);

  await db.transaction(async (tx) => {
    const updated = await tx
      .update(applications)
      .set({
        status: t.to,
        reasonDetail: reason,
        updatedAt: sql`now()`,
        leaseOwner: t.lease?.owner ?? null,
        leaseUntil: t.lease?.until ?? null,
        attempts: 0,
        lastError: null,
        ...(t.patch ?? {}),
      })
      .where(and(eq(applications.id, t.applicationId), eq(applications.status, t.from)))
      .returning({ id: applications.id, jobId: applications.jobId });
    const row = updated[0];
    if (!row) throw new ConcurrentTransitionError('application', t.applicationId, t.from, t.to);

    await tx.insert(applicationStatusHistory).values({
      applicationId: t.applicationId,
      fromStatus: t.from,
      toStatus: t.to,
      reason,
      actor: t.actor,
      runId: t.runId ?? null,
    });
    // A cancelled application needs nothing more from the human: close its open tasks (employer replies stay).
    if (t.to === 'CANCELLED') {
      await tx
        .update(humanTasks)
        .set({ status: 'skipped', resolvedAt: sql`now()`, resolvedBy: t.actor, resolution: { reason: 'application cancelled' } })
        .where(and(eq(humanTasks.applicationId, t.applicationId), eq(humanTasks.status, 'open'), sql`${humanTasks.type} <> 'EMPLOYER_REPLY'`));
    }
    await emitEvent(tx, {
      runId: t.runId ?? null,
      jobId: row.jobId,
      applicationId: t.applicationId,
      actor: t.actor,
      action: t.action ?? 'STATUS_CHANGED',
      result: t.result ?? 'ok',
      summary: t.summary,
      evidence: { from: t.from, to: t.to, reason, ...(t.evidence ?? {}) },
    });
  });
}
