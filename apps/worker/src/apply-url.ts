#!/usr/bin/env node
// Apply to ONE job URL through the repo's own Playwright profiles. No browser extension, no Claude in Chrome.
//
//   npm run apply:url -- --url "https://..." [--review-only] [--headed] [--json] [--note "..."]
//
// What it does: insert the link as a pasted job (deduped, links.csv is not touched) -> link-open reads the posting in
// the matching signed-in profile -> planner -> tailored resume + cover letter -> inspect -> fill -> approve with a
// `cli:apply-url` HMAC bound to the package -> submit, but only while settings.submitEnabled is on.
//
// Safety is unchanged: CAPTCHAs / login walls / security codes become "Needs you" tasks, caps still apply, and the
// submit stage still re-fills, re-hashes and checks the kill switch immediately before clicking. `--review-only` stops
// at READY_FOR_REVIEW and never approves or submits.
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { and, desc, eq, or } from 'drizzle-orm';
import { createDb, getSettings, migrate, schema, startRun } from '@career-ops/db';
import { createLogger } from './log.ts';
import { buildLlm } from './llm-setup.ts';
import { executeRun, type RunnerDeps } from './runner.ts';
import type { RowStage, StageContext } from './stage.ts';
import { createApplicationPlannerStage, createApplicationStages, createNeedsInputResolver } from './stages/application/index.ts';
import { createAutoApproveStage } from './stages/auto-approve.ts';
import { enqueueLink, LINK_PLACEHOLDER, writeLinkStatus } from './stages/link-intake.ts';
import { linkOpenStage } from './stages/link-open.ts';
import { submitStage } from './stages/submit.ts';
import { linkStatusText, retryWait } from './links/status-text.ts';

const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const APPROVER = 'cli:apply-url';
const { applications, documents, humanTasks, jobs } = schema;

class SetupError extends Error {
  readonly code = 2;
}

export interface Args {
  url: string | null;
  note: string | null;
  headed: boolean;
  reviewOnly: boolean;
  json: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { url: null, note: null, headed: false, reviewOnly: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--url') out.url = argv[++i] ?? null;
    else if (a.startsWith('--url=')) out.url = a.slice('--url='.length);
    else if (a === '--note') out.note = argv[++i] ?? null;
    else if (a.startsWith('--note=')) out.note = a.slice('--note='.length);
    else if (a === '--headed') out.headed = true;
    else if (a === '--review-only') out.reviewOnly = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new SetupError(`unknown option: ${a}`);
    else if (!out.url) out.url = a;
    else throw new SetupError(`unexpected argument: ${a}`);
  }
  return out;
}

const usage = `usage: npm run apply:url -- --url "<job url>" [options]

  --url <url>       job link (LinkedIn, Indeed, ZipRecruiter, Google Jobs or an employer / ATS page)
  --review-only     fill the form and stop at READY_FOR_REVIEW; never approve or submit
  --headed          show the browser window for direct employer links (board profiles are always visible)
  --note <text>     stored with the job for your own reference
  --json            print one JSON object on stdout (logs still go to data/logs)
  --help            this text`;

interface Summary {
  ok: boolean;
  url: string;
  jobId: string;
  company: string | null;
  title: string | null;
  jobStatus: string;
  applicationId: string | null;
  applicationStatus: string | null;
  ats: string | null;
  sent: boolean;
  sendingEnabled: boolean;
  needsYou: boolean;
  reason: string | null;
  resume: string | null;
  dashboard: string;
  status: string;
  /** `last_error` persisted on the row (why it is waiting / what failed). */
  lastError: string | null;
  /** When the next attempt is scheduled (ISO), or null. */
  retryAt: string | null;
  runId: string;
  reviewOnly: boolean;
  created: boolean;
}

export interface StateSummaryInput {
  jobStatus: string;
  jobReason: string | null;
  appStatus: string | null;
  appReason: string | null;
  outcome: string | null;
  openTaskTitles: string[];
  /** An open APPLY_MANUALLY task: no form the agent can fill. */
  manualApply?: boolean;
  retryAt?: string | Date | null;
  lastError?: string | null;
  now?: Date;
}

const WAITING_STATUSES = new Set(['NEEDS_INPUT', 'READY_FOR_REVIEW', 'APPROVED', 'BLOCKED_CAPTCHA', 'AWAITING_VERIFICATION', 'VERIFICATION_EXPIRED', 'UNSUPPORTED_FORM', 'AUTH_REQUIRED']);
const TERMINAL_JOB_STATUSES = new Set(['FAILED', 'DUPLICATE', 'EXPIRED', 'ARCHIVED']);
const STATUS_REASON: Record<string, string> = {
  NEEDS_INPUT: 'the form asked a question that needs an answer',
  READY_FOR_REVIEW: 'the form is filled and waiting for review',
  APPROVED: 'approved; automatic submission is off in Settings',
  BLOCKED_CAPTCHA: 'a human check appeared',
  AWAITING_VERIFICATION: 'a security code is needed',
  VERIFICATION_EXPIRED: 'the security code was not entered in time',
  CANCELLED: 'the application was cancelled',
  FAILED: 'the application failed',
};

/** A completed run is only a success when the application itself did not end CANCELLED or FAILED, and is not deferred. */
export function summaryOk(outcome: string | null, jobStatus: string, appStatus: string | null, retrying = false): boolean {
  if (retrying) return false;
  return outcome === 'completed' && jobStatus !== 'FAILED' && appStatus !== 'FAILED' && appStatus !== 'CANCELLED';
}

/** The one-line headline of a run: it must never call a cancelled/failed/blocked run "filled". */
export function headlineFor(s: Pick<Summary, 'sent' | 'applicationStatus' | 'reviewOnly' | 'needsYou'>): string {
  if (s.sent) return 'Sent';
  if (s.applicationStatus === 'CANCELLED' || s.applicationStatus === 'FAILED') return 'Not sent';
  if (s.reviewOnly && s.applicationStatus === 'READY_FOR_REVIEW') return 'Filled (review only)';
  return s.needsYou ? 'Needs you' : 'Done';
}

/** Plain status, whether a human is needed, and the shortest reason why. Pure: used by the CLI and its tests. */
export function summarizeState(s: StateSummaryInput): { status: string; needsYou: boolean; reason: string | null } {
  const status = linkStatusText({
    jobStatus: s.jobStatus,
    jobReason: s.jobReason,
    appStatus: s.appStatus,
    appReason: s.appReason,
    outcome: s.outcome,
    manualApply: s.manualApply,
    retryAt: s.retryAt,
    lastError: s.lastError,
    now: s.now,
  });
  // A row deferred by the runner (provider outage, platform budget, a human check) is waiting, not done: say why.
  const retrying = retryWait({ appStatus: s.appStatus, jobStatus: s.jobStatus, retryAt: s.retryAt, lastError: s.lastError, now: s.now });
  // A cancelled or failed application is not progress: surface it as "needs you" with the reason it stopped.
  const appFailed = s.appStatus === 'CANCELLED' || s.appStatus === 'FAILED';
  const needsYou =
    appFailed ||
    retrying !== null ||
    s.openTaskTitles.length > 0 ||
    WAITING_STATUSES.has(s.appStatus ?? '') ||
    s.jobStatus === 'BLOCKED' ||
    (!s.appStatus && !TERMINAL_JOB_STATUSES.has(s.jobStatus));
  const reason =
    retrying ??
    (appFailed ? s.appReason : null) ??
    s.openTaskTitles[0] ??
    s.appReason ??
    s.jobReason ??
    (s.appStatus ? (STATUS_REASON[s.appStatus] ?? null) : needsYou ? 'no application was created — check data/logs and Settings' : null);
  return { status, needsYou, reason };
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile();
  } catch {
    // no .env — the required variables may come from the environment
  }

  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage);
    return;
  }
  if (!args.url) throw new SetupError(`a job URL is required\n\n${usage}`);
  if (args.headed) process.env.CAREER_OPS_HEADED = '1';

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new SetupError('DATABASE_URL is not set. Run `npm start` once (it creates .env and the database).');

  const db = createDb(databaseUrl);
  try {
    await migrate(db);
    const settings = await getSettings(db);
    if (settings.paused) throw new SetupError('The agent is paused. Click Resume in the dashboard header, then run this again.');

    const secret = process.env.APPROVAL_HMAC_SECRET;
    if (!args.reviewOnly && (!secret || secret.length < 32)) {
      throw new SetupError('APPROVAL_HMAC_SECRET is missing or too short. Run `npm start` once to generate it.');
    }

    const setup = await buildLlm(db, settings);
    if (!setup.llm) throw new SetupError(`${setup.problem.title}\n${setup.problem.reason}`);
    const llm = setup.llm;

    const enqueued = await enqueueLink(db, args.url, { note: args.note ?? undefined, actor: 'human:apply-url' });
    if (!enqueued.ok) throw new SetupError(`Not a usable job link: ${enqueued.reason}`);
    const jobId = enqueued.jobId;

    if (!args.json) {
      const line = enqueued.created
        ? `Applying to ${enqueued.link.url} … (this can take a few minutes)`
        : `Continuing ${enqueued.link.url} from where it stopped … (this can take a few minutes)`;
      console.error(line);
    }

    // One job, one run: only this job's rows are claimed, and the applications stage is on for this process only.
    // Nothing is persisted, so the daemon keeps its own settings.
    const app = createApplicationStages();
    const planner = createApplicationPlannerStage({}, { jobId });
    const needsInput = createNeedsInputResolver({}, { jobId });
    const forcedApprove = createAutoApproveStage({ force: true, approver: APPROVER });
    const rowStages: RowStage<'jobs' | 'applications'>[] = [
      linkOpenStage as RowStage<'jobs' | 'applications'>,
      app.prepare as RowStage<'jobs' | 'applications'>,
      app.inspect as RowStage<'jobs' | 'applications'>,
      app.fill as RowStage<'jobs' | 'applications'>,
      ...(args.reviewOnly ? [] : [forcedApprove as RowStage<'jobs' | 'applications'>, submitStage as RowStage<'jobs' | 'applications'>]),
    ];

    const logger = createLogger({ rootDir, stdout: false });
    const abort = new AbortController();
    const onSigint = () => abort.abort();
    process.on('SIGINT', onSigint);

    const deps: RunnerDeps = {
      db,
      workerId: process.env.WORKER_ID ?? `apply-url-${process.pid}`,
      rootDir,
      llm,
      logger,
      tickStages: [],
      applicationTickStages: [planner, needsInput],
      rowStages,
      signal: abort.signal,
      focusJobId: jobId,
      settingsOverride: (s) => (s.stages.applications ? s : { ...s, stages: { ...s.stages, applications: true } }),
    };

    const runId = await startRun(db, { trigger: 'manual', mode: 'links' });
    const outcome = await executeRun(deps, { id: runId, mode: 'links' });
    process.off('SIGINT', onSigint);
    if (settings.stages.applications === false) logger.info('apply:url: applications stage was off; forced on for this run only');

    const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    if (!job) throw new Error('the job row disappeared during the run');
    const [application] = await db.select().from(applications).where(eq(applications.jobId, jobId)).orderBy(desc(applications.createdAt)).limit(1);
    const [cv] = await db
      .select({ path: documents.path })
      .from(documents)
      .where(and(eq(documents.kind, 'cv_pdf'), application ? or(eq(documents.jobId, jobId), eq(documents.applicationId, application.id)) : eq(documents.jobId, jobId)))
      .orderBy(desc(documents.createdAt));
    const openTasks = await db
      .select({ title: humanTasks.title, reason: humanTasks.reason, type: humanTasks.type })
      .from(humanTasks)
      .where(and(eq(humanTasks.status, 'open'), application ? or(eq(humanTasks.jobId, jobId), eq(humanTasks.applicationId, application.id)) : eq(humanTasks.jobId, jobId)))
      .limit(20);
    const open = openTasks.filter((t) => t.title);

    // The same plain-language status links-status.csv shows.
    const retryAt = (application?.nextAttemptAt ?? job.nextAttemptAt)?.toISOString() ?? null;
    // Only the row that is actually queued: a stale job-open error must not be shown for a later application.
    const lastError = application ? application.lastError : job.lastError;
    const { status, needsYou, reason } = summarizeState({
      jobStatus: job.status,
      jobReason: job.reasonDetail,
      appStatus: application?.status ?? null,
      appReason: application?.reasonDetail ?? null,
      outcome: application?.outcome ?? null,
      openTaskTitles: open.map((t) => t.title),
      manualApply: openTasks.some((t) => t.type === 'APPLY_MANUALLY'),
      retryAt,
      lastError,
    });

    // Keep links-status.csv current (skipped silently if Excel holds it open).
    const ctx: StageContext = {
      db,
      settings: { ...settings, stages: { ...settings.stages, applications: true } },
      owner: APPROVER,
      runId,
      rootDir,
      llm,
      log: (msg, fields) => logger.info(msg, fields),
      signal: abort.signal,
    };
    await writeLinkStatus(ctx).catch(() => false);

    const port = process.env.WEB_PORT ?? '3000';
    const base = `http://127.0.0.1:${port}`;
    const summary: Summary = {
      ok: summaryOk(outcome, job.status, application?.status ?? null, retryWait({ appStatus: application?.status ?? null, jobStatus: job.status, retryAt, lastError }) !== null),
      url: job.url,
      jobId,
      company: job.company === LINK_PLACEHOLDER ? null : job.company,
      title: job.title === LINK_PLACEHOLDER ? null : job.title,
      jobStatus: job.status,
      applicationId: application?.id ?? null,
      applicationStatus: application?.status ?? null,
      ats: application?.ats ?? null,
      sent: application?.status === 'SUBMITTED',
      sendingEnabled: settings.submitEnabled,
      needsYou,
      reason,
      resume: cv?.path ?? null,
      dashboard: application ? `${base}/applications/${application.id}` : `${base}/jobs/${jobId}`,
      status,
      lastError,
      retryAt,
      runId,
      reviewOnly: args.reviewOnly,
      created: enqueued.created,
    };

    if (args.json) {
      console.log(JSON.stringify(summary));
    } else {
      const label = summary.company && summary.title ? `${summary.company} — ${summary.title}` : summary.url;
      console.log(`\n${headlineFor(summary)}: ${label}`);
      console.log(`  status:       ${summary.status}`);
      console.log(`  job:          ${summary.jobStatus}`);
      console.log(`  application:  ${summary.applicationStatus ?? '—'}${summary.ats ? ` (${summary.ats})` : ''}`);
      if (summary.resume) console.log(`  resume:       ${summary.resume}`);
      console.log(`  dashboard:    ${summary.dashboard}`);
      if (summary.reason) console.log(`  ${summary.needsYou ? 'needs you' : 'reason'}:    ${summary.reason}`);
      if (!summary.sendingEnabled && summary.applicationStatus === 'APPROVED') {
        console.log('  submission:   off — turn on "Submit approved applications automatically" in Settings');
      }
      console.log('  links:        links-status.csv updated');
      console.log('');
    }

    if (outcome === 'cancelled') process.exitCode = 2;
    else if (!summary.ok) process.exitCode = 1;
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end().catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    if (err instanceof SetupError) {
      console.error(err.message);
      process.exit(2);
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
