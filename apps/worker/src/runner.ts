import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AgentSettings } from '@career-ops/core';
import {
  bumpRunCounters,
  claimApplications,
  claimJobs,
  deferLease,
  emitEvent,
  expireStaleSubmissions,
  failAttempt,
  failPoisonRows,
  finishRun,
  getSettings,
  releaseLease,
  schema,
  startRun,
  type Application,
  type Db,
  type Job,
} from '@career-ops/db';
import type { LlmClient } from '@career-ops/llm';
import { DeferError, type RowStage, type StageContext, type TickStage } from './stage.ts';
import type { Logger } from './log.ts';

const { agentRuns } = schema;

export type RunMode = 'full' | 'discovery' | 'evaluation' | 'applications' | 'links';

export interface RunnerDeps {
  db: Db;
  workerId: string;
  rootDir: string;
  llm: LlmClient;
  logger: Logger;
  tickStages: TickStage[];
  rowStages: RowStage<'jobs' | 'applications'>[];
  /** Application tick stages (planner, NEEDS_INPUT resolver): run in full/applications runs AND between runs. */
  applicationTickStages?: TickStage[];
  /** Tick stages run at the end of every run (all modes), e.g. the applications.md export. */
  finalStages?: TickStage[];
  /** Process-level shutdown signal (SIGINT). */
  signal: AbortSignal;
  /** Delay-overrides for tests. */
  baseDelayMs?: number;
  /** Heartbeat refresh interval (default 15s). */
  heartbeatMs?: number;
  /**
   * Claim only this job and its application (the one-URL `apply:url` command). The planner/resolver ticks are
   * filtered separately by the CLI; this keeps the row drain from touching any other posting.
   */
  focusJobId?: string;
  /** Process-only settings adjustment, never persisted. The CLI turns `stages.applications` on for its own run. */
  settingsOverride?: (settings: AgentSettings) => AgentSettings;
}

const effectiveSettings = (deps: RunnerDeps, settings: AgentSettings): AgentSettings =>
  deps.settingsOverride ? deps.settingsOverride(settings) : settings;

function makeCtx(deps: RunnerDeps, settings: AgentSettings, runId: string | null, signal: AbortSignal, owner = deps.workerId): StageContext {
  return {
    db: deps.db,
    settings,
    owner,
    runId,
    rootDir: deps.rootDir,
    llm: deps.llm,
    log: (msg, fields) => deps.logger.info(msg, { runId, ...fields }),
    signal,
  };
}

// ── Row stages ──────────────────────────────────────────────────────────────

/**
 * Claim one batch for `stage` and process it sequentially (concurrency 1). `ctx.owner` is the worker id;
 * rows are leased to `${workerId}:${stage.name}`. Returns the number of rows processed (success or
 * failure). A row whose lease expired (crashed worker) is simply claimed again by the normal claim query.
 */
export async function runRowStage(
  stage: RowStage<'jobs' | 'applications'>,
  ctx: StageContext,
  opts: { baseDelayMs?: number; shouldStop?: () => Promise<boolean>; focusJobId?: string } = {},
): Promise<number> {
  if (!stage.enabled(ctx.settings) || ctx.signal.aborted) return 0;
  const owner = `${ctx.owner}:${stage.name}`;
  // Crash-loop guard: rows claimed too many times without ever completing become FAILED + a human task.
  // A focused one-job run leaves other rows alone.
  if (!opts.focusJobId) {
    const poisoned = await failPoisonRows(ctx.db, stage.table, stage.input as never);
    if (poisoned > 0) ctx.log(`${stage.name}: failed crash-looping rows`, { count: poisoned });
  }
  const rows: Array<Job | Application> =
    stage.table === 'jobs'
      ? await claimJobs(ctx.db, { status: stage.input as never, owner, limit: stage.batchSize, leaseMs: stage.leaseMs, source: stage.source, jobId: opts.focusJobId })
      : await claimApplications(ctx.db, { status: stage.input as never, owner, limit: stage.batchSize, leaseMs: stage.leaseMs, jobId: opts.focusJobId });
  const stageCtx: StageContext = { ...ctx, owner };
  const table = stage.table;

  let processed = 0;
  let stop = false;
  const handle = async (row: Job | Application): Promise<void> => {
    try {
      await (stage as RowStage<'jobs'>).process(row as Job, stageCtx);
    } catch (err) {
      if (err instanceof DeferError) {
        await deferLease(ctx.db, table, row.id, owner, err.message, err.delayMs);
        ctx.log(`${stage.name}: deferred`, { id: row.id, delayMs: err.delayMs, reason: err.message });
      } else if (err instanceof Error && err.name === 'ConcurrentTransitionError') {
        // Someone else (human override, expiry) moved the row; nothing left to do for this lease.
        await releaseLease(ctx.db, table, row.id, owner);
        ctx.log(`${stage.name}: row changed concurrently`, { id: row.id, error: err.message });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        const result = await failAttempt(ctx.db, table, row.id, owner, message, {
          maxAttempts: stage.maxAttempts,
          baseDelayMs: opts.baseDelayMs,
        });
        ctx.log(`${stage.name}: failed (${result})`, { id: row.id, error: message });
      }
    }
    processed++;
  };
  // `concurrency` lanes pull rows from the claimed batch (single-threaded JS: `next++` is safe).
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < rows.length) {
      const row = rows[next++]!;
      if (!stop && opts.shouldStop && !ctx.signal.aborted) stop = await opts.shouldStop();
      if (ctx.signal.aborted || stop) {
        await releaseLease(ctx.db, table, row.id, owner);
        continue;
      }
      await handle(row);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(stage.concurrency ?? 1, rows.length)) }, lane));
  return processed;
}

// ── Run orchestration ───────────────────────────────────────────────────────

/** Atomically move the oldest 'requested' run to 'running'. */
export async function claimRequestedRun(db: Db, workerId?: string): Promise<{ id: string; mode: RunMode } | null> {
  const res = await db.execute<{ id: string; mode: string }>(sql`
    UPDATE agent_runs SET status = 'running', started_at = now(), worker_id = ${workerId ?? null}, heartbeat_at = now()
    WHERE id = (SELECT id FROM agent_runs WHERE status = 'requested' ORDER BY started_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, mode
  `);
  const rows = (Array.isArray(res) ? res : ((res as unknown as { rows: unknown[] }).rows ?? [])) as Array<{ id: string; mode: string }>;
  const row = rows[0];
  if (!row) return null;
  await emitEvent(db, { runId: row.id, actor: 'system', action: 'RUN_STARTED', result: 'ok', summary: `Run started (${row.mode}, manual)` });
  return { id: row.id, mode: row.mode as RunMode };
}

async function lastRunStartedAt(db: Db): Promise<Date | null> {
  const [row] = await db.select({ at: sql<Date | null>`max(${agentRuns.startedAt})` }).from(agentRuns);
  return row?.at ? new Date(row.at) : null;
}

/** Tick stages also run between drain rounds (see drainInternal). */
const BETWEEN_ROUNDS = ['link-intake', 'application-planner'] as const;

/**
 * Drain every enabled row stage until nothing is claimable (or aborted). Settings are re-read each round so
 * Pause takes effect mid-run: the current row finishes, the rest are released, and `paused` is reported.
 */
async function drainInternal(
  deps: RunnerDeps,
  runId: string | null,
  signal: AbortSignal,
  only?: (s: RowStage<'jobs' | 'applications'>) => boolean,
  betweenRounds = !only,
): Promise<{ total: number; paused: boolean }> {
  let total = 0;
  const shouldStop = async () => (await getSettings(deps.db)).paused;
  for (;;) {
    let round = 0;
    for (const stage of deps.rowStages) {
      if (only && !only(stage)) continue;
      if (signal.aborted) return { total, paused: false };
      const raw = await getSettings(deps.db);
      if (raw.paused) return { total, paused: true };
      const ctx = makeCtx(deps, effectiveSettings(deps, raw), runId, signal);
      const n = await runRowStage(stage, ctx, { baseDelayMs: deps.baseDelayMs, shouldStop, focusJobId: deps.focusJobId });
      round += n;
      if (runId && n > 0) await bumpRunCounters(deps.db, runId, { [`${stage.name}_processed`]: n });
    }
    total += round;
    if (signal.aborted) return { total, paused: false };
    if (round === 0) return { total, paused: false };
    // With a large queue one drain lasts hours: pick up links pasted meanwhile and create applications for jobs read
    // meanwhile (cheap file / DB work), so they move on during the drain instead of after it. Links mode needs the
    // planner between rounds too (link-open -> SHORTLISTED -> application row).
    if (betweenRounds) {
      const current = effectiveSettings(deps, await getSettings(deps.db));
      for (const name of BETWEEN_ROUNDS) {
        const stage = (deps.applicationTickStages ?? []).find((s) => s.name === name);
        if (!stage || !stage.enabled(current)) continue;
        try {
          await stage.tick(makeCtx(deps, current, runId, signal));
        } catch (err) {
          deps.logger.error(`${name} during drain failed`, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    if ((await getSettings(deps.db)).paused) return { total, paused: true };
  }
}

export async function drainRowStages(
  deps: RunnerDeps,
  _settings: AgentSettings,
  runId: string | null,
  signal: AbortSignal,
  only?: (s: RowStage<'jobs' | 'applications'>) => boolean,
  betweenRounds = !only,
): Promise<number> {
  return (await drainInternal(deps, runId, signal, only, betweenRounds)).total;
}

/** Execute one run end to end and finish it. Never throws. */
export async function executeRun(deps: RunnerDeps, run: { id: string; mode: RunMode }): Promise<'completed' | 'failed' | 'cancelled'> {
  const { db, logger } = deps;
  const runAbort = new AbortController();
  const onShutdown = () => runAbort.abort();
  deps.signal.addEventListener('abort', onShutdown);
  let cancelledByUser = false;
  const poll = setInterval(async () => {
    try {
      const [r] = await db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, run.id));
      if (r?.status === 'cancelling') {
        cancelledByUser = true;
        runAbort.abort();
      }
    } catch {
      // transient DB error: next poll
    }
  }, 2000);
  poll.unref?.();
  // Liveness signal for orphan detection: a crashed worker stops refreshing it.
  const beat = async () => {
    try {
      await db.update(agentRuns).set({ workerId: deps.workerId, heartbeatAt: sql`now()` }).where(eq(agentRuns.id, run.id));
    } catch {
      // transient DB error: next beat
    }
  };
  await beat();
  const heartbeat = setInterval(beat, deps.heartbeatMs ?? 15_000);
  heartbeat.unref?.();
  let pausedStop = false;

  try {
    const rawSettings = await getSettings(db);
    const settings = effectiveSettings(deps, rawSettings);
    const ctx = makeCtx(deps, settings, run.id, runAbort.signal);
    logger.info('run started', { runId: run.id, mode: run.mode });

    // full: search ticks + application ticks (link intake, planner, ...); discovery: search ticks only;
    // applications: application ticks only; links: application ticks only, then link-open + application stages;
    // evaluation: none (just drains triage / evaluate).
    const ticks =
      run.mode === 'full'
        ? [...deps.tickStages, ...(deps.applicationTickStages ?? [])]
        : run.mode === 'discovery'
          ? deps.tickStages
          : run.mode === 'applications' || run.mode === 'links'
            ? (deps.applicationTickStages ?? [])
            : [];
    {
      for (const stage of ticks) {
        if (runAbort.signal.aborted) break;
        if ((await getSettings(db)).paused) {
          pausedStop = true;
          break;
        }
        if (!stage.enabled(settings)) continue;
        const { counters } = await stage.tick(ctx);
        if (counters) await bumpRunCounters(db, run.id, counters);
        logger.info(`tick stage ${stage.name} done`, { runId: run.id, ...counters });
      }
    }
    if (!runAbort.signal.aborted && !pausedStop) {
      const only =
        run.mode === 'discovery'
          ? (s: RowStage<'jobs' | 'applications'>) => s.name.startsWith('normalize')
          : run.mode === 'applications'
            ? (s: RowStage<'jobs' | 'applications'>) => s.table === 'applications'
            : run.mode === 'links'
              ? (s: RowStage<'jobs' | 'applications'>) => s.name === 'link-open' || s.table === 'applications'
              : undefined;
      const r = await drainInternal(deps, run.id, runAbort.signal, only, run.mode === 'links' || only === undefined);
      pausedStop = r.paused;
    }
    // Final stages (task cleanup) run for every mode, even after a pause. Skipped on shutdown.
    if (!runAbort.signal.aborted) {
      for (const stage of deps.finalStages ?? []) {
        if (!stage.enabled(settings)) continue;
        try {
          const { counters } = await stage.tick(ctx);
          if (counters) await bumpRunCounters(db, run.id, counters);
          logger.info(`final stage ${stage.name} done`, { runId: run.id, ...counters });
        } catch (err) {
          logger.error(`final stage ${stage.name} failed`, { runId: run.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    if (pausedStop && !runAbort.signal.aborted) {
      await finishRun(db, run.id, { status: 'cancelled', error: 'paused' });
      return 'cancelled';
    }

    if (runAbort.signal.aborted) {
      if (cancelledByUser) {
        // finishRun only closes 'running' runs; the dashboard parked it at 'cancelling'.
        await db.update(agentRuns).set({ status: 'running' }).where(eq(agentRuns.id, run.id));
      }
      await finishRun(db, run.id, { status: 'cancelled', error: cancelledByUser ? undefined : 'worker shutdown' });
      return 'cancelled';
    }
    await finishRun(db, run.id, { status: 'completed' });
    return 'completed';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('run failed', { runId: run.id, error: message });
    await db.update(agentRuns).set({ status: 'running' }).where(eq(agentRuns.id, run.id)).catch(() => undefined);
    await finishRun(db, run.id, { status: 'failed', error: message });
    return 'failed';
  } finally {
    clearInterval(poll);
    clearInterval(heartbeat);
    deps.signal.removeEventListener('abort', onShutdown);
  }
}

/**
 * One scheduler iteration: honour pause, run the submission watchdog, execute a requested (or due scheduled)
 * run, otherwise drain row stages so human overrides keep flowing between runs.
 */
export async function schedulerStep(deps: RunnerDeps, now: Date = new Date()): Promise<'paused' | 'ran' | 'drained' | 'idle'> {
  const settings = await getSettings(deps.db);
  if (settings.paused) return 'idle';
  await expireStaleSubmissions(deps.db);

  await failOrphanedRuns(deps.db);
  let run = await claimRequestedRun(deps.db, deps.workerId);
  if (!run && settings.schedule.mode === 'interval') {
    const last = await lastRunStartedAt(deps.db);
    if (!last || now.getTime() - last.getTime() >= settings.schedule.intervalMinutes * 60_000) {
      run = { id: await startRun(deps.db, { trigger: 'schedule', mode: 'full' }), mode: 'full' };
    }
  }
  if (run) {
    await executeRun(deps, run);
    return 'ran';
  }
  // Between runs: application ticks (create applications for new shortlisted jobs, resume
  // applications whose questions the user just answered) so the user never waits for the next
  // scheduled run after answering in the inbox. Cheap DB queries; each stage checks enabled().
  for (const stage of deps.applicationTickStages ?? []) {
    if (deps.signal.aborted || !stage.enabled(settings)) continue;
    try {
      await stage.tick(makeCtx(deps, settings, null, deps.signal));
    } catch (err) {
      deps.logger.error(`idle tick ${stage.name} failed`, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const n = await drainRowStages(deps, settings, null, deps.signal);
  return n > 0 ? 'drained' : 'idle';
}

export const ORPHAN_STALE_MS = 60_000;

/**
 * Fail runs whose worker stopped heart-beating (crashed/killed). Only 'running'/'cancelling' runs whose
 * heartbeat (or, if never set, start time) is older than `staleMs` are touched, so a second `worker:once`
 * never kills a live daemon's run. Orphans that were being cancelled finish as 'cancelled'.
 */
export async function failOrphanedRuns(db: Db, staleMs: number = ORPHAN_STALE_MS): Promise<number> {
  const orphans = await db
    .select({ id: agentRuns.id, status: agentRuns.status })
    .from(agentRuns)
    .where(
      and(
        inArray(agentRuns.status, ['running', 'cancelling']),
        sql`coalesce(${agentRuns.heartbeatAt}, ${agentRuns.startedAt}) < now() - make_interval(secs => ${staleMs / 1000}::float8)`,
      ),
    );
  let n = 0;
  for (const o of orphans) {
    // finishRun only closes 'running' runs, so reopen a 'cancelling' one first.
    if (o.status === 'cancelling') {
      const r = await db.update(agentRuns).set({ status: 'running' }).where(and(eq(agentRuns.id, o.id), eq(agentRuns.status, 'cancelling'))).returning({ id: agentRuns.id });
      if (r.length === 0) continue;
      await finishRun(db, o.id, { status: 'cancelled', error: 'worker stopped before run finished' });
    } else {
      await finishRun(db, o.id, { status: 'failed', error: 'worker restarted before run finished' });
    }
    n++;
  }
  return n;
}

export async function schedulerLoop(deps: RunnerDeps, intervalMs = 10_000): Promise<void> {
  while (!deps.signal.aborted) {
    try {
      await schedulerStep(deps);
    } catch (err) {
      deps.logger.error('scheduler step failed', { error: err instanceof Error ? err.message : String(err) });
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, intervalMs);
      deps.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
}
