'use server';
import { revalidatePath } from 'next/cache';
import { and, eq } from 'drizzle-orm';
import { factId, saveFacts, type Fact } from '@career-ops/core';
import * as schema from '@db/schema.ts';
import { resolveHumanTask } from '@db/repos.ts';
import { ConcurrentTransitionError, transitionApplication } from '@db/transition.ts';
import { db } from '@/lib/db';
import { assertSession } from '@/lib/session-server';
import { repoRoot } from '@/lib/reports-fs';
import type { ActionState } from '@/lib/action-state';

const ACTOR = 'human:dashboard';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function openTask(taskId: string, type: string) {
  if (!UUID.test(taskId)) return null;
  const [t] = await db()
    .select()
    .from(schema.humanTasks)
    .where(and(eq(schema.humanTasks.id, taskId), eq(schema.humanTasks.type, type), eq(schema.humanTasks.status, 'open')));
  return t ?? null;
}

/** The candidate pastes the security code from their own email; the parked page's watcher types it in once and then
 *  erases it from the task row. */
export async function submitSecurityCode(taskId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const code = String(fd.get('code') ?? '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9]{4,12}$/.test(code)) return { error: 'Paste the code exactly as in the email (letters and digits).' };
  const t = await openTask(taskId, 'SECURITY_CODE');
  if (!t) return { error: 'This code request has expired. The application was not sent; it shows a "Send now" button instead.' };
  await resolveHumanTask(db(), taskId, { resolution: { code, via: 'dashboard' }, by: ACTOR, status: 'done' });
  revalidatePath('/', 'layout');
  return { ok: true, message: 'Code sent to the waiting application. It will be submitted in a few seconds.' };
}

/**
 * "Send now" on an application whose security code was never entered (verified not sent): it goes back through the
 * normal fill + submit, and the candidate is alerted the moment Greenhouse emails the new code. Only this press starts a
 * new send, because each send makes Greenhouse email another code.
 */
export async function sendNow(taskId: string): Promise<void> {
  await assertSession();
  const t = await openTask(taskId, 'SEND_NOW');
  if (!t?.applicationId) return;
  const [app] = await db().select({ status: schema.applications.status }).from(schema.applications).where(eq(schema.applications.id, t.applicationId));
  if (app?.status === 'VERIFICATION_EXPIRED') {
    try {
      await transitionApplication(db(), {
        applicationId: t.applicationId, from: 'VERIFICATION_EXPIRED', to: 'DOCS_READY', actor: ACTOR,
        reasonDetail: 'candidate pressed Send now', summary: 'Sending again: the candidate is ready for the security code',
      });
    } catch (e) {
      if (!(e instanceof ConcurrentTransitionError)) throw e;
    }
    await db().insert(schema.agentRuns).values({ trigger: 'manual', mode: 'applications', status: 'requested' });
  }
  await resolveHumanTask(db(), taskId, { resolution: { sendNow: true }, by: ACTOR, status: app?.status === 'VERIFICATION_EXPIRED' ? 'done' : 'skipped' });
  revalidatePath('/', 'layout');
}

interface GapSkill {
  skill: string;
}

/** Gap interview answers become confirmed facts (yes) or recorded "no"s in data/facts.yml. */
export async function answerGapInterview(taskId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  await assertSession();
  const t = await openTask(taskId, 'GAP_INTERVIEW');
  if (!t) return { error: 'This question set was already answered.' };
  let skills: GapSkill[] = [];
  try {
    skills = JSON.parse(t.suggestion ?? '[]') as GapSkill[];
  } catch {
    skills = [];
  }
  const today = new Date().toISOString().slice(0, 10);
  const facts: Fact[] = [];
  const missing: string[] = [];
  skills.forEach((s, i) => {
    const has = fd.get(`has:${i}`) === 'on';
    const where = String(fd.get(`where:${i}`) ?? '').trim().slice(0, 160) || 'general';
    const detail = String(fd.get(`detail:${i}`) ?? '').trim().slice(0, 600);
    if (has && !detail) missing.push(s.skill);
    facts.push({ id: factId(s.skill), skill: s.skill, has, where: has ? where : 'general', detail: has ? detail : '', confirmed: today });
  });
  if (missing.length) return { error: `Add one line on what you did for: ${missing.join(', ')}. The resume only says what you tell it.` };
  saveFacts(repoRoot(), facts);
  await resolveHumanTask(db(), taskId, { resolution: { answered: facts.length, yes: facts.filter((f) => f.has).map((f) => f.skill) }, by: ACTOR, status: 'done' });
  revalidatePath('/', 'layout');
  const yes = facts.filter((f) => f.has).length;
  return { ok: true, message: `Saved. ${yes} skill${yes === 1 ? '' : 's'} added to your facts; new resumes will use ${yes === 1 ? 'it' : 'them'}.` };
}
