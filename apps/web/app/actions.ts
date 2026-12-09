'use server';
import { revalidatePath } from 'next/cache';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { resolveHumanTask, updateSettings } from '@db/repos.ts';
import { ConcurrentTransitionError, InvalidTransitionError, transitionJob } from '@db/transition.ts';
import { emitEvent } from '@db/events.ts';
import { db } from '@/lib/db';
import { assertSession } from '@/lib/session-server';

const { agentRuns } = schema;
const ACTOR = 'human:dashboard';

async function requestRun(mode: 'discovery' | 'full') {
  await db().insert(agentRuns).values({ trigger: 'manual', mode, status: 'requested' });
  revalidatePath('/', 'layout');
}
export async function runDiscovery() {
  await assertSession();
  await requestRun('discovery');
}
export async function runFull() {
  await assertSession();
  await requestRun('full');
}
/** Ask the running run to stop (worker observes 'cancelling'); a not-yet-started request is just cancelled. */
export async function stopRun() {
  await assertSession();
  const stopping = await db().update(agentRuns).set({ status: 'cancelling' }).where(eq(agentRuns.status, 'running')).returning({ id: agentRuns.id });
  const cancelled = await db()
    .update(agentRuns)
    .set({ status: 'cancelled', completedAt: new Date() })
    .where(inArray(agentRuns.status, ['requested']))
    .returning({ id: agentRuns.id });
  for (const r of stopping) {
    await emitEvent(db(), { runId: r.id, actor: ACTOR, action: 'STATUS_CHANGED', result: 'ok', summary: 'Stop requested by user; the run will end after the current row' });
  }
  for (const r of cancelled) {
    await emitEvent(db(), { runId: r.id, actor: ACTOR, action: 'RUN_CANCELLED', result: 'skipped', summary: 'Run request cancelled by user before it started' });
  }
  revalidatePath('/', 'layout');
}
export async function setPaused(paused: boolean) {
  await assertSession();
  await updateSettings(db(), { paused }, ACTOR);
  await emitEvent(db(), {
    actor: ACTOR,
    action: 'STATUS_CHANGED',
    result: 'ok',
    summary: paused ? 'Agent paused by user' : 'Agent resumed by user',
    evidence: { paused },
  });
  revalidatePath('/', 'layout');
}

// ── Labels (golden set for the decision evals) ──────────────────────────────
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LabelInput {
  jobId: string;
  verdict: 'apply' | 'maybe' | 'skip';
  score?: number | null;
  note?: string | null;
}

/** Upsert the dashboard user's label for a job. The labels table is its own audit trail (no agent_events row). */
export async function saveLabel(input: LabelInput): Promise<{ ok: boolean; error?: string }> {
  await assertSession();
  if (!UUID.test(input.jobId)) return { ok: false, error: 'bad job id' };
  if (!['apply', 'maybe', 'skip'].includes(input.verdict)) return { ok: false, error: 'bad verdict' };
  const score = input.score == null ? null : Math.round(Number(input.score));
  if (score !== null && !(score >= 1 && score <= 5)) return { ok: false, error: 'score must be 1-5' };
  const note = input.note?.trim().slice(0, 1000) || null;
  await db()
    .insert(schema.labels)
    .values({ jobId: input.jobId, labeler: ACTOR, verdict: input.verdict, score, note })
    .onConflictDoUpdate({
      target: [schema.labels.jobId, schema.labels.labeler],
      set: { verdict: input.verdict, score, note, createdAt: new Date() },
    });
  revalidatePath('/label');
  revalidatePath(`/jobs/${input.jobId}`);
  return { ok: true };
}

/** Human override of a rejection: REJECTED -> TRIAGED so the evaluate stage picks the job up. */
export async function evaluateAnyway(jobId: string): Promise<{ ok: boolean; error?: string }> {
  await assertSession();
  if (!UUID.test(jobId)) return { ok: false, error: 'bad job id' };
  try {
    await transitionJob(db(), {
      jobId,
      from: 'REJECTED',
      to: 'TRIAGED',
      actor: ACTOR,
      reasonCode: 'HUMAN_OVERRIDE',
      summary: 'Rejection overridden by user: evaluate anyway',
    });
  } catch (e) {
    if (e instanceof ConcurrentTransitionError || e instanceof InvalidTransitionError) return { ok: false, error: 'job is no longer rejected' };
    throw e;
  }
  revalidatePath('/label');
  revalidatePath('/jobs', 'layout');
  return { ok: true };
}

// ── Inbox ───────────────────────────────────────────────────────────────────
export async function resolveTask(taskId: string, status: 'done' | 'skipped') {
  await assertSession();
  if (!UUID.test(taskId) || !['done', 'skipped'].includes(status)) return;
  await resolveHumanTask(db(), taskId, { resolution: { via: 'inbox' }, by: ACTOR, status });
  revalidatePath('/inbox');
  revalidatePath('/', 'layout');
}

/** Form-action wrapper for the job page (forms need a void-returning action). */
export async function overrideRejection(jobId: string): Promise<void> {
  await assertSession();
  await evaluateAnyway(jobId);
  revalidatePath(`/jobs/${jobId}`);
}
