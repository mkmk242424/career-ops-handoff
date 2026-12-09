// Wiring of the Workday apply adapter to the worker: the encrypted credential store, the optional Gmail reader, the
// candidate's e-mail (profile.yml) and cv.md, and the persistent Workday browser profile (data/browser-profile/workday;
// cookies are per tenant host, so one profile serves every tenant; headless unless CAREER_OPS_HEADED=1).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { configureWorkday, WorkdayAccountError, WorkdayChallengeError, WorkdayVerificationPending } from '@career-ops/apply';
import { loadProfile } from '@career-ops/core';
import { createHumanTask, resolveHumanTask, schema, type Db, type Job } from '@career-ops/db';
import { DeferError } from '../stage.ts';
import { loadCredentialStore } from './credentials.ts';
import { loadMailReader } from './mail.ts';
import { getBrowserSessions, type BrowserSessions } from './session.ts';

const { humanTasks } = schema;

export interface WorkdayBinding {
  browser?: (rootDir: string) => BrowserSessions;
  env?: NodeJS.ProcessEnv;
}

/** Point the Workday adapter at this worker's secrets, profile and browser. Idempotent; cheap. */
export function bindWorkday(rootDir: string, opts: WorkdayBinding = {}): void {
  const browser = opts.browser ?? getBrowserSessions;
  const env = opts.env ?? process.env;
  configureWorkday({
    credentials: loadCredentialStore(rootDir, env),
    mail: loadMailReader(env),
    candidateEmail: () => {
      try {
        const c = (loadProfile(rootDir) as { candidate?: { email?: unknown } }).candidate;
        return typeof c?.email === 'string' && c.email.trim() !== '' ? c.email.trim() : null;
      } catch {
        return null;
      }
    },
    readCv: () => {
      const p = join(rootDir, 'cv.md');
      return existsSync(p) ? readFileSync(p, 'utf-8') : '';
    },
    withPage: (fn) => browser(rootDir).withPage('workday', (page) => fn(page as never)).then((r) => r.value),
  });
}

const KEYS = (host: string) => [`workday-verify:${host}`, `workday-account:${host}`, `workday-captcha:${host}`];

/** A later attempt got through: close the tasks the earlier failures opened for this tenant. */
export async function resolveWorkdayTasks(db: Db, host: string): Promise<void> {
  for (const key of KEYS(host)) {
    const [t] = await db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, key), eq(humanTasks.status, 'open')));
    if (t) await resolveHumanTask(db, t.id, { resolution: { note: 'the Workday account works again' }, by: 'system', status: 'done' });
  }
}

const RETRY_MS = 20 * 60_000;

/**
 * Turn a Workday account / CAPTCHA problem into ONE human task (deduped per tenant) and a DeferError, so the application
 * waits and retries on its own (re-checking sign-in) instead of failing. Returns normally for any other error.
 * Nothing secret goes in: the task names the company and the tenant host only.
 */
export async function deferWorkdayProblem(db: Db, job: Pick<Job, 'id' | 'company' | 'url'>, e: unknown): Promise<void> {
  const links = [{ label: 'Job posting', href: job.url }];
  if (e instanceof WorkdayVerificationPending) {
    await createHumanTask(db, {
      type: 'AUTH_REQUIRED',
      title: `Verify your ${job.company} Workday account`,
      question: `The agent created a ${job.company} Workday account with your profile e-mail. Open the verification e-mail from Workday and click the link. The agent picks the application up again on its own once the account is verified.`,
      reason: e.message,
      links,
      jobId: job.id,
      dedupeKey: `workday-verify:${e.host}`,
    });
    throw new DeferError(`${e.message}; waiting for you to verify the account`, RETRY_MS);
  }
  if (e instanceof WorkdayAccountError) {
    await createHumanTask(db, {
      type: 'AUTH_REQUIRED',
      title: `Fix the ${job.company} Workday account`,
      question:
        e.reason === 'no-email'
          ? 'Set candidate.email in config/profile.yml so the agent can create the account.'
          : e.reason === 'create-failed'
            ? `The agent could not create a Workday account for ${job.company}. Create one yourself with your profile e-mail, then run: npm run workday:credential -- set ${e.host}`
            : `An account for your profile e-mail already exists on ${e.host} but the agent does not have a working password for it. Use "Forgot your password" on the sign-in page to set a new one, then run: npm run workday:credential -- set ${e.host}  (it asks for the password and keeps it encrypted).`,
      reason: e.message,
      links,
      jobId: job.id,
      dedupeKey: `workday-account:${e.host}`,
    });
    throw new DeferError(`${e.message}; waiting for you`, 2 * RETRY_MS);
  }
  if (e instanceof WorkdayChallengeError) {
    let host = 'workday';
    try {
      host = new URL(e.url).host;
    } catch {
      /* keep the default */
    }
    await createHumanTask(db, {
      type: 'CAPTCHA',
      title: `${job.company} Workday asks for a CAPTCHA / bot check`,
      question: 'The agent never solves CAPTCHAs. Sign in to this tenant yourself once in a normal browser (and create the account if needed), or apply manually.',
      reason: e.detail,
      links,
      jobId: job.id,
      dedupeKey: `workday-captcha:${host}`,
    });
    throw new DeferError(`${e.message}; waiting for you`, 6 * 3_600_000);
  }
}
