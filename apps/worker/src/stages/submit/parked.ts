// Parked submissions: Greenhouse showed its "we emailed you a security code" page after Submit. The filled page is
// held open here and watched in the background, so the runner moves on to other applications instead of waiting.
//
// The CANDIDATE supplies the code (dashboard paste box, or typed straight into the open browser window). The agent
// never reads that email. Outcomes:
//   confirmation seen            -> SUBMITTED
//   code entered, no proof       -> SUBMISSION_UNCONFIRMED (never retried)
//   window closed by someone     -> SUBMISSION_UNCONFIRMED (the code may have been entered by hand)
//   time ran out / task skipped  -> VERIFICATION_EXPIRED, attempt `not_sent` (Greenhouse holds an application until the
//                                   code is entered), unless a confirmation email arrived -> SUBMITTED
// A pasted code is used once and then erased from the task row.
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { AtsAdapter, Evidence } from '@career-ops/core';
import { createHumanTask, emitEvent, schema, transitionApplication, type Db } from '@career-ops/db';
import type { SubmitPage } from './shared.ts';

const { applications, humanTasks, submissionAttempts } = schema;
const ACTOR = 'stage:submit' as const;

export const CODE_TASK_TYPE = 'SECURITY_CODE';
export const SEND_NOW_TASK_TYPE = 'SEND_NOW';

export type BlockCheck = (page: any) => Promise<{ kind: 'captcha' | 'auth' | 'unsupported'; detail: string } | null>;

export interface ParkDeps {
  detectBlock: BlockCheck;
  enterSecurityCode: (page: any, code: string) => Promise<boolean>;
  notify: (title: string, body: string) => void;
  /** Did the employer email a confirmation since `since`? (Gmail headers; false when Gmail is not set up.) */
  confirmationSince: (company: string, since: Date) => Promise<boolean>;
  /** The code email's sender/subject/time once it has arrived (headers only; the code is never read), else null. */
  codeEmailArrived?: (company: string, since: Date) => Promise<{ from: string; subject: string; date: Date } | null>;
  /** How often to look for the code email's arrival. Default 30s. */
  mailPollMs?: number;
  outcomeTimeoutMs: number;
  pollMs?: number;
}

export interface ParkedSubmission {
  applicationId: string;
  jobId: string;
  attemptId: string;
  company: string;
  ats: string;
  applyUrl: string;
  clickedAt: Date;
  deadline: number;
  opened: SubmitPage;
  adapter: AtsAdapter;
  evidence: Record<string, unknown>;
  taskId: string;
  /** Resolves when the watcher has recorded the final state and closed the page. */
  done: Promise<string>;
}

const parked = new Map<string, ParkedSubmission>();

/** An ATS whose shared browser profile is holding a parked page (other pages for it must wait). */
export const isParked = (ats: string): boolean => [...parked.values()].some((p) => p.ats === ats);
export const parkedIds = (): ReadonlySet<string> => new Set(parked.keys());
export const parkedEntry = (applicationId: string): ParkedSubmission | undefined => parked.get(applicationId);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isConcurrent = (e: unknown) => e instanceof Error && e.name === 'ConcurrentTransitionError';
const hasProof = (ev: Evidence | null, applyUrl: string): ev is Evidence => !!ev && !!(ev.confirmationText || ev.referenceNumber || ev.finalUrl !== applyUrl);
const isCodePage = (b: { kind: string; detail: string } | null) => !!b && b.kind === 'captcha' && /security code/.test(b.detail);

/** Dashboard task + desktop alert asking the candidate for the code Greenhouse emailed them. Returns the task id. */
export async function requestCode(
  db: Db,
  o: { applicationId: string; jobId: string; company: string; minutes: number; retry?: boolean; notify: (title: string, body: string) => void },
): Promise<string> {
  const taskId = await createHumanTask(db, {
    type: CODE_TASK_TYPE,
    title: o.retry ? `${o.company}: that code didn't work, paste the newest one` : `${o.company}: paste the code Greenhouse emailed you`,
    question:
      `Greenhouse emailed you an 8-character security code to confirm a person is applying. Paste it here within ${o.minutes} minutes ` +
      `(or type it into the open Career-Ops browser window): the form is filled and waiting, and the agent finishes as soon as the code is in.`,
    reason: 'Greenhouse human check after Submit',
    jobId: o.jobId,
    applicationId: o.applicationId,
    dedupeKey: `code:${o.applicationId}`,
  });
  o.notify(`${o.company}: security code needed`, `Paste the code Greenhouse emailed you into the Career-Ops dashboard within ${o.minutes} min.`);
  return taskId;
}

/** Read a pasted code once and erase it from the task row. 'skipped' when the candidate dismissed the task. */
async function takeCode(db: Db, taskId: string): Promise<string | 'skipped' | null> {
  const [t] = await db.select({ status: humanTasks.status, resolution: humanTasks.resolution }).from(humanTasks).where(eq(humanTasks.id, taskId));
  if (!t) return 'skipped';
  if (t.status === 'open') return null;
  const code = typeof t.resolution?.code === 'string' ? t.resolution.code.trim() : '';
  if (t.status !== 'done' || !code) return 'skipped';
  await db.update(humanTasks).set({ resolution: { entered: true, via: (t.resolution?.via as string | undefined) ?? 'dashboard' } }).where(eq(humanTasks.id, taskId));
  return code;
}

async function closeTask(db: Db, taskId: string, status: 'done' | 'skipped', resolution: Record<string, unknown>): Promise<void> {
  await db.update(humanTasks).set({ status, resolvedAt: new Date(), resolvedBy: ACTOR, resolution }).where(and(eq(humanTasks.id, taskId), eq(humanTasks.status, 'open')));
}

async function recordSubmitted(db: Db, p: Pick<ParkedSubmission, 'applicationId' | 'jobId' | 'attemptId' | 'evidence'>, ev: Evidence | { emailConfirmation: true }): Promise<void> {
  const full = { ...p.evidence, ...ev };
  await db.transaction(async (tx) => {
    await tx.update(submissionAttempts).set({ finishedAt: sql`now()`, result: 'submitted', evidence: full }).where(eq(submissionAttempts.id, p.attemptId));
    const [cur] = await tx.select({ status: applications.status }).from(applications).where(eq(applications.id, p.applicationId));
    if (cur?.status === 'SUBMITTED') return;
    await transitionApplication(tx, {
      applicationId: p.applicationId, from: cur?.status === 'VERIFICATION_EXPIRED' ? 'VERIFICATION_EXPIRED' : 'AWAITING_VERIFICATION', to: 'SUBMITTED', actor: ACTOR,
      summary: 'emailConfirmation' in ev ? 'Application submitted (the employer confirmed it by email)' : `Application submitted after the security code${'referenceNumber' in ev && ev.referenceNumber ? ` (ref ${ev.referenceNumber})` : ''}`,
      action: 'APPLICATION_SUBMITTED', result: 'ok', evidence: full,
    });
    await emitEvent(tx, { applicationId: p.applicationId, jobId: p.jobId, actor: ACTOR, action: 'SUBMISSION_CONFIRMED', result: 'ok', summary: 'Confirmation evidence captured after the security code', evidence: full });
  });
}

async function recordUnconfirmed(db: Db, p: Pick<ParkedSubmission, 'applicationId' | 'jobId' | 'attemptId' | 'evidence'>, reason: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(submissionAttempts).set({ finishedAt: sql`now()`, result: 'unconfirmed', evidence: { ...p.evidence, reason } }).where(eq(submissionAttempts.id, p.attemptId));
    await transitionApplication(tx, {
      applicationId: p.applicationId, from: 'AWAITING_VERIFICATION', to: 'SUBMISSION_UNCONFIRMED', actor: ACTOR,
      reasonDetail: reason, summary: `Submission unconfirmed: ${reason}`, action: 'SUBMISSION_UNCONFIRMED', result: 'blocked',
    });
    await createHumanTask(tx, {
      type: 'SUBMISSION_UNCONFIRMED', title: 'Check your email/portal for a confirmation',
      question: 'The security-code step finished without a confirmation page. The agent will NOT retry; a confirmation email marks it sent automatically.',
      reason, jobId: p.jobId, applicationId: p.applicationId, dedupeKey: `submission_unconfirmed:${p.applicationId}`,
    });
  });
}

/**
 * The code was never entered: Greenhouse holds the application until it is, so it was not sent. The attempt is kept
 * as `not_sent` history and a "Send now" task lets the candidate start a fresh send when they can check their email.
 */
export async function recordExpired(db: Db, p: { applicationId: string; jobId: string; company: string; from: 'AWAITING_VERIFICATION' | 'BLOCKED_CAPTCHA'; why: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const a = submissionAttempts;
    const open = await tx.select().from(a).where(eq(a.applicationId, p.applicationId));
    for (const row of open.filter((r) => r.result === null || r.result === 'awaiting_code' || r.result === 'blocked')) {
      await tx.update(a).set({ finishedAt: row.finishedAt ?? sql`now()`, result: 'not_sent', evidence: { ...(row.evidence ?? {}), verifiedNotSent: p.why } }).where(eq(a.id, row.id));
    }
    await transitionApplication(tx, {
      applicationId: p.applicationId, from: p.from, to: 'VERIFICATION_EXPIRED', actor: ACTOR,
      reasonDetail: p.why, summary: `${p.company}: not sent, the security code was never entered`, action: 'HUMAN_REVIEW_REQUIRED', result: 'blocked',
    });
    await tx.update(humanTasks).set({ status: 'skipped', resolvedAt: new Date(), resolvedBy: ACTOR, resolution: { timedOut: true } })
      .where(and(eq(humanTasks.applicationId, p.applicationId), eq(humanTasks.status, 'open'), sql`${humanTasks.type} in ('SECURITY_CODE', 'CAPTCHA')`));
    await createHumanTask(tx, {
      type: SEND_NOW_TASK_TYPE,
      title: `${p.company} is ready to send`,
      question: 'Greenhouse needs the security code it emails you. Press "Send now" when you can check your email: the agent fills and submits it again and alerts you the moment the code is needed.',
      reason: p.why, jobId: p.jobId, applicationId: p.applicationId, dedupeKey: `sendnow:${p.applicationId}`,
    });
  });
}

/** Park a filled page that is showing the security-code step and start watching it. Returns the parked entry. */
export function park(db: Db, entry: Omit<ParkedSubmission, 'done'>, deps: ParkDeps, signal?: AbortSignal): ParkedSubmission {
  const p = entry as ParkedSubmission;
  p.done = watch(db, p, deps, signal).finally(async () => {
    parked.delete(p.applicationId);
    await p.opened.close().catch(() => undefined);
  });
  parked.set(p.applicationId, p);
  return p;
}

async function watch(db: Db, p: ParkedSubmission, d: ParkDeps, signal?: AbortSignal): Promise<string> {
  const poll = d.pollMs ?? 3000;
  const minutesLeft = () => Math.max(1, Math.round((p.deadline - Date.now()) / 60_000));
  const proof = async (): Promise<Evidence | null> => {
    try {
      const ev = await p.adapter.detectOutcome(p.opened.page);
      return hasProof(ev, p.applyUrl) ? ev : null;
    } catch {
      return null;
    }
  };
  const pollProof = async (ms: number): Promise<Evidence | null> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const ev = await proof();
      if (ev) return ev;
      await sleep(Math.min(500, Math.max(0, end - Date.now())));
    }
    return null;
  };
  const finish = async (fn: () => Promise<void>, label: string): Promise<string> => {
    try {
      await fn();
    } catch (e) {
      if (!isConcurrent(e)) throw e;
    }
    return label;
  };
  let codePage = true; // what the page showed at the last look
  let codeEmailSeen = !d.codeEmailArrived;
  let nextMailLook = 0;

  try {
    for (;;) {
      if (signal?.aborted) return 'shutdown'; // the row stays AWAITING_VERIFICATION; the next start resolves it
      const [cur] = await db.select({ status: applications.status }).from(applications).where(eq(applications.id, p.applicationId));
      if (cur?.status !== 'AWAITING_VERIFICATION') {
        // e.g. mail-sync saw the employer's confirmation email and recorded SUBMITTED
        if (cur?.status === 'SUBMITTED') {
          await db.update(submissionAttempts).set({ finishedAt: sql`now()`, result: 'submitted', evidence: { ...p.evidence, confirmedBy: 'email' } }).where(and(eq(submissionAttempts.id, p.attemptId), eq(submissionAttempts.result, 'awaiting_code')));
        }
        await closeTask(db, p.taskId, 'done', { note: `application is ${cur?.status}` });
        return cur?.status ?? 'gone';
      }
      if ((p.opened.page as { isClosed?: () => boolean }).isClosed?.()) {
        await closeTask(db, p.taskId, 'skipped', { windowClosed: true });
        return finish(() => recordUnconfirmed(db, p, 'the browser window was closed during the security-code step'), 'SUBMISSION_UNCONFIRMED');
      }
      // The candidate may type the code straight into the open window.
      const seen = await proof();
      if (seen) {
        await closeTask(db, p.taskId, 'done', { confirmed: true });
        return finish(() => recordSubmitted(db, p, seen), 'SUBMITTED');
      }
      if (!codeEmailSeen && Date.now() >= nextMailLook) {
        nextMailLook = Date.now() + (d.mailPollMs ?? 30_000);
        const h = await d.codeEmailArrived!(p.company, new Date(p.clickedAt.getTime() - 60_000)).catch(() => null);
        if (h) {
          codeEmailSeen = true;
          d.notify(`${p.company}: the code email just arrived`, `Paste the code into the Career-Ops dashboard (${minutesLeft()} min left).`);
          await emitEvent(db, {
            applicationId: p.applicationId, jobId: p.jobId, actor: ACTOR, action: 'MAIL_RECEIVED', result: 'ok',
            summary: `${p.company}: the security-code email arrived; waiting for you to paste it`,
            evidence: { category: 'verification', from: h.from, subject: h.subject, receivedAt: h.date.toISOString() },
          });
        }
      }
      const code = await takeCode(db, p.taskId);
      if (code === 'skipped' || Date.now() >= p.deadline) {
        codePage = isCodePage(await d.detectBlock(p.opened.page).catch(() => null));
        if (!codePage) return finish(() => recordUnconfirmed(db, p, 'the page left the security-code step without a confirmation'), 'SUBMISSION_UNCONFIRMED');
        if (await d.confirmationSince(p.company, p.clickedAt).catch(() => false)) {
          return finish(() => recordSubmitted(db, p, { emailConfirmation: true }), 'SUBMITTED');
        }
        return finish(
          () => recordExpired(db, { ...p, from: 'AWAITING_VERIFICATION', why: code === 'skipped' ? 'security code skipped; the code page was never completed' : 'security code not entered in time; the code page was never completed' }),
          'VERIFICATION_EXPIRED',
        );
      }
      if (code) {
        const entered = await d.enterSecurityCode(p.opened.page, code).catch(() => false);
        const ev = entered ? await pollProof(d.outcomeTimeoutMs) : null;
        if (ev) return finish(() => recordSubmitted(db, p, ev), 'SUBMITTED');
        codePage = isCodePage(await d.detectBlock(p.opened.page).catch(() => null));
        if (!codePage) return finish(() => recordUnconfirmed(db, p, 'security code entered; no confirmation page'), 'SUBMISSION_UNCONFIRMED');
        // Still on the code step: wrong or expired code. Ask again while time remains.
        await emitEvent(db, { applicationId: p.applicationId, jobId: p.jobId, actor: ACTOR, action: 'HUMAN_REVIEW_REQUIRED', result: 'blocked', summary: `${p.company}: the security code was not accepted` });
        p.taskId = await requestCode(db, { applicationId: p.applicationId, jobId: p.jobId, company: p.company, minutes: minutesLeft(), retry: true, notify: d.notify });
        continue;
      }
      await sleep(poll);
    }
  } catch (e) {
    // Never leave a parked row without an answer: anything unexpected is unconfirmed (never retried).
    await recordUnconfirmed(db, p, `security-code watcher failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`).catch(() => undefined);
    return 'SUBMISSION_UNCONFIRMED';
  }
}

/** Mark the parked attempt (still open) with its awaiting state; used by the submit stage when it parks. */
export async function markAwaiting(db: Db, o: { applicationId: string; attemptId: string; company: string; evidence: Record<string, unknown>; detail: string }): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(submissionAttempts).set({ result: 'awaiting_code', evidence: { ...o.evidence, reason: o.detail } }).where(and(eq(submissionAttempts.id, o.attemptId), isNull(submissionAttempts.result)));
    await transitionApplication(tx, {
      applicationId: o.applicationId, from: 'SUBMITTING', to: 'AWAITING_VERIFICATION', actor: ACTOR,
      reasonDetail: o.detail, summary: `${o.company}: waiting for the security code Greenhouse emailed you`, action: 'HUMAN_REVIEW_REQUIRED', result: 'blocked',
    });
  });
}
