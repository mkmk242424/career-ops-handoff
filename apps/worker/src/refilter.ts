// Re-apply the deterministic rules (title filter, market, age, ...) to jobs already past triage, so a tightened
// filter clears the queue now instead of only affecting new postings.
//   VERIFIED / TRIAGED     -> REJECTED  (rule code)
//   EVALUATED / SHORTLISTED -> ARCHIVED (rule code), unless an application is already in flight
// Usage: npm run jobs:refilter [-- --dry-run]
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { applyRules, loadPortals, type ApplicationStatus, type JobStatus } from '@career-ops/core';
import { createDb, getSettings, schema, transitionApplication, transitionJob, type Db } from '@career-ops/db';
import { dealBreakersFromProfile, salaryFloorFor, salaryFloorFromProfile } from './stages/triage.ts';

const ACTOR = 'stage:refilter' as const;
const QUEUED: JobStatus[] = ['VERIFIED', 'TRIAGED', 'EVALUATED', 'SHORTLISTED'];
/** Application states that no longer hold the job (it can be archived under them). */
const SETTLED_APPS: ApplicationStatus[] = ['CANCELLED', 'FAILED'];
/** Not yet approved: cancelled (as a hidden `skipped:`) when the job no longer passes the filters. */
const CANCELLABLE_APPS: ApplicationStatus[] = ['PREPARING', 'DOCS_READY', 'FORM_INSPECTED', 'FORM_FILLED', 'NEEDS_INPUT', 'READY_FOR_REVIEW'];

export interface RefilterResult {
  checked: number;
  removed: { id: string; title: string; from: JobStatus; code: string }[];
  keptInFlight: { id: string; title: string; code: string }[];
}

export async function refilterQueue(db: Db, rootDir: string, opts: { dryRun?: boolean; now?: Date } = {}): Promise<RefilterResult> {
  const settings = await getSettings(db);
  const titleFilter = loadPortals(rootDir).titleFilter;
  const dealBreakers = dealBreakersFromProfile(rootDir);
  const floor = salaryFloorFromProfile(rootDir);
  const rows = await db.select().from(schema.jobs).where(inArray(schema.jobs.status, QUEUED));
  const out: RefilterResult = { checked: rows.length, removed: [], keptInFlight: [] };

  for (const job of rows) {
    const r = applyRules(job, { settings, titleFilter, dealBreakers, minSalaryUsd: salaryFloorFor(job, floor), now: opts.now });
    if (r.pass) continue;
    const first = r.hits[0]!;
    const from = job.status as JobStatus;
    if (from === 'EVALUATED' || from === 'SHORTLISTED') {
      const live = await db
        .select({ id: schema.applications.id, status: schema.applications.status })
        .from(schema.applications)
        .where(and(eq(schema.applications.jobId, job.id), notInArray(schema.applications.status, SETTLED_APPS)));
      if (live.some((a) => !CANCELLABLE_APPS.includes(a.status as ApplicationStatus))) {
        out.keptInFlight.push({ id: job.id, title: job.title, code: first.code });
        continue;
      }
      if (!opts.dryRun) {
        for (const a of live) {
          await transitionApplication(db, {
            applicationId: a.id,
            from: a.status as ApplicationStatus,
            to: 'CANCELLED',
            actor: ACTOR,
            reasonDetail: `skipped: no longer matches your job filters (${first.code})`,
            action: 'STATUS_CHANGED',
            result: 'skipped',
            summary: `Skipped: ${first.detail}`,
          });
        }
      }
    }
    out.removed.push({ id: job.id, title: job.title, from, code: first.code });
    if (opts.dryRun) continue;
    await transitionJob(db, {
      jobId: job.id,
      from,
      to: from === 'EVALUATED' || from === 'SHORTLISTED' ? 'ARCHIVED' : 'REJECTED',
      actor: ACTOR,
      reasonCode: first.code,
      reasonDetail: `refilter: ${r.hits.map((h) => `${h.code}: ${h.detail}`).join(' | ')}`,
      action: 'JOB_RULE_REJECTED',
      result: 'rejected',
      summary: `Removed by the updated filters (${first.code}): ${first.detail}`,
      evidence: { hits: r.hits },
    });
  }
  return out;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = createDb(url);
  const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  try {
    const r = await refilterQueue(db, rootDir, { dryRun: process.argv.includes('--dry-run') });
    for (const x of r.removed) console.log(`removed  ${x.from.padEnd(11)} ${x.code.padEnd(18)} ${x.title}`);
    for (const x of r.keptInFlight) console.log(`in-flight ${x.code.padEnd(18)} ${x.title}`);
    console.log(`checked ${r.checked}, removed ${r.removed.length}, kept (application in flight) ${r.keptInFlight.length}`);
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
