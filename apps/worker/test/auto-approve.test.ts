import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { defaultSettings, verifyApprovalToken } from '@career-ops/core';
import { createHumanTask, schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { DeferError } from '../src/stage.ts';
import { AUTO_APPROVER, createAutoApproveStage } from '../src/stages/auto-approve.ts';
import { LINK_SOURCE_ID } from '../src/stages/link-intake.ts';
import { buildReviewPackage } from '../src/stages/application/index.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

const { applications, approvals, humanTasks } = schema;
const SECRET = 'k'.repeat(40);
const NOW = new Date('2026-10-08T12:00:00Z');

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
  await addSource(db, 'links', { id: LINK_SOURCE_ID, kind: 'manual', config: {} });
}, 60_000);
afterAll(async () => close());

const stage = createAutoApproveStage({ getSecret: () => SECRET, now: () => NOW });
const ctx = (over: Partial<ReturnType<typeof defaultSettings>> = {}) =>
  makeCtx(db, { settings: { ...defaultSettings(), autoApprove: true, thresholds: { ...defaultSettings().thresholds, shortlist: 3.5 }, ...over } });

async function seed(o: { score?: number | null; postedAt?: Date; tamper?: boolean; pasted?: boolean } = {}) {
  const job = await insertJob(db, {
    evaluationScore: o.score === undefined ? 4.0 : o.score,
    postedAt: o.postedAt ?? new Date('2026-10-07T12:00:00Z'),
    ...(o.pasted ? { sourceId: LINK_SOURCE_ID } : {}),
  });
  const [app] = await db.insert(applications).values({ jobId: job.id, ats: 'greenhouse', status: 'READY_FOR_REVIEW' }).returning();
  const { pkg, hash } = buildReviewPackage({
    applicationId: app!.id,
    applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/1',
    fields: [{ atsFieldId: 'first_name', type: 'text', fieldClass: 'SAFE_AUTOFILL', finalValue: 'Ada' }],
    resumeSha: 'a'.repeat(64),
    coverLetterSha: null,
  });
  await db.update(applications).set({ reviewPackage: pkg as unknown as Record<string, unknown>, reviewPackageHash: o.tamper ? 'f'.repeat(64) : hash }).where(eq(applications.id, app!.id));
  await createHumanTask(db, { type: 'APPROVE_SUBMISSION', title: 'approve', applicationId: app!.id, jobId: job.id, dedupeKey: `approve:${app!.id}` });
  const [row] = await db.select().from(applications).where(eq(applications.id, app!.id));
  return row!;
}
const statusOf = async (id: string) => (await db.select().from(applications).where(eq(applications.id, id)))[0]!;

describe('auto-approve stage', () => {
  it('is disabled unless settings.autoApprove is on', () => {
    expect(stage.enabled({ ...defaultSettings(), stages: { ...defaultSettings().stages, applications: true } })).toBe(false);
    expect(stage.enabled({ ...defaultSettings(), autoApprove: true, stages: { ...defaultSettings().stages, applications: true } })).toBe(true);
  });

  it('approves a fresh, well-scored application with a token the submit stage accepts', async () => {
    const app = await seed();
    await stage.process(app, ctx());
    const after = await statusOf(app.id);
    expect(after.status).toBe('APPROVED');
    const [ap] = await db.select().from(approvals).where(eq(approvals.applicationId, app.id));
    expect(ap!.approver).toBe(AUTO_APPROVER);
    expect(verifyApprovalToken(SECRET, { applicationId: app.id, packageHash: ap!.packageHash, approver: ap!.approver, approvedAt: ap!.approvedAt.toISOString() }, ap!.tokenHmac)).toBe(true);
    expect(ap!.packageHash).toBe(after.reviewPackageHash);
    const open = await db.select().from(humanTasks).where(and(eq(humanTasks.applicationId, app.id), eq(humanTasks.status, 'open')));
    expect(open).toHaveLength(0);
  });

  it('leaves a below-threshold score for the human', async () => {
    const app = await seed({ score: 3.2 });
    await expect(stage.process(app, ctx())).rejects.toBeInstanceOf(DeferError);
    expect((await statusOf(app.id)).status).toBe('READY_FOR_REVIEW');
  });

  it('apply-to-all: a found job is approved without a score (a stale one is still skipped)', async () => {
    const app = await seed({ score: null });
    await stage.process(app, ctx({ jobSelection: 'all' }));
    expect((await statusOf(app.id)).status).toBe('APPROVED');
    const tampered = await seed({ score: null, tamper: true });
    await expect(stage.process(tampered, ctx({ jobSelection: 'all' }))).rejects.toBeInstanceOf(DeferError);
  });

  it('leaves an altered review package for the human', async () => {
    const app = await seed({ tamper: true });
    await expect(stage.process(app, ctx())).rejects.toBeInstanceOf(DeferError);
    expect((await statusOf(app.id)).status).toBe('READY_FOR_REVIEW');
  });

  it('skips a posting older than maxJobAgeDays', async () => {
    const app = await seed({ postedAt: new Date('2026-10-01T00:00:00Z') });
    await stage.process(app, ctx({ maxJobAgeDays: 2 }));
    const after = await statusOf(app.id);
    expect(after.status).toBe('CANCELLED');
    expect(after.reasonDetail).toMatch(/^skipped: posted more than 2 days ago/);
  });

  it('a pasted link is approved with no score and an old posting date (the candidate chose it)', async () => {
    const app = await seed({ pasted: true, score: null, postedAt: new Date('2026-09-01T00:00:00Z') });
    await stage.process(app, ctx({ maxJobAgeDays: 2 }));
    expect((await statusOf(app.id)).status).toBe('APPROVED');
  });

  it('a pasted link with an altered package still waits for the human', async () => {
    const app = await seed({ pasted: true, score: null, tamper: true });
    await expect(stage.process(app, ctx())).rejects.toBeInstanceOf(DeferError);
    expect((await statusOf(app.id)).status).toBe('READY_FOR_REVIEW');
  });

  it('never re-approves after an automatic approval was sent back', async () => {
    const app = await seed();
    await db.insert(approvals).values({ applicationId: app.id, packageHash: app.reviewPackageHash!, approver: AUTO_APPROVER, tokenHmac: '0'.repeat(64), revokedAt: NOW });
    await expect(stage.process(app, ctx())).rejects.toBeInstanceOf(DeferError);
    expect((await statusOf(app.id)).status).toBe('READY_FOR_REVIEW');
  });

  it('force approves with the CLI approver even when settings.autoApprove is off', async () => {
    const forced = createAutoApproveStage({ getSecret: () => SECRET, now: () => NOW, force: true, approver: 'cli:apply-url' });
    expect(forced.enabled({ ...defaultSettings(), stages: { ...defaultSettings().stages, applications: true } })).toBe(true);
    const app = await seed();
    await forced.process(app, ctx({ autoApprove: false }));
    expect((await statusOf(app.id)).status).toBe('APPROVED');
    const [ap] = await db.select().from(approvals).where(and(eq(approvals.applicationId, app.id), eq(approvals.approver, 'cli:apply-url')));
    expect(ap).toBeTruthy();
    expect(verifyApprovalToken(SECRET, { applicationId: app.id, packageHash: ap!.packageHash, approver: ap!.approver, approvedAt: ap!.approvedAt.toISOString() }, ap!.tokenHmac)).toBe(true);
  });
});
