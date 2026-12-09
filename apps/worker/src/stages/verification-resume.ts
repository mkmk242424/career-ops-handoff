// Verification resume (tick): settles security-code applications that no live page is watching.
//   - AWAITING_VERIFICATION with no parked page (the worker restarted, so the browser and its code page are gone)
//   - BLOCKED_CAPTCHA stopped at Greenhouse's emailed-code page (from before parking existed)
// A confirmation email from the employer since the click -> SUBMITTED. Otherwise the code page was never completed,
// and Greenhouse holds an application until the code is entered -> VERIFICATION_EXPIRED (attempt kept as `not_sent`)
// with a "Send now" task. Nothing is ever re-sent from here: only the candidate's "Send now" starts a new send.
import { desc, eq, inArray } from 'drizzle-orm';
import { emitEvent, schema, transitionApplication, type Db } from '@career-ops/db';
import { confirmationEmailSince } from './mail-sync.ts';
import { parkedIds, recordExpired } from './submit/parked.ts';
import type { StageContext, TickStage } from '../stage.ts';

const ACTOR = 'stage:submit' as const;
const CODE_PAGE = /emailed security code/;

export interface VerificationResumeDeps {
  confirmationSince?: (company: string, since: Date) => Promise<boolean>;
}

export async function settleUnwatched(db: Db, deps: VerificationResumeDeps = {}): Promise<{ submitted: number; expired: number }> {
  const confirmed = deps.confirmationSince ?? ((c: string, s: Date) => confirmationEmailSince(c, s));
  const rows = await db
    .select({ id: schema.applications.id, status: schema.applications.status, reason: schema.applications.reasonDetail, jobId: schema.jobs.id, company: schema.jobs.company })
    .from(schema.applications)
    .innerJoin(schema.jobs, eq(schema.jobs.id, schema.applications.jobId))
    .where(inArray(schema.applications.status, ['AWAITING_VERIFICATION', 'BLOCKED_CAPTCHA']));
  const live = parkedIds();
  let submitted = 0;
  let expired = 0;
  for (const r of rows) {
    if (live.has(r.id)) continue;
    if (r.status === 'BLOCKED_CAPTCHA' && !CODE_PAGE.test(r.reason ?? '')) continue;
    const [att] = await db
      .select()
      .from(schema.submissionAttempts)
      .where(eq(schema.submissionAttempts.applicationId, r.id))
      .orderBy(desc(schema.submissionAttempts.attemptNo))
      .limit(1);
    // Only an attempt that stopped at the code page qualifies (a BLOCKED_CAPTCHA before any click is not this case).
    if (!att?.clickedAt || !['awaiting_code', 'blocked'].includes(att.result ?? '')) continue;
    const from = r.status as 'AWAITING_VERIFICATION' | 'BLOCKED_CAPTCHA';
    if (await confirmed(r.company, att.clickedAt).catch(() => false)) {
      await db.transaction(async (tx) => {
        await tx.update(schema.submissionAttempts).set({ result: 'submitted', finishedAt: att.finishedAt ?? new Date(), evidence: { ...(att.evidence ?? {}), confirmedBy: 'email' } }).where(eq(schema.submissionAttempts.id, att.id));
        await transitionApplication(tx, { applicationId: r.id, from, to: 'SUBMITTED', actor: ACTOR, action: 'APPLICATION_SUBMITTED', result: 'ok', summary: `${r.company} confirmed the application by email` });
        await emitEvent(tx, { applicationId: r.id, jobId: r.jobId, actor: ACTOR, action: 'SUBMISSION_CONFIRMED', result: 'ok', summary: 'Confirmation email found after the security-code step' });
      });
      submitted++;
      continue;
    }
    await recordExpired(db, {
      applicationId: r.id, jobId: r.jobId, company: r.company, from,
      why: 'the security-code page was never completed (no browser window holds it any more) and no confirmation email arrived',
    });
    expired++;
  }
  return { submitted, expired };
}

export function createVerificationResumeStage(deps: VerificationResumeDeps = {}): TickStage {
  return {
    name: 'verification-resume',
    enabled: (s) => s.stages.applications,
    async tick(ctx: StageContext) {
      return { counters: await settleUnwatched(ctx.db, deps) };
    },
  };
}

export const verificationResumeStage = createVerificationResumeStage();
