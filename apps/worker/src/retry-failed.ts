// Send failed applications back through the pipeline after a fix: FAILED / SITE_ERROR -> PREPARING (documents are
// reused when unchanged). Not for postings that closed or need something the profile lacks, nor (for jobs the search
// found) postings older than settings.maxJobAgeDays.
// Usage: npm run apply:retry [-- --dry-run] [-- --days 3]
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { isJobTooOld, type ApplicationStatus } from '@career-ops/core';
import { createDb, getSettings, schema, transitionApplication, type Db } from '@career-ops/db';
import { isPastedLink } from './stages/link-intake.ts';

const ACTOR = 'stage:retry' as const;
const RETRYABLE: ApplicationStatus[] = ['FAILED', 'SITE_ERROR'];
/** Failures that a retry cannot fix. */
const FINAL = /posting is closed|not found \(closed\?\)|no longer|requires? (a )?(github|portfolio)/i;

export async function retryFailed(db: Db, opts: { dryRun?: boolean; days?: number } = {}): Promise<Array<{ id: string; company: string; reason: string }>> {
  const settings = await getSettings(db);
  const rows = await db
    .select({ app: schema.applications, job: schema.jobs })
    .from(schema.applications)
    .innerJoin(schema.jobs, eq(schema.jobs.id, schema.applications.jobId))
    .where(and(inArray(schema.applications.status, RETRYABLE), gte(schema.applications.updatedAt, sql`now() - make_interval(days => ${opts.days ?? 3})`)));
  const out: Array<{ id: string; company: string; reason: string }> = [];
  for (const { app, job } of rows) {
    const reason = app.reasonDetail ?? app.lastError ?? '';
    if (FINAL.test(reason) || (!isPastedLink(job) && isJobTooOld(job, settings.maxJobAgeDays))) continue;
    out.push({ id: app.id, company: job.company, reason: reason.slice(0, 120) });
    if (opts.dryRun) continue;
    await transitionApplication(db, { applicationId: app.id, from: app.status as ApplicationStatus, to: 'PREPARING', actor: ACTOR, summary: `Retrying after a fix (was ${app.status}: ${reason.slice(0, 80)})` });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const db = createDb(url);
  const i = process.argv.indexOf('--days');
  const r = await retryFailed(db, { dryRun: process.argv.includes('--dry-run'), days: i > 0 ? Number(process.argv[i + 1]) : undefined });
  for (const x of r) console.log(`${process.argv.includes('--dry-run') ? 'would retry' : 'retrying'}: ${x.company} (${x.reason})`);
  console.log(`${r.length} application(s)`);
  process.exit(0);
}
