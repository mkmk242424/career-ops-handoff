import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { createTestDb } from '../src/testing.ts';
import {
  ConcurrentTransitionError,
  InvalidTransitionError,
  MissingReasonError,
  bumpRunCounters,
  claimApplications,
  claimJobs,
  createHumanTask,
  emitEvent,
  expireStaleSubmissions,
  failAttempt,
  failPoisonRows,
  finishRun,
  getSettings,
  releaseLease,
  resolveHumanTask,
  schema,
  startRun,
  transitionApplication,
  transitionJob,
  updateSettings,
  type Db,
} from '../src/index.ts';

const { jobs, applications, agentEvents, jobStatusHistory, applicationStatusHistory, humanTasks, jobSources, agentRuns } = schema;

let db: Db;
let close: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(jobSources).values({ id: 'src', kind: 'manual', name: 'src' });
});
afterAll(async () => {
  await close();
});

async function mkJob(over: Partial<typeof jobs.$inferInsert> = {}) {
  const n = ++seq;
  const [j] = await db
    .insert(jobs)
    .values({
      sourceId: 'src',
      sourceJobId: `j${n}`,
      company: 'Acme',
      title: 'Engineer',
      normalizedTitle: 'engineer',
      url: `https://x.test/${n}`,
      canonicalUrl: `https://x.test/${n}`,
      discoveryMethod: 'manual',
      fingerprint: `fp${n}`,
      descHash: `dh${n}`,
      ...over,
    })
    .returning();
  return j!;
}

async function mkApp(over: Partial<typeof applications.$inferInsert> = {}) {
  const j = await mkJob();
  const [a] = await db.insert(applications).values({ jobId: j.id, ats: 'greenhouse', ...over }).returning();
  return a!;
}

describe('migrations & events', () => {
  it('applies migrations (tables exist)', async () => {
    const r = await db.execute(sql`select count(*)::int as n from information_schema.tables where table_name in ('jobs','applications','agent_events')`);
    expect(((r as unknown as { rows: Array<{ n: number }> }).rows[0])!.n).toBe(3);
  });

  it('agent_events is append-only', async () => {
    const id = await emitEvent(db, { actor: 'system', action: 'ERROR', result: 'error', summary: 'x' });
    await expect(db.update(agentEvents).set({ summary: 'y' }).where(eq(agentEvents.id, id!))).rejects.toThrow();
    await expect(db.delete(agentEvents).where(eq(agentEvents.id, id!))).rejects.toThrow();
    const [row] = await db.select().from(agentEvents).where(eq(agentEvents.id, id!));
    expect(row!.summary).toBe('x');
  });

  it('emitEvent is idempotent per (action, key)', async () => {
    const e = { actor: 'system', action: 'SOURCE_SCANNED', result: 'ok', summary: 's', idempotencyKey: 'k1' } as const;
    const a = await emitEvent(db, e);
    const b = await emitEvent(db, e);
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    // same key, different action is distinct
    expect(await emitEvent(db, { ...e, action: 'SOURCE_ERROR' })).not.toBeNull();
    // no key -> never deduped
    expect(await emitEvent(db, { actor: 'system', action: 'ERROR', result: 'error', summary: 'n' })).not.toBeNull();
  });
});

describe('transitions', () => {
  it('transitionJob writes row, history and event atomically', async () => {
    const j = await mkJob({ attempts: 3, leaseOwner: 'w', leaseUntil: new Date(Date.now() + 60_000), lastError: 'old' });
    await transitionJob(db, { jobId: j.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'stage:normalize', summary: 'normalized', patch: { country: 'CA' } });
    const [after] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(after).toMatchObject({ status: 'NORMALIZED', country: 'CA', leaseOwner: null, leaseUntil: null, attempts: 0, lastError: null });
    const hist = await db.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, j.id));
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ fromStatus: 'DISCOVERED', toStatus: 'NORMALIZED', actor: 'stage:normalize' });
    const ev = await db.select().from(agentEvents).where(eq(agentEvents.jobId, j.id));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: 'STATUS_CHANGED', summary: 'normalized' });
  });

  it('invalid transition throws and writes nothing', async () => {
    const j = await mkJob();
    await expect(transitionJob(db, { jobId: j.id, from: 'DISCOVERED', to: 'EVALUATED', actor: 'system', summary: 's' })).rejects.toBeInstanceOf(InvalidTransitionError);
    const [after] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(after!.status).toBe('DISCOVERED');
    expect(await db.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, j.id))).toHaveLength(0);
    expect(await db.select().from(agentEvents).where(eq(agentEvents.jobId, j.id))).toHaveLength(0);
  });

  it('CAS conflict throws ConcurrentTransitionError and writes nothing', async () => {
    const j = await mkJob({ status: 'NORMALIZED' });
    await expect(transitionJob(db, { jobId: j.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'system', summary: 's' })).rejects.toBeInstanceOf(ConcurrentTransitionError);
    expect(await db.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, j.id))).toHaveLength(0);
    expect(await db.select().from(agentEvents).where(eq(agentEvents.jobId, j.id))).toHaveLength(0);
  });

  it('requires a reasonCode for reason-required targets', async () => {
    const j = await mkJob({ status: 'VERIFIED' });
    await expect(transitionJob(db, { jobId: j.id, from: 'VERIFIED', to: 'REJECTED', actor: 'system', summary: 's' })).rejects.toBeInstanceOf(MissingReasonError);
    await transitionJob(db, { jobId: j.id, from: 'VERIFIED', to: 'REJECTED', actor: 'system', summary: 's', reasonCode: 'TITLE_NEGATIVE', reasonDetail: 'intern' });
    const [after] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(after).toMatchObject({ status: 'REJECTED', reasonCode: 'TITLE_NEGATIVE', reasonDetail: 'intern' });
  });

  it('transitionApplication writes history + event with custom action', async () => {
    const a = await mkApp();
    await transitionApplication(db, { applicationId: a.id, from: 'PREPARING', to: 'DOCS_READY', actor: 'stage:docs', summary: 'docs', action: 'DOCUMENT_CREATED' });
    const [after] = await db.select().from(applications).where(eq(applications.id, a.id));
    expect(after!.status).toBe('DOCS_READY');
    expect(await db.select().from(applicationStatusHistory).where(eq(applicationStatusHistory.applicationId, a.id))).toHaveLength(1);
    const ev = await db.select().from(agentEvents).where(eq(agentEvents.applicationId, a.id));
    expect(ev[0]).toMatchObject({ action: 'DOCUMENT_CREATED', jobId: a.jobId });
    await expect(
      transitionApplication(db, { applicationId: a.id, from: 'PREPARING', to: 'DOCS_READY', actor: 'system', summary: 's' }),
    ).rejects.toBeInstanceOf(ConcurrentTransitionError);
    await expect(
      transitionApplication(db, { applicationId: a.id, from: 'DOCS_READY', to: 'SUBMITTED', actor: 'system', summary: 's' }),
    ).rejects.toBeInstanceOf(InvalidTransitionError);
  });
});

describe('queue', () => {
  it('never claims more than limit, and skips crash-looping rows (attempts >= max)', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await mkJob({ status: 'NORMALIZED' })).id);
    const poison = await mkJob({ status: 'NORMALIZED', attempts: 10 });
    ids.push(poison.id);
    const got = await claimJobs(db, { status: 'NORMALIZED', owner: 'w', limit: 3, leaseMs: 60_000 });
    expect(got).toHaveLength(3);
    expect(got.find((g) => g.id === poison.id)).toBeUndefined();
    const custom = await mkJob({ status: 'NORMALIZED', attempts: 2 });
    ids.push(custom.id);
    await db.update(jobs).set({ leaseUntil: new Date(Date.now() - 1000) }).where(inArray(jobs.id, ids));
    const rest = await claimJobs(db, { status: 'NORMALIZED', owner: 'w', limit: 50, leaseMs: 60_000, maxAttempts: 2 });
    expect(rest.map((r) => r.id)).not.toContain(custom.id); // attempts 2 >= maxAttempts 2
    expect(rest.map((r) => r.id)).not.toContain(poison.id);
    await db.delete(jobs).where(inArray(jobs.id, ids));
  });

  it('failPoisonRows moves crash-looped rows to FAILED (MAX_ATTEMPTS) with a human task', async () => {
    const poison = await mkJob({ status: 'VERIFIED', attempts: 10 });
    const live = await mkJob({ status: 'VERIFIED', attempts: 10, leaseOwner: 'x', leaseUntil: new Date(Date.now() + 60_000) });
    const fresh = await mkJob({ status: 'VERIFIED', attempts: 1 });
    expect(await failPoisonRows(db, 'jobs', 'VERIFIED', 10)).toBe(1);
    const [p] = await db.select().from(jobs).where(eq(jobs.id, poison.id));
    expect(p).toMatchObject({ status: 'FAILED', reasonCode: 'MAX_ATTEMPTS' });
    expect((await db.select().from(jobs).where(eq(jobs.id, live.id)))[0]!.status).toBe('VERIFIED');
    expect((await db.select().from(jobs).where(eq(jobs.id, fresh.id)))[0]!.status).toBe('VERIFIED');
    expect(await db.select().from(humanTasks).where(eq(humanTasks.jobId, poison.id))).toHaveLength(1);
    expect(await failPoisonRows(db, 'jobs', 'VERIFIED', 10)).toBe(0);
    await db.update(jobs).set({ status: 'ARCHIVED' }).where(inArray(jobs.id, [poison.id, live.id, fresh.id]));
  });

  it('a source filter claims only that source (only) or everything else (except)', async () => {
    await db.insert(jobSources).values({ id: 'manual:links', kind: 'manual', name: 'links' }).onConflictDoNothing();
    const pasted = await mkJob({ status: 'EVALUATED', sourceId: 'manual:links' });
    const found = await mkJob({ status: 'EVALUATED' });
    const others = await claimJobs(db, { status: 'EVALUATED', owner: 'n', limit: 10, leaseMs: 60_000, source: { except: 'manual:links' } });
    expect(others.map((r) => r.id)).toEqual([found.id]);
    const links = await claimJobs(db, { status: 'EVALUATED', owner: 'l', limit: 10, leaseMs: 60_000, source: { only: 'manual:links' } });
    expect(links.map((r) => r.id)).toEqual([pasted.id]);
    await expect(claimApplications(db, { status: 'PREPARING', owner: 'x', limit: 1, leaseMs: 1, source: { only: 'manual:links' } })).rejects.toThrow(/jobs only/);
    await db.update(jobs).set({ status: 'ARCHIVED', leaseOwner: null, leaseUntil: null }).where(inArray(jobs.id, [pasted.id, found.id]));
  });

  it('parallel claimers never share a row', async () => {
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await mkJob({ status: 'TRIAGED' })).id);
    const results = await Promise.all([
      claimJobs(db, { status: 'TRIAGED', owner: 'a', limit: 6, leaseMs: 60_000 }),
      claimJobs(db, { status: 'TRIAGED', owner: 'b', limit: 6, leaseMs: 60_000 }),
      claimJobs(db, { status: 'TRIAGED', owner: 'c', limit: 6, leaseMs: 60_000 }),
    ]);
    const claimed = results.flat().map((r) => r.id);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed.length).toBe(10);
    for (const r of results.flat()) expect(r.attempts).toBe(1);
    expect(ids.every((id) => claimed.includes(id))).toBe(true);
  });

  it('skips live leases, re-claims expired ones, respects next_attempt_at', async () => {
    const live = await mkJob({ status: 'SHORTLISTED' });
    const expired = await mkJob({ status: 'SHORTLISTED', leaseOwner: 'dead', leaseUntil: new Date(Date.now() - 1000), attempts: 1 });
    const later = await mkJob({ status: 'SHORTLISTED', nextAttemptAt: new Date(Date.now() + 3_600_000) });
    await db.update(jobs).set({ leaseOwner: 'x', leaseUntil: new Date(Date.now() + 60_000) }).where(eq(jobs.id, live.id));
    const got = await claimJobs(db, { status: 'SHORTLISTED', owner: 'w', limit: 10, leaseMs: 1000 });
    expect(got.map((g) => g.id)).toEqual([expired.id]);
    expect(got[0]).toMatchObject({ leaseOwner: 'w', attempts: 2 });
    expect(got.find((g) => g.id === later.id)).toBeUndefined();
  });

  it('releaseLease only for the owner and refunds the attempt', async () => {
    const j = await mkJob({ status: 'VERIFIED' });
    const [c] = await claimJobs(db, { status: 'VERIFIED', owner: 'o', limit: 1, leaseMs: 60_000 });
    expect(c!.id).toBe(j.id);
    expect(await releaseLease(db, 'jobs', j.id, 'other')).toBe(false);
    expect(await releaseLease(db, 'jobs', j.id, 'o')).toBe(true);
    const [after] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(after).toMatchObject({ leaseOwner: null, leaseUntil: null, attempts: 0 });
  });

  it('failAttempt backs off, then FAILED + one FAILURE task', async () => {
    const j = await mkJob({ status: 'EVALUATED' });
    const opts = { maxAttempts: 2, baseDelayMs: 1000 };
    await claimJobs(db, { status: 'EVALUATED', owner: 'w', limit: 1, leaseMs: 60_000 });
    expect(await failAttempt(db, 'jobs', j.id, 'someone-else', 'boom', opts)).toBe('not_owner');
    const before = Date.now();
    expect(await failAttempt(db, 'jobs', j.id, 'w', 'boom1', opts)).toBe('retry');
    let [row] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(row).toMatchObject({ status: 'EVALUATED', leaseOwner: null, lastError: 'boom1', attempts: 1 });
    const delay = row!.nextAttemptAt.getTime() - before;
    expect(delay).toBeGreaterThan(500);
    expect(delay).toBeLessThan(5000);

    // not due yet
    expect(await claimJobs(db, { status: 'EVALUATED', owner: 'w', limit: 1, leaseMs: 60_000 })).toHaveLength(0);
    await db.update(jobs).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(jobs.id, j.id));
    expect(await claimJobs(db, { status: 'EVALUATED', owner: 'w', limit: 1, leaseMs: 60_000 })).toHaveLength(1);

    expect(await failAttempt(db, 'jobs', j.id, 'w', 'boom2', opts)).toBe('failed');
    [row] = await db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(row).toMatchObject({ status: 'FAILED', reasonCode: 'MAX_ATTEMPTS', lastError: 'boom2' });
    const tasks = await db.select().from(humanTasks).where(eq(humanTasks.dedupeKey, `failure:jobs:${j.id}`));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ type: 'FAILURE', jobId: j.id, status: 'open' });
  });

  it('failAttempt works for applications', async () => {
    const a = await mkApp({ status: 'FORM_INSPECTED' });
    await claimApplications(db, { status: 'FORM_INSPECTED', owner: 'w', limit: 1, leaseMs: 60_000 });
    expect(await failAttempt(db, 'applications', a.id, 'w', 'e', { maxAttempts: 1 })).toBe('failed');
    const [row] = await db.select().from(applications).where(eq(applications.id, a.id));
    expect(row).toMatchObject({ status: 'FAILED', lastError: 'e' });
    const t = await db.select().from(humanTasks).where(eq(humanTasks.dedupeKey, `failure:applications:${a.id}`));
    expect(t[0]).toMatchObject({ applicationId: a.id, jobId: a.jobId });
  });

  it('claimApplications refuses SUBMITTING', async () => {
    await expect(claimApplications(db, { status: 'SUBMITTING', owner: 'w', limit: 1, leaseMs: 1000 })).rejects.toThrow(/never auto-claimed/);
  });

  it('expireStaleSubmissions marks unconfirmed + opens a task, leaves live ones', async () => {
    const stale = await mkApp({ status: 'SUBMITTING', leaseOwner: 'sub', leaseUntil: new Date(Date.now() - 1000) });
    const live = await mkApp({ status: 'SUBMITTING', leaseOwner: 'sub', leaseUntil: new Date(Date.now() + 60_000) });
    expect(await expireStaleSubmissions(db)).toBe(1);
    expect(await expireStaleSubmissions(db)).toBe(0);
    const [s] = await db.select().from(applications).where(eq(applications.id, stale.id));
    const [l] = await db.select().from(applications).where(eq(applications.id, live.id));
    expect(s).toMatchObject({ status: 'SUBMISSION_UNCONFIRMED', leaseOwner: null });
    expect(l!.status).toBe('SUBMITTING');
    const t = await db.select().from(humanTasks).where(eq(humanTasks.applicationId, stale.id));
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: 'SUBMISSION_UNCONFIRMED' });
    const ev = await db.select().from(agentEvents).where(eq(agentEvents.applicationId, stale.id));
    expect(ev.map((e) => e.action)).toContain('SUBMISSION_UNCONFIRMED');
  });
});

describe('repos', () => {
  it('seeds, reads and deep-merges settings', async () => {
    const s = await getSettings(db);
    expect(s.paused).toBe(false);
    expect(s.submissions.boardAppliesPerDay).toBe(25);
    const u = await updateSettings(db, { paused: true, submissions: { boardAppliesPerDay: 10 } }, 'human:me');
    expect(u.paused).toBe(true);
    expect(u.submissions).toMatchObject({ boardAppliesPerDay: 10, maxPerDay: 5 });
    expect((await getSettings(db)).submissions.boardAppliesPerDay).toBe(10);
    await expect(updateSettings(db, { submissions: { boardAppliesPerDay: -1 } }, 'human:me')).rejects.toThrow();
    expect((await getSettings(db)).submissions.boardAppliesPerDay).toBe(10);
  });

  it('human tasks dedupe and resolve', async () => {
    const a = await createHumanTask(db, { type: 'PROFILE_GAP', title: 't', dedupeKey: 'gap:1' });
    const b = await createHumanTask(db, { type: 'PROFILE_GAP', title: 't2', dedupeKey: 'gap:1' });
    expect(b).toBe(a);
    const c = await createHumanTask(db, { type: 'PROFILE_GAP', title: 't3' });
    const d = await createHumanTask(db, { type: 'PROFILE_GAP', title: 't4' });
    expect(c).not.toBe(d);
    expect(await resolveHumanTask(db, a, { resolution: { answer: 'yes' }, by: 'human:me', status: 'done' })).toBe(true);
    expect(await resolveHumanTask(db, a, { resolution: {}, by: 'human:me', status: 'done' })).toBe(false);
    const [row] = await db.select().from(humanTasks).where(eq(humanTasks.id, a));
    expect(row).toMatchObject({ status: 'done', resolvedBy: 'human:me', resolution: { answer: 'yes' } });
    // Same cause recurring after resolution opens a NEW task.
    const e = await createHumanTask(db, { type: 'PROFILE_GAP', title: 't5', dedupeKey: 'gap:1' });
    expect(e).not.toBe(a);
    expect(await createHumanTask(db, { type: 'PROFILE_GAP', title: 't6', dedupeKey: 'gap:1' })).toBe(e);
  });

  it('runs: start, bump counters atomically, finish', async () => {
    const id = await startRun(db, { trigger: 'manual', mode: 'full' });
    await Promise.all([bumpRunCounters(db, id, { found: 2, new: 1 }), bumpRunCounters(db, id, { found: 3 }), bumpRunCounters(db, id, { errors: 1 })]);
    await finishRun(db, id, { status: 'completed' });
    const [r] = await db.select().from(agentRuns).where(eq(agentRuns.id, id));
    expect(r).toMatchObject({ status: 'completed', counters: { found: 5, new: 1, errors: 1 } });
    expect(r!.completedAt).not.toBeNull();
    const ev = await db.select().from(agentEvents).where(eq(agentEvents.runId, id));
    expect(ev.map((e) => e.action).sort()).toEqual(['RUN_COMPLETED', 'RUN_STARTED']);
  });
});
