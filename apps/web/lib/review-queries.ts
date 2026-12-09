// Queries for the label queue, reports list and inbox. Server-only.
import 'server-only';
import { and, asc, count, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { db } from './db.ts';

const { jobs, labels, evaluations, triageResults, humanTasks } = schema;

export const LABELER = 'human:dashboard';
export const LABEL_TARGET = 50;
const LEGACY_SOURCE = 'manual:legacy';
const BUCKET_LIMIT = 60;

const unlabeled = sql`not exists (select 1 from labels l where l.job_id = ${jobs.id} and l.labeler = ${LABELER})`;

export type QueueBucket = 'evaluated' | 'rejected' | 'triaged';

export interface LabelProgress {
  labeled: number;
  target: number;
  byVerdict: Record<string, number>;
}

export async function labelProgress(): Promise<LabelProgress> {
  const rows = await db()
    .select({ verdict: labels.verdict, n: count() })
    .from(labels)
    .where(eq(labels.labeler, LABELER))
    .groupBy(labels.verdict);
  const byVerdict: Record<string, number> = {};
  let labeled = 0;
  for (const r of rows) {
    byVerdict[r.verdict] = r.n;
    labeled += r.n;
  }
  return { labeled, target: LABEL_TARGET, byVerdict };
}

/**
 * Ordered ids of unlabeled jobs worth a human look:
 *  1. every SHORTLISTED / EVALUATED job (best score first),
 *  2. then alternating samples of REJECTED (rules + LOW_RELEVANCE; critical for measuring recall) and TRIAGED.
 * The rejected sample uses a stable hash order, so it does not reshuffle on every page load.
 */
export async function labelQueueIds(): Promise<Array<{ id: string; bucket: QueueBucket }>> {
  const base = (...w: ReturnType<typeof eq>[]) => and(ne(jobs.sourceId, LEGACY_SOURCE), unlabeled, ...w);
  const [evald, rejected, triaged] = await Promise.all([
    db()
      .select({ id: jobs.id })
      .from(jobs)
      .where(base(inArray(jobs.status, ['SHORTLISTED', 'EVALUATED'])))
      .orderBy(sql`${jobs.evaluationScore} desc nulls last`, desc(jobs.updatedAt))
      .limit(BUCKET_LIMIT),
    db()
      .select({ id: jobs.id })
      .from(jobs)
      .where(base(eq(jobs.status, 'REJECTED')))
      .orderBy(sql`md5(${jobs.id}::text)`)
      .limit(BUCKET_LIMIT),
    db()
      .select({ id: jobs.id })
      .from(jobs)
      .where(base(eq(jobs.status, 'TRIAGED')))
      .orderBy(sql`${jobs.relevanceScore} desc nulls last`, desc(jobs.updatedAt))
      .limit(BUCKET_LIMIT),
  ]);
  const out: Array<{ id: string; bucket: QueueBucket }> = evald.map((r) => ({ id: r.id, bucket: 'evaluated' }));
  const n = Math.max(rejected.length, triaged.length);
  for (let i = 0; i < n; i++) {
    if (rejected[i]) out.push({ id: rejected[i]!.id, bucket: 'rejected' });
    if (triaged[i]) out.push({ id: triaged[i]!.id, bucket: 'triaged' });
  }
  return out;
}

export async function labelCandidate(id: string) {
  const d = db();
  const [job] = await d
    .select({
      id: jobs.id,
      company: jobs.company,
      title: jobs.title,
      locations: jobs.locations,
      country: jobs.country,
      remotePolicy: jobs.remotePolicy,
      seniority: jobs.seniority,
      status: jobs.status,
      reasonCode: jobs.reasonCode,
      reasonDetail: jobs.reasonDetail,
      relevance: jobs.relevanceScore,
      evaluationScore: jobs.evaluationScore,
      priority: jobs.priority,
      url: jobs.url,
      applicationUrl: jobs.applicationUrl,
      salaryMin: jobs.salaryMin,
      salaryMax: jobs.salaryMax,
      currency: jobs.currency,
      excerpt: sql<string>`left(${jobs.descriptionText}, 1800)`,
      descLength: sql<number>`length(${jobs.descriptionText})`,
    })
    .from(jobs)
    .where(eq(jobs.id, id));
  if (!job) return null;
  const [triage, [ev]] = await Promise.all([
    d.select().from(triageResults).where(eq(triageResults.jobId, id)).orderBy(asc(triageResults.createdAt)),
    d
      .select({ globalScore: evaluations.globalScore, reportNum: evaluations.reportNum, archetype: evaluations.archetype })
      .from(evaluations)
      .where(eq(evaluations.jobId, id))
      .orderBy(desc(evaluations.createdAt))
      .limit(1),
  ]);
  return { job, triage, evaluation: ev ?? null };
}

export async function jobLabels(jobId: string) {
  return db().select().from(labels).where(eq(labels.jobId, jobId)).orderBy(desc(labels.createdAt));
}

// ── Reports ─────────────────────────────────────────────────────────────────

export async function reportsList() {
  const rows = await db()
    .select({
      jobId: jobs.id,
      reportNum: evaluations.reportNum,
      reportPath: evaluations.reportPath,
      company: jobs.company,
      title: jobs.title,
      score: evaluations.globalScore,
      priority: jobs.priority,
      status: jobs.status,
      createdAt: evaluations.createdAt,
      isAudit: evaluations.isAudit,
      legacy: sql<boolean>`coalesce((${evaluations.blocks} ->> 'legacy')::boolean, false)`,
    })
    .from(evaluations)
    .innerJoin(jobs, eq(evaluations.jobId, jobs.id))
    .where(isNotNull(evaluations.reportNum))
    .orderBy(desc(evaluations.reportNum), desc(evaluations.createdAt));
  const seen = new Set<number>();
  return rows.filter((r) => (seen.has(r.reportNum!) ? false : (seen.add(r.reportNum!), true)));
}

export async function reportByNum(num: number) {
  const [row] = await db()
    .select({
      jobId: jobs.id,
      reportNum: evaluations.reportNum,
      reportPath: evaluations.reportPath,
      company: jobs.company,
      title: jobs.title,
      score: evaluations.globalScore,
      priority: jobs.priority,
      status: jobs.status,
    })
    .from(evaluations)
    .innerJoin(jobs, eq(evaluations.jobId, jobs.id))
    .where(eq(evaluations.reportNum, num))
    .orderBy(desc(evaluations.createdAt))
    .limit(1);
  return row ?? null;
}

// ── Inbox ───────────────────────────────────────────────────────────────────

export async function openTaskCount(): Promise<number> {
  try {
    const [r] = await db().select({ n: count() }).from(humanTasks).where(eq(humanTasks.status, 'open'));
    return r?.n ?? 0;
  } catch {
    return 0;
  }
}

export async function openTasks() {
  return db()
    .select({
      id: humanTasks.id,
      type: humanTasks.type,
      title: humanTasks.title,
      question: humanTasks.question,
      suggestion: humanTasks.suggestion,
      reason: humanTasks.reason,
      links: humanTasks.links,
      jobId: humanTasks.jobId,
      createdAt: humanTasks.createdAt,
      company: jobs.company,
      jobTitle: jobs.title,
    })
    .from(humanTasks)
    .leftJoin(jobs, eq(humanTasks.jobId, jobs.id))
    .where(eq(humanTasks.status, 'open'))
    .orderBy(desc(humanTasks.createdAt));
}

export async function recentlyResolvedTasks(limit = 10) {
  return db()
    .select({ id: humanTasks.id, type: humanTasks.type, title: humanTasks.title, status: humanTasks.status, resolvedAt: humanTasks.resolvedAt })
    .from(humanTasks)
    .where(ne(humanTasks.status, 'open'))
    .orderBy(desc(humanTasks.resolvedAt))
    .limit(limit);
}
