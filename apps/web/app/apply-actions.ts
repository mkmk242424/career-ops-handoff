'use server';
// Human-side application actions: answer, approve, revoke, outcome, settings, standing answers.
// Every input is validated with zod; every mutation writes an audit event.
import { revalidatePath } from 'next/cache';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { OUTCOMES } from '@career-ops/core';
import * as schema from '@db/schema.ts';
import { createHumanTask, resolveHumanTask, updateSettings } from '@db/repos.ts';
import { ConcurrentTransitionError, InvalidTransitionError, transitionApplication } from '@db/transition.ts';
import { emitEvent } from '@db/events.ts';
import { db, databaseUrl } from '@/lib/db';
import { assertSession } from '@/lib/session-server';
import { APPROVER, checkApprovable, mintFor } from '@/lib/approval-claims';
import { standingKeyFor } from '@/lib/standing';
import type { ActionState } from '@/lib/action-state';

const { applications, applicationFields, approvals, humanTasks, standingAnswers } = schema;
const ACTOR = APPROVER; // 'human:dashboard'

const uuid = z.string().uuid();
const checkbox = (fd: FormData, name: string) => fd.get(name) === 'on';
const fail = (error: string): ActionState => ({ ok: false, error });
const zerr = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');

async function audit(summary: string, evidence: Record<string, unknown>, applicationId?: string) {
  await emitEvent(db(), { actor: ACTOR, action: 'SETTINGS_CHANGED', result: 'ok', summary, evidence, applicationId: applicationId ?? null });
}

function approvalSecret(): string | undefined {
  databaseUrl(); // side effect: loads the repo-root .env into process.env when not already set
  return process.env.APPROVAL_HMAC_SECRET;
}

// ── Inbox: answer a field question ──────────────────────────────────────────
const AnswerInput = z.object({
  taskId: uuid,
  answer: z.string().trim().min(1, 'Answer cannot be empty').max(5000),
  standingKey: z.string().trim().max(200).optional(),
});

export async function answerFieldTask(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = AnswerInput.safeParse({ taskId: fd.get('taskId'), answer: fd.get('answer'), standingKey: fd.get('standingKey') || undefined });
  if (!p.success) return fail(zerr(p.error));
  const saveAsStanding = checkbox(fd, 'saveAsStanding');

  const [row] = await db()
    .select({ task: humanTasks, field: applicationFields })
    .from(humanTasks)
    .leftJoin(applicationFields, eq(humanTasks.fieldId, applicationFields.id))
    .where(eq(humanTasks.id, p.data.taskId));
  if (!row || row.task.status !== 'open' || row.task.type !== 'FIELD_DECISION') return fail('This question is no longer open.');
  const field = row.field;
  if (!field) return fail('This task has no field attached.');
  const opts = field.options ?? [];
  let answer = p.data.answer;
  if (opts.length > 0 && (field.type === 'select' || field.type === 'radio')) {
    const hit = opts.find((o) => o.value === answer) ?? opts.find((o) => o.label.toLowerCase() === answer.toLowerCase());
    if (!hit) return fail('Pick one of the listed options.');
    answer = hit.value;
  }
  const standingKey = (p.data.standingKey || standingKeyFor(field.label)).slice(0, 200);

  if (saveAsStanding) {
    await db()
      .insert(standingAnswers)
      .values({ key: standingKey, question: field.label, answer, fieldClass: field.fieldClass, createdBy: ACTOR })
      .onConflictDoUpdate({ target: standingAnswers.key, set: { question: field.label, answer, fieldClass: field.fieldClass, createdBy: ACTOR, updatedAt: new Date() } });
  }
  await db().update(applicationFields).set({ humanValue: answer, updatedAt: new Date() }).where(eq(applicationFields.id, field.id));
  const resolved = await resolveHumanTask(db(), p.data.taskId, {
    resolution: { answer, saveAsStanding, ...(saveAsStanding ? { standingKey } : {}) },
    by: ACTOR,
    status: 'done',
  });
  revalidatePath('/inbox');
  revalidatePath('/', 'layout');
  if (!resolved) return fail('This question was already resolved.');
  return { ok: true, message: saveAsStanding ? `Saved. Will reuse as "${standingKey}".` : 'Saved.' };
}

// ── Approve / revoke ────────────────────────────────────────────────────────
const ApproveInput = z.object({ applicationId: uuid, shownHash: z.string().regex(/^[0-9a-f]{64}$/, 'bad package hash') });

export async function approveApplication(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = ApproveInput.safeParse({ applicationId: fd.get('applicationId'), shownHash: fd.get('shownHash') });
  if (!p.success) return fail(zerr(p.error));
  const { applicationId, shownHash } = p.data;

  const [app] = await db().select().from(applications).where(eq(applications.id, applicationId));
  if (!app) return fail('Application not found.');
  const gate = checkApprovable({ status: app.status, storedHash: app.reviewPackageHash, shownHash, reviewed: checkbox(fd, 'reviewed') });
  if (!gate.ok) return fail(gate.error);

  let token: string;
  const approvedAt = new Date(); // JS Date = ms precision; stored explicitly and used verbatim in the claims
  try {
    token = mintFor(approvalSecret(), { applicationId, packageHash: shownHash, approvedAt });
  } catch (e) {
    return fail((e as Error).message);
  }

  // Insert first so the approval exists the moment the status flips to APPROVED.
  const [ins] = await db()
    .insert(approvals)
    .values({ applicationId, packageHash: shownHash, approver: ACTOR, approvedAt, tokenHmac: token })
    .returning({ id: approvals.id });
  try {
    await transitionApplication(db(), {
      applicationId,
      from: 'READY_FOR_REVIEW',
      to: 'APPROVED',
      actor: ACTOR,
      action: 'HUMAN_APPROVED',
      summary: `Approved for submission by user (package ${shownHash.slice(0, 12)})`,
      evidence: { packageHash: shownHash, approvalId: ins!.id },
    });
  } catch (e) {
    await db().update(approvals).set({ revokedAt: new Date() }).where(eq(approvals.id, ins!.id));
    if (e instanceof ConcurrentTransitionError || e instanceof InvalidTransitionError) return fail('The application changed state while approving. Reload and review again.');
    throw e;
  }
  const [task] = await db()
    .select({ id: humanTasks.id })
    .from(humanTasks)
    .where(and(eq(humanTasks.applicationId, applicationId), eq(humanTasks.type, 'APPROVE_SUBMISSION'), eq(humanTasks.status, 'open')));
  if (task) await resolveHumanTask(db(), task.id, { resolution: { approvalId: ins!.id, packageHash: shownHash }, by: ACTOR, status: 'done' });
  revalidatePath(`/applications/${applicationId}`);
  revalidatePath('/applications');
  revalidatePath('/inbox');
  revalidatePath('/', 'layout');
  return { ok: true, message: 'Approved. The agent will submit it when "Submit approved applications automatically" is on.' };
}

export async function revokeApproval(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = z.object({ applicationId: uuid }).safeParse({ applicationId: fd.get('applicationId') });
  if (!p.success) return fail(zerr(p.error));
  const { applicationId } = p.data;
  const [app] = await db().select().from(applications).where(eq(applications.id, applicationId));
  if (!app) return fail('Application not found.');
  if (app.status !== 'APPROVED') return fail(`Too late: application is ${app.status}.`);
  try {
    await transitionApplication(db(), {
      applicationId,
      from: 'APPROVED',
      to: 'READY_FOR_REVIEW',
      actor: ACTOR,
      action: 'APPROVAL_REVOKED',
      summary: 'Approval revoked by user',
    });
  } catch (e) {
    if (e instanceof ConcurrentTransitionError || e instanceof InvalidTransitionError) return fail('Too late: submission has already started.');
    throw e;
  }
  await db().update(approvals).set({ revokedAt: new Date() }).where(and(eq(approvals.applicationId, applicationId), isNull(approvals.revokedAt)));
  await createHumanTask(db(), {
    type: 'APPROVE_SUBMISSION',
    title: `Approve application: ${applicationId.slice(0, 8)}`,
    reason: 'Approval was revoked; review again before it can be sent.',
    links: [{ label: 'Open application', href: `/applications/${applicationId}` }],
    jobId: app.jobId,
    applicationId,
    dedupeKey: `approve:${applicationId}`,
  });
  revalidatePath(`/applications/${applicationId}`);
  revalidatePath('/applications');
  revalidatePath('/inbox');
  revalidatePath('/', 'layout');
  return { ok: true, message: 'Approval revoked.' };
}

export async function setOutcome(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = z.object({ applicationId: uuid, outcome: z.enum(OUTCOMES) }).safeParse({ applicationId: fd.get('applicationId'), outcome: fd.get('outcome') });
  if (!p.success) return fail(zerr(p.error));
  const [app] = await db().select().from(applications).where(eq(applications.id, p.data.applicationId));
  if (!app) return fail('Application not found.');
  if (app.status !== 'SUBMITTED') return fail('Outcome can only be set after the application was submitted.');
  await db().update(applications).set({ outcome: p.data.outcome, updatedAt: new Date() }).where(eq(applications.id, app.id));
  await emitEvent(db(), {
    jobId: app.jobId,
    applicationId: app.id,
    actor: ACTOR,
    action: 'OUTCOME_UPDATED',
    result: 'ok',
    summary: `Outcome set to ${p.data.outcome}`,
    evidence: { from: app.outcome, to: p.data.outcome },
  });
  revalidatePath(`/applications/${app.id}`);
  revalidatePath('/applications');
  return { ok: true, message: `Outcome: ${p.data.outcome}` };
}

// ── Settings ────────────────────────────────────────────────────────────────
const nonNeg = z.coerce.number().int().min(0).max(100000);

export async function setSubmitEnabled(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const enable = fd.get('enable') === 'true';
  if (enable && !checkbox(fd, 'confirm')) return fail('Tick the confirmation box to turn automatic submission on.');
  await updateSettings(db(), { submitEnabled: enable }, ACTOR);
  await audit(enable ? 'Automatic submission of approved applications ENABLED by user' : 'Automatic submission DISABLED by user', { submitEnabled: enable });
  revalidatePath('/settings');
  revalidatePath('/', 'layout');
  return { ok: true, message: enable ? 'Approved applications will now be sent by the agent.' : 'Automatic submission is off.' };
}

const RunSettings = z.object({
  watchSubmissions: z.boolean(),
  autoApprove: z.boolean(),
  maxJobAgeDays: z.coerce.number().min(0).max(60),
  stages: z.object({ discovery: z.boolean(), evaluation: z.boolean(), applications: z.boolean() }),
  schedule: z.object({ mode: z.enum(['manual', 'interval']), intervalMinutes: z.coerce.number().int().min(15).max(10080) }),
  budget: z.object({ dailySubscriptionCalls: nonNeg }),
  submissions: z.object({ maxPerDay: nonNeg, maxPerCompanyPer30Days: nonNeg, boardAppliesPerDay: nonNeg }),
  thresholds: z.object({
    triageMinRelevance: z.coerce.number().min(0).max(100),
    highPriority: z.coerce.number().min(1).max(5),
    shortlist: z.coerce.number().min(1).max(5),
    optional: z.coerce.number().min(1).max(5),
  }),
});

export async function saveRunSettings(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = RunSettings.safeParse({
    watchSubmissions: checkbox(fd, 'watchSubmissions'),
    autoApprove: checkbox(fd, 'autoApprove'),
    maxJobAgeDays: fd.get('maxJobAgeDays'),
    stages: { discovery: checkbox(fd, 'stage_discovery'), evaluation: checkbox(fd, 'stage_evaluation'), applications: checkbox(fd, 'stage_applications') },
    schedule: { mode: fd.get('scheduleMode'), intervalMinutes: fd.get('intervalMinutes') },
    budget: { dailySubscriptionCalls: fd.get('dailySubscriptionCalls') },
    submissions: { maxPerDay: fd.get('maxPerDay'), maxPerCompanyPer30Days: fd.get('maxPerCompanyPer30Days'), boardAppliesPerDay: fd.get('boardAppliesPerDay') },
    thresholds: {
      triageMinRelevance: fd.get('triageMinRelevance'),
      highPriority: fd.get('highPriority'),
      shortlist: fd.get('shortlist'),
      optional: fd.get('optional'),
    },
  });
  if (!p.success) return fail(zerr(p.error));
  const t = p.data.thresholds;
  if (!(t.highPriority >= t.shortlist && t.shortlist >= t.optional)) return fail('Thresholds must satisfy highPriority >= shortlist >= optional.');
  await updateSettings(db(), p.data, ACTOR);
  await audit('Agent settings changed by user', { changed: p.data });
  revalidatePath('/settings');
  revalidatePath('/', 'layout');
  return { ok: true, message: 'Settings saved.' };
}

const StandingInput = z.object({
  key: z.string().trim().min(1).max(200),
  question: z.string().trim().min(1).max(1000),
  answer: z.string().trim().min(1).max(5000),
  fieldClass: z.string().trim().min(1).max(40).default('USER_DECISION'),
});

export async function saveStandingAnswer(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = StandingInput.safeParse({ key: fd.get('key'), question: fd.get('question'), answer: fd.get('answer'), fieldClass: fd.get('fieldClass') || undefined });
  if (!p.success) return fail(zerr(p.error));
  await db()
    .insert(standingAnswers)
    .values({ ...p.data, createdBy: ACTOR })
    .onConflictDoUpdate({ target: standingAnswers.key, set: { question: p.data.question, answer: p.data.answer, fieldClass: p.data.fieldClass, updatedAt: new Date() } });
  await audit(`Standing answer "${p.data.key}" saved by user`, { key: p.data.key });
  revalidatePath('/settings');
  return { ok: true, message: 'Saved.' };
}

export async function deleteStandingAnswer(_prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const p = z.object({ key: z.string().trim().min(1).max(200) }).safeParse({ key: fd.get('key') });
  if (!p.success) return fail(zerr(p.error));
  await db().delete(standingAnswers).where(eq(standingAnswers.key, p.data.key));
  await audit(`Standing answer "${p.data.key}" deleted by user`, { key: p.data.key });
  revalidatePath('/settings');
  return { ok: true, message: 'Deleted.' };
}
