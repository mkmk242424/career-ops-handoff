// `npm run apply:finish -- --application <id>`
// Opens a VISIBLE browser, re-fills the stored application, and WAITS for the human, who solves the CAPTCHA
// and clicks Submit THEMSELVES. This tool never clicks submit (it never calls adapter.submit). It watches for
// confirmation evidence; when the human is done it records SUBMITTED (evidence) or SUBMISSION_UNCONFIRMED.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { and, desc, eq, sql } from 'drizzle-orm';
import { packageHash, type AtsAdapter, type Evidence, type ReviewPackage } from '@career-ops/core';
import { createHumanTask, emitEvent, resolveHumanTask, schema, transitionApplication, type Db } from '@career-ops/db';
import { detectBlock } from '@career-ops/apply';
import { getBrowserSessions } from '../../browser/session.ts';
import { allowedProtocols, buildActualPackage, loadFillInputs, openPageViaSessions, saveArtifact, type AdapterMap, type OpenPage, type SubmitPage } from './shared.ts';

const { applications, approvals, humanTasks, submissionAttempts } = schema;

export interface HumanWaitResult {
  evidence: Evidence | null;
  screenshot: Buffer | null;
  closed: boolean;
}

export interface FinishDeps {
  db: Db;
  rootDir: string;
  applicationId: string;
  adapters: AdapterMap;
  openPage: OpenPage;
  allowedProtocols?: readonly string[];
  /** Yes/no question to the human (default: terminal prompt). */
  confirm: (question: string) => Promise<boolean>;
  /** Blocks until the human is done (window closed, or confirmation evidence seen). Default: poll detectOutcome. */
  waitForHuman?: (opened: SubmitPage, adapter: AtsAdapter, applyUrl: string) => Promise<HumanWaitResult>;
  log?: (msg: string) => void;
}

export type FinishOutcome = 'SUBMITTED' | 'SUBMISSION_UNCONFIRMED' | 'UNCHANGED';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ACTOR = 'human:cli' as const;

/** Poll for confirmation evidence until the human closes the window. NEVER interacts with the page. */
export async function pollForHuman(opened: SubmitPage, adapter: AtsAdapter, applyUrl: string, maxMs = 60 * 60_000): Promise<HumanWaitResult> {
  const end = Date.now() + maxMs;
  let lastShot: Buffer | null = null;
  while (Date.now() < end) {
    if (opened.page.isClosed()) return { evidence: null, screenshot: lastShot, closed: true };
    try {
      const ev = await adapter.detectOutcome(opened.page);
      if (ev && (ev.confirmationText || ev.referenceNumber || ev.finalUrl !== applyUrl)) {
        const shot = (await opened.page.screenshot({ fullPage: true }).catch(() => null)) as Buffer | null;
        return { evidence: ev, screenshot: shot, closed: false };
      }
      lastShot = ((await opened.page.screenshot({ fullPage: true }).catch(() => null)) as Buffer | null) ?? lastShot;
    } catch {
      /* mid-navigation or window closing */
    }
    await sleep(1500);
  }
  return { evidence: null, screenshot: lastShot, closed: false };
}

export async function finishInBrowser(deps: FinishDeps): Promise<FinishOutcome> {
  const { db } = deps;
  const log = deps.log ?? ((m: string) => console.log(m));
  const [app] = await db.select().from(applications).where(eq(applications.id, deps.applicationId));
  if (!app) throw new Error(`no such application: ${deps.applicationId}`);
  if (app.status !== 'BLOCKED_CAPTCHA') throw new Error(`application is ${app.status}; apply:finish only works on BLOCKED_CAPTCHA (CAPTCHA/login stopped the agent)`);
  const adapter = deps.adapters[app.ats];
  if (!adapter) throw new Error(`no adapter for ATS "${app.ats}"`);

  const attempts = await db.select().from(submissionAttempts).where(eq(submissionAttempts.applicationId, app.id)).orderBy(desc(submissionAttempts.attemptNo));
  if (attempts.some((a) => a.clickedAt !== null)) {
    const ok = await deps.confirm(
      'The agent already clicked Submit once for this application, so it may already have been sent. ' +
        'Have you checked your email/portal and found NO confirmation, and still want to continue?',
    );
    if (!ok) return 'UNCHANGED';
  }

  const inputs = await loadFillInputs(db, app, { allowedProtocols: deps.allowedProtocols ?? allowedProtocols() });
    const opened = await deps.openPage(app.ats, { headed: true });
  let traceOn = false;
  try {
    await opened.startTrace();
    traceOn = true;
  } catch {
    /* optional */
  }
  const artifactShas: string[] = [];
  let screenshotSha: string | null = null;
  let traceSha: string | null = null;
  let result: HumanWaitResult = { evidence: null, screenshot: null, closed: false };
  const tmp = mkdtempSync(join(tmpdir(), 'career-ops-finish-'));
  try {
    let fill = await adapter.fill(opened.page, inputs.schema, inputs.values, inputs.files);
    // A visible CAPTCHA/login wall: leave the window to the human, then fill once it clears.
    for (let i = 0; fill.blocked && (fill.blocked.kind === 'captcha' || fill.blocked.kind === 'auth') && i < 3; i++) {
      log(`Blocked (${fill.blocked.kind}): ${fill.blocked.detail}. Solve it in the browser window; the form is filled once it clears.`);
      const until = Date.now() + 10 * 60_000;
      while (Date.now() < until && !opened.page.isClosed() && (await detectBlock(opened.page).catch(() => null))) await sleep(2000);
      if (opened.page.isClosed()) break;
      fill = await adapter.fill(opened.page, inputs.schema, inputs.values, inputs.files);
    }
    if (!opened.page.isClosed()) {
      if (fill.blocked) log(`Could not fill the form automatically (${fill.blocked.kind}: ${fill.blocked.detail}). Fill it by hand.`);
      else {
        const actual = packageHash(buildActualPackage(app, inputs, fill.results));
        if (actual !== app.reviewPackageHash) log('WARNING: the filled form does not match the approved package. Review every field before you submit.');
      }
      log('The form is open and filled. Solve any CAPTCHA, review, and click Submit yourself. This tool will NOT click it. Close the window when you are done.');
      result = await (deps.waitForHuman ?? ((o, a, u) => pollForHuman(o, a, u)))(opened, adapter, inputs.schema.applyUrl);
    }

    if (result.screenshot) {
      screenshotSha = await saveArtifact(db, deps.rootDir, 'screenshot', result.screenshot, 'png');
      artifactShas.push(screenshotSha);
    }
    if (traceOn) {
      traceOn = false;
      try {
        const zip = join(tmp, 'trace.zip');
        await opened.stopTrace(zip);
        traceSha = await saveArtifact(db, deps.rootDir, 'trace', readFileSync(zip), 'zip');
        artifactShas.push(traceSha);
      } catch {
        /* window already closed */
      }
    }
  } finally {
    try {
      await opened.close();
    } catch {
      /* ignore */
    }
    inputs.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  }

  const [approval] = await db.select().from(approvals).where(eq(approvals.applicationId, app.id)).orderBy(desc(approvals.approvedAt)).limit(1);
  const recordAttempt = async (tx: Db, res: 'submitted' | 'unconfirmed', evidence: Record<string, unknown>) => {
    if (!approval) return;
    const [m] = await tx.select({ n: sql<number>`coalesce(max(${submissionAttempts.attemptNo}), 0)::int` }).from(submissionAttempts).where(eq(submissionAttempts.applicationId, app.id));
    await tx.insert(submissionAttempts).values({
      applicationId: app.id, attemptNo: (m?.n ?? 0) + 1, approvalId: approval.id,
      clickedAt: new Date(), finishedAt: new Date(), result: res, evidence: { ...evidence, by: 'human:finish-in-browser' },
    });
  };
  const resolveFinishTask = async () => {
    const [t] = await db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, `finish:${app.id}`), eq(humanTasks.status, 'open')));
    if (t) await resolveHumanTask(db, t.id, { resolution: { by: 'apply:finish' }, by: 'human:cli', status: 'done' });
  };

  if (result.evidence) {
    const ev = result.evidence;
    const shas = artifactShas;
    await db.transaction(async (tx) => {
      await recordAttempt(tx, 'submitted', { confirmationText: ev.confirmationText, referenceNumber: ev.referenceNumber, finalUrl: ev.finalUrl, screenshotSha, traceSha, artifacts: shas });
      await transitionApplication(tx, {
        applicationId: app.id, from: 'BLOCKED_CAPTCHA', to: 'SUBMITTED', actor: ACTOR,
        summary: `Application submitted by the human in a headed browser${ev.referenceNumber ? ` (ref ${ev.referenceNumber})` : ''}`,
        action: 'APPLICATION_SUBMITTED', result: 'ok', evidence: { ...ev, artifacts: shas },
      });
      await emitEvent(tx, { applicationId: app.id, jobId: app.jobId, actor: ACTOR, action: 'SUBMISSION_CONFIRMED', result: 'ok', summary: 'Confirmation evidence captured (finish-in-browser)', evidence: { ...ev, artifacts: shas } });
    });
    await resolveFinishTask();
    log('Recorded: SUBMITTED (confirmation evidence captured).');
    return 'SUBMITTED';
  }

  const sent = await deps.confirm('No confirmation page was detected. Did you click Submit? (If unsure, answer yes: it will be marked unconfirmed, never retried)');
  if (!sent) {
    log('Nothing recorded. The application stays BLOCKED_CAPTCHA.');
    return 'UNCHANGED';
  }
  const shas = artifactShas;
  await db.transaction(async (tx) => {
    await recordAttempt(tx, 'unconfirmed', { screenshotSha, traceSha, artifacts: shas });
    await transitionApplication(tx, {
      applicationId: app.id, from: 'BLOCKED_CAPTCHA', to: 'SUBMISSION_UNCONFIRMED', actor: ACTOR,
      reasonDetail: 'human submitted in headed browser; no confirmation page captured', summary: 'Human submitted; no confirmation evidence',
      action: 'SUBMISSION_UNCONFIRMED', result: 'blocked', evidence: { artifacts: shas },
    });
    await createHumanTask(tx, {
      type: 'SUBMISSION_UNCONFIRMED', title: 'Check your email/portal for a confirmation',
      question: 'You submitted in a headed browser but no confirmation page was captured. Check your email/portal, then resolve this task.',
      jobId: app.jobId, applicationId: app.id, dedupeKey: `submission_unconfirmed:${app.id}`,
    });
  });
  await resolveFinishTask();
  log('Recorded: SUBMISSION_UNCONFIRMED.');
  return 'SUBMISSION_UNCONFIRMED';
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--application');
  const id = i >= 0 ? argv[i + 1] : undefined;
  if (!id) {
    console.error('usage: npm run apply:finish -- --application <application id>');
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const rootDir = resolve(import.meta.dirname, '..', '..', '..', '..', '..');
  const { createDb } = await import('@career-ops/db');
  const { submitAdapters } = await import('../submit.ts');
  const db = createDb(url, { max: 2 });

  process.env.CAREER_OPS_HEADED = '1'; // visible window: the human is going to click
  const openPage: OpenPage = openPageViaSessions(() => getBrowserSessions(rootDir));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const confirm = async (q: string) => /^y(es)?$/i.test((await rl.question(`${q} [y/N] `)).trim());
  try {
    const out = await finishInBrowser({ db, rootDir, applicationId: id, adapters: submitAdapters(), openPage, confirm });
    console.log(`Done: ${out}`);
  } finally {
    rl.close();
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
