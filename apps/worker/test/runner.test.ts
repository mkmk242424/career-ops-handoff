import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimJobs, schema, startRun, transitionJob, updateSettings, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { DeferError, type RowStage } from '../src/stage.ts';
import { claimRequestedRun, executeRun, failOrphanedRuns, runRowStage, schedulerStep } from '../src/runner.ts';
import { LINK_SOURCE_ID } from '../src/stages/link-intake.ts';
import { addSource, insertJob, makeCtx, makeDeps } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
});
afterEach(() => close());

const get = async (id: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0]!;

function stage(process: RowStage<'jobs'>['process'], over: Partial<RowStage<'jobs'>> = {}): RowStage<'jobs'> {
  return { name: 'test', table: 'jobs', input: 'DISCOVERED', batchSize: 5, leaseMs: 60_000, maxAttempts: 3, enabled: () => true, process, ...over };
}

/** Stand-in for link-open: DISCOVERED -> SHORTLISTED. */
const shortlist = stage(
  async (row, ctx) => {
    await transitionJob(ctx.db, { jobId: row.id, from: 'DISCOVERED', to: 'SHORTLISTED', actor: 'system', summary: 'read' });
  },
  { name: 'shortlist' },
);

describe('runRowStage', () => {
  it('retries a failing row, then FAILED with a human task', async () => {
    const j = await insertJob(db);
    const s = stage(async () => {
      throw new Error('boom');
    });
    const ctx = makeCtx(db);
    for (let i = 0; i < 3; i++) expect(await runRowStage(s as never, ctx, { baseDelayMs: 0 })).toBe(1);
    const row = await get(j.id);
    expect(row).toMatchObject({ status: 'FAILED', reasonCode: 'MAX_ATTEMPTS' });
    const tasks = await db.select().from(schema.humanTasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ type: 'FAILURE', jobId: j.id });
    expect(await runRowStage(s as never, ctx, { baseDelayMs: 0 })).toBe(0);
  });

  it('applies backoff between attempts', async () => {
    const j = await insertJob(db);
    const s = stage(async () => {
      throw new Error('boom');
    });
    await runRowStage(s as never, makeCtx(db), { baseDelayMs: 60_000 });
    expect((await get(j.id)).status).toBe('DISCOVERED');
    expect(await runRowStage(s as never, makeCtx(db), { baseDelayMs: 60_000 })).toBe(0); // not due yet
  });

  it('DeferError releases the lease without burning an attempt', async () => {
    const j = await insertJob(db);
    const s = stage(async () => {
      throw new DeferError('budget', 3_600_000);
    });
    await runRowStage(s as never, makeCtx(db));
    const row = await get(j.id);
    expect(row.leaseOwner).toBeNull();
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe('budget');
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
  });

  it('crash-resume: an expired lease is re-claimed and processed by another worker', async () => {
    const j = await insertJob(db);
    const claimed = await claimJobs(db, { status: 'DISCOVERED', owner: 'workerA:test', limit: 5, leaseMs: 30 });
    expect(claimed).toHaveLength(1);
    // Worker A is "dead" but its lease is still valid: B must not touch the row.
    const seen: string[] = [];
    const s = stage(async (row, ctx) => {
      seen.push(`${ctx.owner}:${row.id}`);
      await transitionJob(ctx.db, { jobId: row.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'system', summary: 'ok' });
    });
    expect(await runRowStage(s as never, makeCtx(db, { owner: 'workerB' }))).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(await runRowStage(s as never, makeCtx(db, { owner: 'workerB' }))).toBe(1);
    expect(seen).toEqual([`workerB:test:${j.id}`]);
    expect((await get(j.id)).status).toBe('NORMALIZED');
  });

  it('a jobId filter claims only the requested job', async () => {
    const a = await insertJob(db);
    const b = await insertJob(db);
    const claimed = await claimJobs(db, { status: 'DISCOVERED', owner: 'focus', limit: 10, leaseMs: 60_000, jobId: a.id });
    expect(claimed.map((j) => j.id)).toEqual([a.id]);
    expect((await get(b.id)).leaseOwner).toBeNull();
  });
});

describe('links run mode', () => {
  it('drains link-open and application stages only, focused on one job, with a run-scoped settings override', async () => {
    await addSource(db, 'links', { id: LINK_SOURCE_ID, kind: 'manual', name: 'Pasted links', config: { slug: 'links', company: 'links' } });
    const a = await insertJob(db, { sourceId: LINK_SOURCE_ID, company: 'A', title: 'A' });
    const b = await insertJob(db, { sourceId: LINK_SOURCE_ID, company: 'B', title: 'B' });
    const seen: string[] = [];
    const linkOpen = stage(
      async (row, ctx) => {
        seen.push(row.id);
        await transitionJob(ctx.db, { jobId: row.id, from: 'DISCOVERED', to: 'SHORTLISTED', actor: 'system', summary: 'read' });
      },
      { name: 'link-open', enabled: (s) => s.stages.applications },
    );
    const normalize = stage(async () => {
      throw new Error('normalize must not run in links mode');
    }, { name: 'normalize' });
    const deps = makeDeps(db, {
      rowStages: [linkOpen as never, normalize as never],
      focusJobId: a.id,
      settingsOverride: (s) => ({ ...s, stages: { ...s.stages, applications: true } }),
    });
    const runId = await startRun(db, { trigger: 'manual', mode: 'links' });
    expect(await executeRun(deps, { id: runId, mode: 'links' })).toBe('completed');
    expect(seen).toEqual([a.id]);
    expect((await get(a.id)).status).toBe('SHORTLISTED');
    expect((await get(b.id)).status).toBe('DISCOVERED');
  });
});

describe('scheduler', () => {
  it('executes a requested run end to end: tick stages create rows, row stages drain them', async () => {
    const intake = {
      name: 'intake',
      enabled: () => true,
      async tick() {
        await insertJob(db);
        await insertJob(db);
        return { counters: { links_new: 2 } };
      },
    };
    const deps = makeDeps(db, { tickStages: [intake], rowStages: [shortlist as never] });
    const [req] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'requested' }).returning();
    expect(await schedulerStep(deps)).toBe('ran');
    const run = (await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, req!.id)))[0]!;
    expect(run.status).toBe('completed');
    expect(run.counters).toMatchObject({ links_new: 2, shortlist_processed: 2 });
    const jobs = await db.select().from(schema.jobs);
    expect(jobs.map((j) => j.status)).toEqual(['SHORTLISTED', 'SHORTLISTED']);
    expect(await schedulerStep(deps)).toBe('idle');
  });

  it('does nothing while paused', async () => {
    const { updateSettings } = await import('@career-ops/db');
    await updateSettings(db, { paused: true }, 'test');
    await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'requested' });
    expect(await schedulerStep(makeDeps(db))).toBe('idle');
    expect(await claimRequestedRun(db)).not.toBeNull(); // still waiting
  });

  it('drains rows between runs (human overrides) without a run', async () => {
    await insertJob(db);
    const deps = makeDeps(db, { rowStages: [shortlist as never] });
    expect(await schedulerStep(deps)).toBe('drained');
  });

  it('a user cancellation stops the run and finishes it as cancelled', async () => {
    const [req] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'requested' }).returning();
    const deps = makeDeps(db, {
      tickStages: [
        {
          name: 'slow',
          enabled: () => true,
          async tick(ctx) {
            await db.update(schema.agentRuns).set({ status: 'cancelling' }).where(eq(schema.agentRuns.id, req!.id));
            await new Promise((r) => setTimeout(r, 2300)); // poll interval is 2s
            expect(ctx.signal.aborted).toBe(true);
            return {};
          },
        },
      ],
    });
    await schedulerStep(deps);
    const run = (await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, req!.id)))[0]!;
    expect(run.status).toBe('cancelled');
  });
});

const getRun = async (id: string) => (await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0]!;
const ago = (ms: number) => new Date(Date.now() - ms);

describe('orphaned runs and heartbeat', () => {
  it('fails only runs whose heartbeat is stale; a live daemon run survives', async () => {
    const mk = async (over: Partial<typeof schema.agentRuns.$inferInsert>) =>
      (await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'running', ...over }).returning())[0]!;
    const live = await mk({ startedAt: ago(10 * 60_000), heartbeatAt: ago(5_000), workerId: 'daemon' });
    const dead = await mk({ startedAt: ago(10 * 60_000), heartbeatAt: ago(5 * 60_000), workerId: 'gone' });
    const noBeatOld = await mk({ startedAt: ago(5 * 60_000) });
    const noBeatNew = await mk({ startedAt: ago(5_000) });
    const cancelling = await mk({ status: 'cancelling', startedAt: ago(10 * 60_000), heartbeatAt: ago(5 * 60_000) });
    const requested = await mk({ status: 'requested', startedAt: ago(10 * 60_000) });

    expect(await failOrphanedRuns(db)).toBe(3);
    expect((await getRun(live.id)).status).toBe('running');
    expect((await getRun(noBeatNew.id)).status).toBe('running');
    expect((await getRun(requested.id)).status).toBe('requested');
    expect(await getRun(dead.id)).toMatchObject({ status: 'failed', error: 'worker restarted before run finished' });
    expect((await getRun(noBeatOld.id)).status).toBe('failed');
    expect((await getRun(cancelling.id)).status).toBe('cancelled');
    expect(await failOrphanedRuns(db)).toBe(0);
  });

  it('executeRun records worker_id and keeps refreshing heartbeat_at', async () => {
    const [req] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'requested' }).returning();
    const run = (await claimRequestedRun(db, 'w-1'))!;
    expect(run.id).toBe(req!.id);
    expect(await getRun(run.id)).toMatchObject({ workerId: 'w-1' });
    // force an old heartbeat, then let a running executeRun refresh it
    await db.update(schema.agentRuns).set({ heartbeatAt: ago(10 * 60_000) }).where(eq(schema.agentRuns.id, run.id));
    let seen: Date | null = null;
    const deps = makeDeps(db, {
      workerId: 'w-1',
      heartbeatMs: 30,
      tickStages: [
        {
          name: 'slow',
          enabled: () => true,
          async tick() {
            await new Promise((r) => setTimeout(r, 200));
            seen = (await getRun(run.id)).heartbeatAt;
            return {};
          },
        },
      ],
    });
    expect(await executeRun(deps, run)).toBe('completed');
    expect(seen).not.toBeNull();
    expect(Date.now() - seen!.getTime()).toBeLessThan(5_000);
    expect(await getRun(run.id)).toMatchObject({ workerId: 'w-1', status: 'completed' });
  });

  it('a stale run is reaped by the next scheduler step, a fresh one is left alone', async () => {
    const [stale] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'running', startedAt: ago(10 * 60_000) }).returning();
    const [fresh] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'running', heartbeatAt: ago(1000) }).returning();
    await schedulerStep(makeDeps(db));
    expect((await getRun(stale!.id)).status).toBe('failed');
    expect((await getRun(fresh!.id)).status).toBe('running');
  });
});

describe('pause mid-run and poison rows', () => {
  it('Pause stops a run between rows: the current row finishes, the run ends cancelled with error paused', async () => {
    for (let i = 0; i < 3; i++) await insertJob(db);
    const seen: string[] = [];
    const s = stage(
      async (row, ctx) => {
        seen.push(row.id);
        await transitionJob(ctx.db, { jobId: row.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'system', summary: 'ok' });
        await updateSettings(ctx.db, { paused: true }, 'test'); // user hits Pause while the first row is processing
      },
      { name: 'normalize', batchSize: 5 },
    );
    const [req] = await db.insert(schema.agentRuns).values({ trigger: 'manual', mode: 'full', status: 'requested' }).returning();
    const run = (await claimRequestedRun(db, 'w'))!;
    expect(run.id).toBe(req!.id);
    expect(await executeRun(makeDeps(db, { rowStages: [s as never] }), run)).toBe('cancelled');
    expect(seen).toHaveLength(1);
    expect(await getRun(run.id)).toMatchObject({ status: 'cancelled', error: 'paused' });
    const rows = await db.select().from(schema.jobs);
    expect(rows.filter((r) => r.status === 'DISCOVERED')).toHaveLength(2);
    // remaining rows were released, not stuck behind a lease or charged an attempt
    for (const r of rows.filter((r) => r.status === 'DISCOVERED')) expect(r).toMatchObject({ leaseOwner: null, attempts: 0 });
  });

  it('runRowStage fails crash-looping rows (claimed too often) instead of claiming them again', async () => {
    const j = await insertJob(db, { attempts: 10 });
    let ran = 0;
    const s = stage(async () => {
      ran++;
    });
    expect(await runRowStage(s as never, makeCtx(db))).toBe(0);
    expect(ran).toBe(0);
    expect(await get(j.id)).toMatchObject({ status: 'FAILED', reasonCode: 'MAX_ATTEMPTS' });
    expect(await db.select().from(schema.humanTasks)).toHaveLength(1);
  });
});
