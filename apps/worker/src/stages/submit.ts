// M5 submit stage. THE ONLY CODE PATH THAT CLICKS SUBMIT.
//
// Invariants (read before changing anything):
//  1. A click is reachable only after: kill switch on, caps ok, HMAC secret present, a non-revoked approval whose
//     HMAC verifies and whose package hash equals applications.review_package_hash, and a deterministic re-fill
//     whose read-back package hashes to EXACTLY the approved hash.
//  2. Intent is logged first: APPROVED→SUBMITTING (with a watchdog lease) + submission_attempts row, one transaction.
//     A second attempt for the same approval never submits.
//  3. clicked_at is committed BEFORE the click (together with a lease refresh and a fresh kill-switch read).
//  4. From the moment SUBMITTING is entered, process() never throws: anything after clicked_at is
//     SUBMISSION_UNCONFIRMED (never retried); anything before it is aborted_pre_click → READY_FOR_REVIEW
//     (or BLOCKED_CAPTCHA). The runner's failAttempt can never see an error from inside SUBMITTING.
//  5. SUBMITTING is never claimable; a stale SUBMITTING row is reaped by expireStaleSubmissions → UNCONFIRMED.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  packageHash,
  verifyApprovalToken,
  type AtsAdapter,
  type Evidence,
  type ReviewPackage,
} from '@career-ops/core';
import { greenhouseAdapter, leverAdapter, ashbyAdapter, workableAdapter, gemAdapter, linkedinEasyApplyAdapter, indeedApplyAdapter, workdayAdapter, eightfoldAdapter, phenomAdapter, detectBlock, enterSecurityCode, guardSubmit } from '@career-ops/apply';
import { notifyDesktop } from '../notify.ts';
import { bindBoardBudget } from '../browser/board-store.ts';
import { bindWorkday } from '../browser/workday.ts';
import { getBrowserSessions } from '../browser/session.ts';
import {
  createHumanTask,
  emitEvent,
  getSettings,
  resolveHumanTask,
  schema,
  transitionApplication,
  type Application,
  type Db,
} from '@career-ops/db';
import { DeferError, type RowStage, type StageContext } from '../stage.ts';
import { emailAdapter } from '../email-apply.ts';
import { confirmationEmailSince, verificationEmailSince } from './mail-sync.ts';
import { isParked, markAwaiting, park, requestCode, type ParkDeps } from './submit/parked.ts';
import {
  allowedProtocols as defaultProtocols,
  buildActualPackage,
  latestApproval,
  loadFillInputs,
  openPageViaSessions,
  saveArtifact,
  type AdapterMap,
  type FillInputs,
  type OpenPage,
  type SubmitPage,
} from './submit/shared.ts';

const { applications, approvals, humanTasks, jobs, submissionAttempts } = schema;

export type { OpenPage, SubmitPage } from './submit/shared.ts';

const ACTOR = 'stage:submit' as const;
const SUBMIT_LEASE_MS = 25 * 60_000; // covers the in-place wait while the candidate ticks a visible "verify you are human" box
const MIN_SECRET_LEN = 32;
const SUBMIT_LOCK_KEY = 7_770_001; // advisory lock serialising every intent-log transaction (cap checks)
const DAY_MS = 24 * 3600_000;
/** An approval older than this is stale: the human must re-approve. */
export const APPROVAL_TTL_MS = 24 * 3600_000;

export interface SubmitDeps {
  /** Opens a page in a persistent per-ATS-domain browser context (W11's session manager, or a test helper). */
  openPage?: OpenPage;
  adapters?: AdapterMap;
  getSecret?: () => string | undefined;
  /** Default ['https:']. Tests allow 'file:'. */
  allowedProtocols?: readonly string[];
  headed?: () => boolean;
  /** How long to wait for confirmation evidence after the click. Default 30s. */
  outcomeTimeoutMs?: number;
  detectBlock?: (page: any) => Promise<{ kind: 'captcha' | 'auth' | 'unsupported'; detail: string } | null>;
  /** How long a parked page waits for the candidate's emailed security code, and how long the page waits while they
   *  tick a visible "verify you are human" box (0 = do not wait). Default 30 min / 15 min. */
  codeWaitMs?: number;
  /** Did the employer email a confirmation since the click? (Gmail headers only.) */
  confirmationSince?: (company: string, since: Date) => Promise<boolean>;
  /** The security-code email's headers once it arrived (never its body), for a timely alert. */
  codeEmailArrived?: (company: string, since: Date) => Promise<{ from: string; subject: string; date: Date } | null>;
  /** Poll interval of the parked-page watcher. */
  parkPollMs?: number;
  /** Types a candidate-supplied security code into the page and re-submits. */
  enterSecurityCode?: (page: any, code: string) => Promise<boolean>;
  /** Desktop notification (best effort). */
  notify?: (title: string, body: string) => void;
  /** Test seams only. */
  hooks?: { afterClickedAt?: () => Promise<void> | void; afterFill?: () => Promise<void> | void };
}

let configured: SubmitDeps = {};
/** The orchestrator wires W11's session manager here: configureSubmitStage({ openPage }). */
export function configureSubmitStage(deps: SubmitDeps): void {
  configured = { ...configured, ...deps };
}

const DEFAULT_ADAPTERS: AdapterMap = { greenhouse: greenhouseAdapter, lever: leverAdapter, ashby: ashbyAdapter, workable: workableAdapter, gem: gemAdapter, email: emailAdapter, linkedin: linkedinEasyApplyAdapter, indeed: indeedApplyAdapter, workday: workdayAdapter, eightfold: eightfoldAdapter, phenom: phenomAdapter };

/** Every ATS the submit stage can send to (also used by apply:finish). */
export const submitAdapters = (): AdapterMap => DEFAULT_ADAPTERS;

class PreClickAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreClickAbort';
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);
const isConcurrent = (e: unknown) => e instanceof Error && e.name === 'ConcurrentTransitionError';

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
}

function utcDayStart(d = new Date()): Date {
  const s = new Date(d);
  s.setUTCHours(0, 0, 0, 0);
  return s;
}

export { CODE_TASK_TYPE } from './submit/parked.ts';

/** Click-bearing (or still in-flight) attempts since `since`, optionally for one company, excluding one application. */
async function countAttempts(q: Db, o: { since: Date; company?: string; excludeApplicationId?: string }): Promise<number> {
  const res = await q.execute(sql`
    SELECT count(*)::int AS n
    FROM submission_attempts a
    JOIN applications p ON p.id = a.application_id
    JOIN jobs j ON j.id = p.job_id
    WHERE a.started_at >= ${o.since.toISOString()}::timestamptz
      AND (a.clicked_at IS NOT NULL OR a.result IS NULL)
      ${o.company ? sql`AND lower(j.company) = lower(${o.company})` : sql``}
      ${o.excludeApplicationId ? sql`AND a.application_id <> ${o.excludeApplicationId}::uuid` : sql``}
  `);
  return Number(rowsOf(res)[0]?.n ?? 0);
}

async function revokeApprovals(q: Db, applicationId: string, why: string): Promise<void> {
  const rows = await q
    .update(approvals)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(approvals.applicationId, applicationId), isNull(approvals.revokedAt)))
    .returning({ id: approvals.id });
  if (rows.length > 0) {
    await emitEvent(q, { applicationId, actor: ACTOR, action: 'APPROVAL_REVOKED', result: 'ok', summary: `Approval revoked: ${why}`, evidence: { approvals: rows.map((r) => r.id) } });
  }
}

async function resolveTaskByKey(db: Db, dedupeKey: string, note: string): Promise<void> {
  const [t] = await db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, dedupeKey), eq(humanTasks.status, 'open')));
  if (t) await resolveHumanTask(db, t.id, { resolution: { note }, by: 'system', status: 'done' });
}

/** APPROVED → READY_FOR_REVIEW (a guard failed before anything was attempted). Voids the approval. */
async function sendBackFromApproved(db: Db, app: Application, reason: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await transitionApplication(tx, {
        applicationId: app.id,
        from: 'APPROVED',
        to: 'READY_FOR_REVIEW',
        actor: ACTOR,
        reasonDetail: reason,
        summary: `Submission refused: ${reason}`,
        action: 'HUMAN_REVIEW_REQUIRED',
        result: 'rejected',
      });
      await revokeApprovals(tx, app.id, reason);
      await createHumanTask(tx, {
        type: 'APPROVE_SUBMISSION',
        title: 'Approval no longer valid — review again before submitting',
        reason,
        jobId: app.jobId,
        applicationId: app.id,
        dedupeKey: `submit-refused:${app.id}`,
      });
    });
  } catch (e) {
    if (!isConcurrent(e)) throw e;
  }
}

type IntentResult =
  | { kind: 'go'; attemptId: string; attemptNo: number }
  | { kind: 'cap_daily' }
  | { kind: 'cap_company'; reason: string }
  | { kind: 'duplicate_unconfirmed' }
  | { kind: 'duplicate_unused'; reason: string };

export function createSubmitStage(own: SubmitDeps = {}): RowStage<'applications'> {
  const dep = (rootDirForSessions: string): Required<Omit<SubmitDeps, 'openPage' | 'hooks' | 'codeWaitMs'>> & Pick<SubmitDeps, 'openPage' | 'hooks' | 'codeWaitMs'> => {
    const m = { ...configured, ...own };
    return {
      openPage: m.openPage ?? openPageViaSessions(() => getBrowserSessions(rootDirForSessions)),
      adapters: m.adapters ?? DEFAULT_ADAPTERS,
      getSecret: m.getSecret ?? (() => process.env.APPROVAL_HMAC_SECRET),
      allowedProtocols: m.allowedProtocols ?? defaultProtocols(),
      headed: m.headed ?? (() => process.env.CAREER_OPS_HEADED === '1'),
      outcomeTimeoutMs: m.outcomeTimeoutMs ?? 30_000,
      detectBlock: m.detectBlock ?? detectBlock,
      codeWaitMs: m.codeWaitMs,
      confirmationSince: m.confirmationSince ?? confirmationEmailSince,
      codeEmailArrived: m.codeEmailArrived ?? ((company: string, since: Date) => verificationEmailSince(company, since)),
      parkPollMs: m.parkPollMs ?? 3000,
      enterSecurityCode: m.enterSecurityCode ?? enterSecurityCode,
      notify: m.notify ?? notifyDesktop,
      hooks: m.hooks,
    };
  };

  return {
    name: 'submit',
    table: 'applications',
    input: 'APPROVED',
    batchSize: 1,
    leaseMs: SUBMIT_LEASE_MS,
    enabled: (s) => s.stages.applications,

    async process(row: Application, ctx: StageContext): Promise<void> {
      const d = dep(ctx.rootDir);
      const db = ctx.db;
      bindBoardBudget(db); // in-platform adapters count against / read the platform's daily envelope in the DB
      bindWorkday(ctx.rootDir); // Workday: the fill below signs in with the stored (encrypted) tenant credentials

      // ── 0. Guards ─────────────────────────────────────────────────────────
      const [app] = await db.select().from(applications).where(eq(applications.id, row.id));
      if (!app || app.status !== 'APPROVED') {
        ctx.log('submit: row is no longer APPROVED; nothing to do', { id: row.id, status: app?.status });
        return;
      }

      // 0a. kill switch (fresh read, not the runner's snapshot): row stays APPROVED, nothing is lost.
      const settings = await getSettings(db);
      if (!settings.submitEnabled) {
        await createHumanTask(db, {
          type: 'SETUP',
          title: 'Submissions are switched off — enable in Settings to send approved applications',
          reason: 'Approved applications are waiting. The global submit kill switch is off.',
          dedupeKey: 'submit-disabled',
        });
        throw new DeferError('submissions are switched off', 15 * 60_000);
      }
      await resolveTaskByKey(db, 'submit-disabled', 'submissions enabled');

      // A page of this ATS is parked waiting for a security code: its browser profile is in use, so wait.
      if (isParked(app.ats)) throw new DeferError(`a ${app.ats} application is waiting for its security code`, 2 * 60_000);

      const adapter: AtsAdapter | undefined = d.adapters[app.ats];
      if (!adapter) return sendBackFromApproved(db, app, `no submit adapter for ATS "${app.ats}"`);
      if (!d.openPage) throw new DeferError('submit stage has no browser session wired (openPage)', 15 * 60_000);

      // 0b. daily cap → wait for the next UTC day.
      const dayStart = utcDayStart();
      if (settings.submissions.maxPerDay > 0 && (await countAttempts(db, { since: dayStart })) >= settings.submissions.maxPerDay) {
        throw new DeferError('daily submission cap reached', Math.max(60_000, dayStart.getTime() + DAY_MS - Date.now() + 30_000));
      }

      // 0c. per-company cap (settings.submissions.companyWindowDays).
      const [job] = await db.select().from(jobs).where(eq(jobs.id, app.jobId));
      if (!job) return sendBackFromApproved(db, app, 'job row missing');
      const windowDays = settings.submissions.companyWindowDays;
      const companyCount = await countAttempts(db, { since: new Date(Date.now() - windowDays * DAY_MS), company: job.company, excludeApplicationId: app.id });
      if (settings.submissions.maxPerCompanyPer30Days > 0 && companyCount >= settings.submissions.maxPerCompanyPer30Days) {
        return sendBackFromApproved(db, app, `per-company cap reached (${companyCount} in ${windowDays} days for ${job.company})`);
      }

      // 0d. HMAC secret.
      const secret = d.getSecret();
      if (!secret || secret.length < MIN_SECRET_LEN) {
        await createHumanTask(db, {
          type: 'SETUP',
          title: 'APPROVAL_HMAC_SECRET is missing — run `npm start` once to generate it',
          reason: 'Approvals cannot be verified without the signing secret, so nothing is submitted.',
          dedupeKey: 'submit-secret-missing',
        });
        throw new DeferError('APPROVAL_HMAC_SECRET missing or too short', 15 * 60_000);
      }

      // ── 1. Approval: latest non-revoked, HMAC-valid, bound to the stored review package ──
      const approval = await latestApproval(db, app.id);
      if (!approval) return sendBackFromApproved(db, app, 'no valid approval on record');
      const validToken = verifyApprovalToken(
        secret,
        { applicationId: app.id, packageHash: approval.packageHash, approver: approval.approver, approvedAt: approval.approvedAt.toISOString() },
        approval.tokenHmac,
      );
      const storedOk =
        !!app.reviewPackage && !!app.reviewPackageHash && packageHash(app.reviewPackage as unknown as ReviewPackage) === app.reviewPackageHash;
      if (!validToken || approval.packageHash !== app.reviewPackageHash || !storedOk) {
        return sendBackFromApproved(db, app, 'approval invalid or stale');
      }
      if (Date.now() - approval.approvedAt.getTime() > APPROVAL_TTL_MS) {
        return sendBackFromApproved(db, app, 'approval expired — re-approve');
      }

      // ── 2. Intent log (one transaction) ───────────────────────────────────
      let intent: IntentResult;
      try {
        intent = await db.transaction(async (tx): Promise<IntentResult> => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${SUBMIT_LOCK_KEY})`);
          // CAS first: whoever wins the row lock proceeds; the loser sees SUBMITTING and throws ConcurrentTransitionError.
          // Attempts verified as NOT sent (apply:resend: the page never left the form, no confirmation email) don't count.
          const all = await tx.select().from(submissionAttempts).where(eq(submissionAttempts.applicationId, app.id));
          const prior = all.filter((p) => p.result !== 'not_sent');
          const sameApproval = prior.some((p) => p.approvalId === approval.id);
          const anyClicked = prior.some((p) => p.clickedAt !== null || p.result === 'submitted' || p.result === 'unconfirmed');
          if (sameApproval || anyClicked) {
            // A previous attempt happened. Never auto-resubmit.
            if (anyClicked || prior.some((p) => p.approvalId === approval.id && p.result === null)) {
              await transitionApplication(tx, {
                applicationId: app.id, from: 'APPROVED', to: 'SUBMITTING', actor: ACTOR,
                lease: { owner: ctx.owner, until: new Date(Date.now() + SUBMIT_LEASE_MS) },
                reasonDetail: 'duplicate attempt detected', summary: 'Duplicate submission attempt detected; moving to unconfirmed',
                action: 'SUBMIT_ATTEMPT_STARTED', result: 'blocked',
              });
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMITTING', to: 'SUBMISSION_UNCONFIRMED', actor: ACTOR,
                reasonDetail: 'a previous submit attempt exists; never auto-resubmitted', summary: 'Refused to resubmit: a previous attempt exists',
                action: 'SUBMISSION_UNCONFIRMED', result: 'blocked',
              });
              await createHumanTask(tx, {
                type: 'SUBMISSION_UNCONFIRMED',
                title: 'Confirm whether the application was submitted',
                question: 'Check your email/portal. A previous submit attempt exists, so the agent will not submit again.',
                reason: 'Duplicate submission guard',
                jobId: app.jobId, applicationId: app.id, dedupeKey: `submission_unconfirmed:${app.id}`,
              });
              return { kind: 'duplicate_unconfirmed' };
            }
            return { kind: 'duplicate_unused', reason: 'this approval was already used by an earlier attempt' };
          }

          // Caps re-checked under the global lock (two workers cannot both slip under the limit).
          if (settings.submissions.maxPerDay > 0 && (await countAttempts(tx, { since: dayStart })) >= settings.submissions.maxPerDay) return { kind: 'cap_daily' };
          const c = await countAttempts(tx, { since: new Date(Date.now() - windowDays * DAY_MS), company: job.company, excludeApplicationId: app.id });
          if (settings.submissions.maxPerCompanyPer30Days > 0 && c >= settings.submissions.maxPerCompanyPer30Days) return { kind: 'cap_company', reason: `per-company cap reached (${c} in ${windowDays} days for ${job.company})` };

          await transitionApplication(tx, {
            applicationId: app.id, from: 'APPROVED', to: 'SUBMITTING', actor: ACTOR,
            lease: { owner: ctx.owner, until: new Date(Date.now() + SUBMIT_LEASE_MS) },
            summary: 'Submission attempt started', action: 'SUBMIT_ATTEMPT_STARTED',
          });
          // Numbered after every earlier attempt, not_sent ones included (they stay as history).
          const attemptNo = all.reduce((m, p) => Math.max(m, p.attemptNo), 0) + 1;
          const [att] = await tx
            .insert(submissionAttempts)
            .values({ applicationId: app.id, attemptNo, approvalId: approval.id })
            .returning({ id: submissionAttempts.id });
          return { kind: 'go', attemptId: att!.id, attemptNo };
        });
      } catch (e) {
        // Lost the race (another worker/human moved the row) or hit the UNIQUE(application_id, attempt_no): not ours to submit.
        const unique = e instanceof Error && /unique|duplicate key/i.test(e.message);
        if (isConcurrent(e) || unique) {
          ctx.log('submit: another worker owns this attempt', { id: app.id });
          return;
        }
        throw e; // still APPROVED (the transaction rolled back): the runner may retry
      }
      if (intent.kind === 'cap_daily') throw new DeferError('daily submission cap reached', Math.max(60_000, dayStart.getTime() + DAY_MS - Date.now() + 30_000));
      if (intent.kind === 'cap_company' || intent.kind === 'duplicate_unused') return sendBackFromApproved(db, app, intent.reason);
      if (intent.kind === 'duplicate_unconfirmed') return;

      // ── From here the row is SUBMITTING. Nothing below may throw. ─────────
      const { attemptId } = intent;
      let phase: 'pre' | 'armed' | 'post' = 'pre';
      let inputs: FillInputs | null = null;
      let opened: SubmitPage | null = null;
      let traceOn = false;
      let headedWindow = false;
      let parkedPage = false; // the open page was handed to the parked-page watcher: do not close it here
      let tmpDir: string | null = null;
      const evidenceSoFar: Record<string, unknown> = { attemptNo: intent.attemptNo };

      const collectArtifacts = async (): Promise<string[]> => {
        const shas: string[] = [];
        if (!opened) return shas;
        try {
          const png = (await opened.page.screenshot({ fullPage: true })) as Buffer;
          const sha = await saveArtifact(db, ctx.rootDir, 'screenshot', png, 'png');
          evidenceSoFar.screenshotSha = sha;
          shas.push(sha);
        } catch (e) {
          evidenceSoFar.screenshotError = errMsg(e);
        }
        if (traceOn) {
          traceOn = false;
          try {
            tmpDir = tmpDir ?? mkdtempSync(join(tmpdir(), 'career-ops-trace-'));
            const zip = join(tmpDir, 'trace.zip');
            await opened.stopTrace(zip);
            const sha = await saveArtifact(db, ctx.rootDir, 'trace', readFileSync(zip), 'zip');
            evidenceSoFar.traceSha = sha;
            shas.push(sha);
          } catch (e) {
            evidenceSoFar.traceError = errMsg(e);
          }
        }
        return shas;
      };

      const screenshotLinks = () =>
        typeof evidenceSoFar.screenshotSha === 'string' ? [{ label: 'Screenshot', href: `/files/artifact/${evidenceSoFar.screenshotSha}` }] : [];

      /** Pre-click abort (or captcha/auth block): attempt closed, row leaves SUBMITTING. */
      const abortPreClick = async (reason: string, blocked: null | { kind: 'captcha' | 'auth'; detail: string }) => {
        const shas = await collectArtifacts();
        try {
          await db.transaction(async (tx) => {
            await tx
              .update(submissionAttempts)
              .set({ finishedAt: sql`now()`, result: blocked ? 'blocked' : 'aborted_pre_click', evidence: { ...evidenceSoFar, reason } })
              .where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.clickedAt)));
            if (blocked) {
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMITTING', to: 'BLOCKED_CAPTCHA', actor: ACTOR,
                reasonDetail: `${blocked.kind}: ${blocked.detail}`, summary: `Submission blocked (${blocked.kind}) before click`,
                action: 'HUMAN_REVIEW_REQUIRED', result: 'blocked', evidence: { artifacts: shas },
              });
              await createHumanTask(tx, {
                type: blocked.kind === 'auth' ? 'AUTH_REQUIRED' : 'CAPTCHA',
                title: 'Finish in browser',
                question:
                  `The ${blocked.kind === 'auth' ? 'login wall' : 'CAPTCHA'} stopped the agent before submitting. Nothing was sent. ` +
                  `Run: npm run apply:finish -- --application ${app.id}  — it opens a visible browser with the form filled; solve the challenge and click Submit yourself, then close the window.`,
                reason: blocked.detail, links: screenshotLinks(), jobId: app.jobId, applicationId: app.id, dedupeKey: `finish:${app.id}`,
              });
            } else {
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMITTING', to: 'READY_FOR_REVIEW', actor: ACTOR,
                reasonDetail: reason, summary: `Submission aborted before click: ${reason}`,
                action: 'HUMAN_REVIEW_REQUIRED', result: 'rejected', evidence: { artifacts: shas },
              });
              await revokeApprovals(tx, app.id, reason);
              await createHumanTask(tx, {
                type: 'APPROVE_SUBMISSION',
                title: 'Submission aborted before sending — review again',
                reason, links: screenshotLinks(), jobId: app.jobId, applicationId: app.id, dedupeKey: `submit-abort:${app.id}`,
              });
            }
          });
        } catch (e) {
          if (!isConcurrent(e)) ctx.log('submit: pre-click abort could not be recorded (lease watchdog will reap)', { id: app.id, error: errMsg(e) });
        }
      };

      /** After (or possibly after) the click without proof: UNCONFIRMED, never retried. */
      const markUnconfirmed = async (reason: string) => {
        const shas = await collectArtifacts();
        try {
          await db.transaction(async (tx) => {
            await tx
              .update(submissionAttempts)
              .set({ finishedAt: sql`now()`, result: 'unconfirmed', evidence: { ...evidenceSoFar, reason } })
              .where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.result)));
            await transitionApplication(tx, {
              applicationId: app.id, from: 'SUBMITTING', to: 'SUBMISSION_UNCONFIRMED', actor: ACTOR,
              reasonDetail: reason, summary: `Submission unconfirmed: ${reason}`,
              action: 'SUBMISSION_UNCONFIRMED', result: 'blocked', evidence: { artifacts: shas },
            });
            await createHumanTask(tx, {
              type: 'SUBMISSION_UNCONFIRMED',
              title: 'Check your email/portal for a confirmation',
              question: 'The agent clicked Submit but could not confirm it. It will NOT retry. Check your email or the company portal, then resolve this task.',
              reason, links: screenshotLinks(), jobId: app.jobId, applicationId: app.id, dedupeKey: `submission_unconfirmed:${app.id}`,
            });
          });
        } catch (e) {
          if (!isConcurrent(e)) ctx.log('submit: unconfirmed state could not be recorded (lease watchdog will reap)', { id: app.id, error: errMsg(e) });
        }
      };

      const markSubmitted = async (ev: Evidence) => {
        const full = { ...evidenceSoFar, confirmationText: ev.confirmationText, referenceNumber: ev.referenceNumber, finalUrl: ev.finalUrl };
        const shas = [evidenceSoFar.screenshotSha, evidenceSoFar.traceSha].filter((x): x is string => typeof x === 'string');
        await db.transaction(async (tx) => {
          await tx.update(submissionAttempts).set({ finishedAt: sql`now()`, result: 'submitted', evidence: full }).where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.result)));
          const [cur] = await tx.select({ status: applications.status }).from(applications).where(eq(applications.id, app.id));
          // Normally SUBMITTING; if the watchdog reaped us first, captured evidence may still promote UNCONFIRMED → SUBMITTED.
          const from = cur?.status === 'SUBMISSION_UNCONFIRMED' ? 'SUBMISSION_UNCONFIRMED' : 'SUBMITTING';
          await transitionApplication(tx, {
            applicationId: app.id, from, to: 'SUBMITTED', actor: ACTOR,
            summary: `Application submitted${ev.referenceNumber ? ` (ref ${ev.referenceNumber})` : ''}`,
            action: 'APPLICATION_SUBMITTED', result: 'ok', evidence: { ...full, artifacts: shas },
          });
          await emitEvent(tx, { applicationId: app.id, jobId: app.jobId, actor: ACTOR, action: 'SUBMISSION_CONFIRMED', result: 'ok', summary: 'Confirmation evidence captured', evidence: { ...full, artifacts: shas } });
        });
        await resolveTaskByKey(db, `submission_unconfirmed:${app.id}`, 'confirmed by captured evidence').catch(() => undefined);
      };

      try {
        // ── 3. Re-fill deterministically from stored values; the read-back must hash to the approved package ──
        inputs = await loadFillInputs(db, app, { allowedProtocols: d.allowedProtocols });
        // Settings → "Show the browser while the agent submits" (default on): the user watches the submission live.
        headedWindow = d.headed() || settings.watchSubmissions;
        opened = await d.openPage(app.ats, { headed: headedWindow });
        try {
          await opened.startTrace();
          traceOn = true;
        } catch {
          /* tracing is evidence, not a precondition */
        }
        const fill = await adapter.fill(opened.page, inputs.schema, inputs.values, inputs.files);
        await d.hooks?.afterFill?.();
        if (fill.blocked) {
          if (fill.blocked.kind === 'captcha' || fill.blocked.kind === 'auth') {
            await abortPreClick(`${fill.blocked.kind}: ${fill.blocked.detail}`, { kind: fill.blocked.kind, detail: fill.blocked.detail });
            return;
          }
          throw new PreClickAbort(`form not fillable (${fill.blocked.kind}): ${fill.blocked.detail}`);
        }
        const actual = buildActualPackage(app, inputs, fill.results);
        const actualHash = packageHash(actual);
        if (actualHash !== approval.packageHash) {
          const approved = app.reviewPackage as unknown as ReviewPackage;
          const diff = [
            ...Object.keys({ ...approved.fields, ...actual.fields }).filter((k) => approved.fields?.[k] !== actual.fields[k]).map((k) => `field:${k}`),
            ...Object.keys({ ...approved.documents, ...actual.documents }).filter((k) => approved.documents?.[k] !== actual.documents[k]).map((k) => `document:${k}`),
            ...(approved.applyUrl !== actual.applyUrl ? ['applyUrl'] : []),
          ];
          throw new PreClickAbort(`content differs from what was approved (${diff.slice(0, 8).join(', ') || 'hash'})`);
        }

        // ── 3b. Page guard (host, no navigation, one application form + button, no unaccounted pre-filled controls) ──
        {
          const problem = adapter.guard ? await adapter.guard(opened.page) : await guardSubmit(opened.page);
          if (problem) throw new PreClickAbort(problem);
        }

        // ── 4. Arm: fresh kill-switch read, lease refresh and clicked_at, committed BEFORE the click ──
        phase = 'armed';
        const gate = await db.transaction(async (tx): Promise<{ ok: true } | { ok: false; reason: string }> => {
          const s = await getSettings(tx);
          if (!s.submitEnabled) return { ok: false, reason: 'submissions were switched off before the click' };
          const lease = await tx
            .update(applications)
            .set({ leaseUntil: sql`now() + make_interval(secs => ${SUBMIT_LEASE_MS / 1000}::float8)` })
            .where(and(eq(applications.id, app.id), eq(applications.status, 'SUBMITTING'), eq(applications.leaseOwner, ctx.owner)))
            .returning({ id: applications.id });
          if (lease.length === 0) return { ok: false, reason: 'submission lease was lost before the click' };
          const armedRow = await tx
            .update(submissionAttempts)
            .set({ clickedAt: sql`now()` })
            .where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.clickedAt), isNull(submissionAttempts.result)))
            .returning({ id: submissionAttempts.id });
          if (armedRow.length === 0) return { ok: false, reason: 'attempt row is not open' };
          await emitEvent(tx, { applicationId: app.id, jobId: app.jobId, actor: ACTOR, action: 'SUBMIT_CLICKED', result: 'ok', summary: 'About to click Submit', evidence: { attemptNo: intent.attemptNo, packageHash: approval.packageHash } });
          return { ok: true };
        });
        if (!gate.ok) {
          phase = 'pre'; // clicked_at was NOT written (the transaction returned without updating it)
          throw new PreClickAbort(gate.reason);
        }
        await d.hooks?.afterClickedAt?.();

        // ── Click ─────────────────────────────────────────────────────────────
        phase = 'post';
        try {
          await adapter.submit(opened.page); // re-verifies the page and throws SubmitGuardError BEFORE clicking if anything changed
        } catch (e) {
          if (!(e instanceof Error) || e.name !== 'SubmitGuardError') throw e;
          // Nothing was clicked: un-arm so this is a clean pre-click abort.
          await db.update(submissionAttempts).set({ clickedAt: null }).where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.result)));
          phase = 'pre';
          throw new PreClickAbort(e.message);
        }

        // ── 5. Outcome ────────────────────────────────────────────────────────
        const pollEvidence = async (ms: number): Promise<Evidence | null> => {
          const deadline = Date.now() + ms;
          for (;;) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return null;
            try {
              const ev = await Promise.race([adapter.detectOutcome(opened!.page), sleep(remaining).then(() => null)]);
              if (ev && (ev.confirmationText || ev.referenceNumber || ev.finalUrl !== inputs!.schema.applyUrl)) return ev;
            } catch {
              /* page may be mid-navigation; poll again */
            }
            await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
          }
        };
        let evidence: Evidence | null = await pollEvidence(d.outcomeTimeoutMs);
        let block = evidence ? null : await d.detectBlock(opened.page).catch(() => null);

        // An emailed security code: park the filled page (it stays open, watched in the background) and move on. The
        // CANDIDATE supplies the code (dashboard box or the open window); the agent never reads that email itself.
        const codeWaitMs = d.codeWaitMs ?? 30 * 60_000;
        if (block && block.kind === 'captcha' && /security code/.test(block.detail) && codeWaitMs > 0) {
          const shot = (await opened.page.screenshot({ fullPage: true }).catch(() => null)) as Buffer | null;
          if (shot) evidenceSoFar.screenshotSha = await saveArtifact(db, ctx.rootDir, 'screenshot', shot, 'png').catch(() => undefined);
          const [jr] = await db.select({ company: jobs.company }).from(jobs).where(eq(jobs.id, app.jobId));
          const company = jr?.company ?? 'Greenhouse';
          await markAwaiting(db, { applicationId: app.id, attemptId, company, evidence: evidenceSoFar, detail: block.detail });
          const taskId = await requestCode(db, { applicationId: app.id, jobId: app.jobId, company, minutes: Math.max(1, Math.round(codeWaitMs / 60_000)), notify: d.notify });
          const parkDeps: ParkDeps = {
            detectBlock: d.detectBlock, enterSecurityCode: d.enterSecurityCode, notify: d.notify, confirmationSince: d.confirmationSince,
            codeEmailArrived: d.codeEmailArrived, outcomeTimeoutMs: d.outcomeTimeoutMs, pollMs: d.parkPollMs,
          };
          park(db, {
            applicationId: app.id, jobId: app.jobId, attemptId, company, ats: app.ats, applyUrl: inputs.schema.applyUrl,
            clickedAt: new Date(), deadline: Date.now() + codeWaitMs, opened, adapter, evidence: { ...evidenceSoFar }, taskId,
          }, parkDeps, ctx.signal);
          parkedPage = true;
          ctx.log('submit: parked at the security-code step; continuing with other work', { id: app.id, company });
          return;
        }
        // Any other human check ("Verify you are human" box) in a VISIBLE window: keep the filled page open, tell the
        // candidate, and watch for the confirmation while THEY complete the check. The agent never touches it.
        const tickWaitMs = d.codeWaitMs ?? 15 * 60_000;
        if (!evidence && block && block.kind === 'captcha' && !/security code/.test(block.detail) && headedWindow && tickWaitMs > 0) {
          const [jr] = await db.select({ company: jobs.company }).from(jobs).where(eq(jobs.id, app.jobId));
          const company = jr?.company ?? 'Application';
          const minutes = Math.max(1, Math.round(tickWaitMs / 60_000));
          const taskId = await createHumanTask(db, {
            type: 'HUMAN_CHECK',
            title: `${company}: tick "I'm human" in the open browser window`,
            question: `The form is filled and Submit was pressed. The site shows a "verify you are human" box in the Career-Ops browser window. Complete it within ${minutes} minutes; the agent records the application as soon as the site confirms it.`,
            reason: block.detail, jobId: app.jobId, applicationId: app.id, dedupeKey: `humancheck:${app.id}`,
          });
          d.notify(`${company}: one click needed`, `Tick "Verify you are human" in the open Career-Ops browser window (${minutes} min).`);
          evidence = await pollEvidence(tickWaitMs);
          block = evidence ? null : await d.detectBlock(opened.page).catch(() => null);
          await db.update(humanTasks).set({ status: evidence ? 'done' : 'skipped', resolvedAt: new Date(), resolvedBy: ACTOR, resolution: evidence ? { confirmed: true } : { timedOut: true } }).where(and(eq(humanTasks.id, taskId), eq(humanTasks.status, 'open')));
        }
        // The site's own refusal ("X is required") and Ashby's silent reCAPTCHA refusal are read NOW, while the page is
        // certainly open (collecting artifacts below can find it closed).
        const rejectedNow = evidence ? [] : ((await adapter.formRejected?.(opened.page).catch(() => [] as string[])) ?? []);
        // Ashby's invisible reCAPTCHA can refuse silently: no challenge window and no error, the form and its Submit button
        // simply stay on screen and nothing is sent (seen in traces: no submit request after the click). That is a human
        // check, not an unconfirmed send: the candidate finishes it (apply:finish). The agent never tries to pass it.
        if (!evidence && !block && app.ats === 'ashby' && rejectedNow.length === 0) {
          const page = opened.page as { locator: (s: string) => { count: () => Promise<number> } };
          const stillForm = await page.locator('button.ashby-application-form-submit-button').count().catch(() => 0);
          const recaptcha = await page.locator('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"]').count().catch(() => 0);
          if (stillForm > 0 && recaptcha > 0) {
            block = { kind: 'captcha', detail: "Ashby's invisible reCAPTCHA did not let the submission through (the form is still on screen; nothing was sent)" };
          }
        }
        await collectArtifacts();
        if (evidence) {
          evidence = { ...evidence, screenshotSha: (evidenceSoFar.screenshotSha as string | undefined) ?? null, traceSha: (evidenceSoFar.traceSha as string | undefined) ?? null };
          await markSubmitted(evidence);
          return;
        }
        // No evidence. A CAPTCHA that appeared AFTER the click means the human has to finish (and check for a duplicate).
        if (block && block.kind === 'captcha') {
          try {
            await db.transaction(async (tx) => {
              await tx.update(submissionAttempts).set({ finishedAt: sql`now()`, result: 'blocked', evidence: { ...evidenceSoFar, reason: block.detail } }).where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.result)));
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMITTING', to: 'BLOCKED_CAPTCHA', actor: ACTOR,
                reasonDetail: `captcha after click: ${block.detail}`, summary: 'CAPTCHA appeared after the click; human must finish',
                action: 'HUMAN_REVIEW_REQUIRED', result: 'blocked', evidence: { artifacts: [evidenceSoFar.screenshotSha, evidenceSoFar.traceSha].filter(Boolean) },
              });
              await createHumanTask(tx, {
                type: 'CAPTCHA', title: /security code/.test(block.detail) ? 'Enter the emailed security code to send it' : 'Finish in browser',
                question:
                  `A human check (${block.detail}) appeared after the agent clicked Submit; the application was probably NOT sent. First check your email for a confirmation. ` +
                  `If there is none, run: npm run apply:finish -- --application ${app.id} — the form opens filled; click Submit, enter the code from your email (or solve the challenge), then close the window.`,
                reason: block.detail, links: screenshotLinks(), jobId: app.jobId, applicationId: app.id, dedupeKey: `finish:${app.id}`,
              });
            });
          } catch (e) {
            if (!isConcurrent(e)) await markUnconfirmed(`captcha after click; state not recorded: ${errMsg(e)}`);
          }
          return;
        }
        // The site refused the form (its own "X is required" messages, same form and button still there): nothing was
        // sent. The first time, redo it (the form is read again, which picks up fields the first read missed). A second
        // refusal goes to the candidate, so a form the agent cannot complete is never retried in a loop.
        const rejected = rejectedNow.length > 0 ? rejectedNow : ((await adapter.formRejected?.(opened.page).catch(() => [] as string[])) ?? []);
        if (rejected.length > 0) {
          const reason = `the site refused the form: ${rejected.slice(0, 5).join('; ')}`;
          const earlier = await db
            .select({ id: submissionAttempts.id })
            .from(submissionAttempts)
            .where(and(eq(submissionAttempts.applicationId, app.id), eq(submissionAttempts.result, 'not_sent'), sql`${submissionAttempts.evidence} ? 'formRejected'`))
            .limit(1);
          if (earlier.length > 0) {
            await markUnconfirmed(`${reason} (again; not retried)`);
            return;
          }
          const shas = await collectArtifacts();
          try {
            await db.transaction(async (tx) => {
              await tx
                .update(submissionAttempts)
                .set({ finishedAt: sql`now()`, result: 'not_sent', evidence: { ...evidenceSoFar, reason, formRejected: rejected } })
                .where(and(eq(submissionAttempts.id, attemptId), isNull(submissionAttempts.result)));
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMITTING', to: 'SUBMISSION_UNCONFIRMED', actor: ACTOR,
                reasonDetail: reason, summary: `Not sent: ${reason}`, action: 'SUBMISSION_UNCONFIRMED', result: 'blocked', evidence: { artifacts: shas },
              });
              await transitionApplication(tx, {
                applicationId: app.id, from: 'SUBMISSION_UNCONFIRMED', to: 'DOCS_READY', actor: ACTOR,
                reasonDetail: `verified not sent: ${reason}`, summary: 'Not sent (the site listed missing answers); reading the form again',
              });
            });
          } catch (e) {
            if (!isConcurrent(e)) await markUnconfirmed(`${reason}; state not recorded: ${errMsg(e)}`);
          }
          return;
        }
        await markUnconfirmed('no confirmation evidence after the click');
      } catch (err) {
        try {
          if (phase === 'pre') await abortPreClick(err instanceof PreClickAbort ? err.message : `error before click: ${errMsg(err)}`, null);
          else await markUnconfirmed(`error after click armed (${phase}): ${errMsg(err)}`);
        } catch (e2) {
          ctx.log('submit: could not record failure (lease watchdog will reap)', { id: app.id, error: errMsg(e2) });
        }
      } finally {
        try {
          if (!parkedPage) await opened?.close();
        } catch {
          /* never submits on close */
        }
        inputs?.cleanup();
        if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

export const submitStage: RowStage<'applications'> = createSubmitStage();
