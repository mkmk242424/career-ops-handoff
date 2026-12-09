import { and, eq, sql } from 'drizzle-orm';
import { AgentSettings, defaultSettings, type Actor } from '@career-ops/core';
import type { Db } from './client.ts';
import { emitEvent } from './events.ts';
import { agentRuns, humanTasks, settings } from './schema.ts';

// ── Settings ────────────────────────────────────────────────────────────────

export async function getSettings(db: Db): Promise<AgentSettings> {
  await db.insert(settings).values({ id: 1, value: defaultSettings(), updatedBy: 'system' }).onConflictDoNothing();
  const [row] = await db.select().from(settings).where(eq(settings.id, 1));
  return AgentSettings.parse(row!.value);
}

export type DeepPartial<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

/** Deep-merge `partial` into the stored settings (arrays are replaced), validate, persist. */
export async function updateSettings(db: Db, partial: DeepPartial<AgentSettings>, actor: Actor | string): Promise<AgentSettings> {
  return db.transaction(async (tx) => {
    await tx.insert(settings).values({ id: 1, value: defaultSettings(), updatedBy: 'system' }).onConflictDoNothing();
    const [row] = await tx.select().from(settings).where(eq(settings.id, 1)).for('update');
    const merged = AgentSettings.parse(deepMerge(row!.value, partial));
    await tx.update(settings).set({ value: merged, updatedAt: sql`now()`, updatedBy: actor }).where(eq(settings.id, 1));
    return merged;
  });
}

// ── Runs ────────────────────────────────────────────────────────────────────

export async function startRun(db: Db, input: { trigger: 'schedule' | 'manual' | 'startup'; mode: 'full' | 'discovery' | 'evaluation' | 'applications' | 'links' }): Promise<string> {
  const [row] = await db.insert(agentRuns).values({ trigger: input.trigger, mode: input.mode }).returning({ id: agentRuns.id });
  const id = row!.id;
  await emitEvent(db, {
    runId: id,
    actor: 'system',
    action: 'RUN_STARTED',
    result: 'ok',
    summary: `Run started (${input.mode}, ${input.trigger})`,
  });
  return id;
}

export async function finishRun(db: Db, id: string, input: { status: 'completed' | 'failed' | 'cancelled'; error?: string }): Promise<void> {
  const rows = await db
    .update(agentRuns)
    .set({ status: input.status, error: input.error ?? null, completedAt: sql`now()` })
    .where(and(eq(agentRuns.id, id), eq(agentRuns.status, 'running')))
    .returning({ id: agentRuns.id });
  if (rows.length === 0) return;
  const action = input.status === 'completed' ? 'RUN_COMPLETED' : input.status === 'failed' ? 'RUN_FAILED' : 'RUN_CANCELLED';
  await emitEvent(db, {
    runId: id,
    actor: 'system',
    action,
    result: input.status === 'completed' ? 'ok' : input.status === 'failed' ? 'error' : 'skipped',
    summary: `Run ${input.status}${input.error ? `: ${input.error}` : ''}`,
  });
}

/** Atomically add `delta[k]` to counters[k] (missing keys start at 0). */
export async function bumpRunCounters(db: Db, id: string, delta: Record<string, number>): Promise<void> {
  if (Object.keys(delta).length === 0) return;
  await db.execute(sql`
    UPDATE agent_runs
    SET counters = counters || (
      SELECT jsonb_object_agg(e.key, to_jsonb(coalesce((agent_runs.counters ->> e.key)::numeric, 0) + e.value::numeric))
      FROM jsonb_each_text(${JSON.stringify(delta)}::jsonb) AS e
    )
    WHERE id = ${id}
  `);
}

// ── Human tasks ─────────────────────────────────────────────────────────────

export type NewHumanTask = Omit<typeof humanTasks.$inferInsert, 'id' | 'status' | 'resolution' | 'resolvedBy' | 'resolvedAt' | 'createdAt'>;

/** Create a task; with `dedupeKey`, returns the existing OPEN task's id if one exists.
 *  A resolved task with the same key does not block a new one (the cause recurred). */
export async function createHumanTask(db: Db, task: NewHumanTask): Promise<string> {
  const rows = await db
    .insert(humanTasks)
    .values(task)
    .onConflictDoNothing({ target: humanTasks.dedupeKey, where: sql`status = 'open' AND dedupe_key IS NOT NULL` })
    .returning({ id: humanTasks.id });
  if (rows[0]) return rows[0].id;
  if (!task.dedupeKey) throw new Error('createHumanTask: insert returned no row');
  const [existing] = await db
    .select({ id: humanTasks.id })
    .from(humanTasks)
    .where(and(eq(humanTasks.dedupeKey, task.dedupeKey), eq(humanTasks.status, 'open')));
  return existing!.id;
}

/** Resolve an open task. Returns false if it was not open (already resolved / unknown). */
export async function resolveHumanTask(
  db: Db,
  id: string,
  input: { resolution: Record<string, unknown>; by: string; status: 'done' | 'skipped' },
): Promise<boolean> {
  const rows = await db
    .update(humanTasks)
    .set({ status: input.status, resolution: input.resolution, resolvedBy: input.by, resolvedAt: sql`now()` })
    .where(and(eq(humanTasks.id, id), eq(humanTasks.status, 'open')))
    .returning({ id: humanTasks.id, jobId: humanTasks.jobId, applicationId: humanTasks.applicationId, type: humanTasks.type });
  const row = rows[0];
  if (!row) return false;
  await emitEvent(db, {
    jobId: row.jobId,
    applicationId: row.applicationId,
    actor: input.by.startsWith('human:') || input.by === 'system' || input.by.startsWith('stage:') ? (input.by as Actor) : (`human:${input.by}` as Actor),
    action: 'HUMAN_TASK_RESOLVED',
    result: 'ok',
    summary: `Task ${row.type} ${input.status}`,
    evidence: { taskId: id, resolution: input.resolution },
  });
  return true;
}
