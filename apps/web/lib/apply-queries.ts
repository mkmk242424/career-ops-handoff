// Queries for the human side of applying: inbox groups, applications, settings. Server-only.
import 'server-only';
import { and, asc, count, desc, eq, gte, like, sql } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { getSettings } from '@db/repos.ts';
import { loadProfile, profileGaps } from '@career-ops/core';
import { db } from './db.ts';
import { repoRoot } from './reports-fs.ts';

const { applications, applicationFields, evaluations, jobSources, applicationStatusHistory, approvals, documents, humanTasks, jobs, llmCalls, standingAnswers, submissionAttempts, artifacts } = schema;

const utcDayStart = sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;

/** Calls made through the Claude subscription today (model like 'claude-cli:%'). */
export async function subscriptionCallsToday(): Promise<number> {
  try {
    const [r] = await db().select({ n: count() }).from(llmCalls).where(and(like(llmCalls.model, 'claude-cli:%'), gte(llmCalls.createdAt, utcDayStart)));
    return r?.n ?? 0;
  } catch {
    return 0;
  }
}

export async function awaitingApprovalCount(): Promise<number> {
  try {
    const [r] = await db().select({ n: count() }).from(applications).where(eq(applications.status, 'READY_FOR_REVIEW'));
    return r?.n ?? 0;
  } catch {
    return 0;
  }
}

// ── Inbox ───────────────────────────────────────────────────────────────────
export async function inboxTasks() {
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
      applicationId: humanTasks.applicationId,
      createdAt: humanTasks.createdAt,
      company: jobs.company,
      jobTitle: jobs.title,
      applyUrl: sql<string | null>`coalesce(${jobs.applicationUrl}, ${jobs.url})`,
      appStatus: applications.status,
      reviewHash: applications.reviewPackageHash,
      field: {
        id: applicationFields.id,
        label: applicationFields.label,
        type: applicationFields.type,
        required: applicationFields.required,
        options: applicationFields.options,
        fieldClass: applicationFields.fieldClass,
        proposedValue: applicationFields.proposedValue,
        valueSource: applicationFields.valueSource,
        citation: applicationFields.citation,
      },
    })
    .from(humanTasks)
    .leftJoin(jobs, eq(humanTasks.jobId, jobs.id))
    .leftJoin(applications, eq(humanTasks.applicationId, applications.id))
    .leftJoin(applicationFields, eq(humanTasks.fieldId, applicationFields.id))
    .where(eq(humanTasks.status, 'open'))
    .orderBy(asc(humanTasks.createdAt));
}
export type InboxTask = Awaited<ReturnType<typeof inboxTasks>>[number];

// ── Applications ────────────────────────────────────────────────────────────
export async function applicationsList() {
  return db()
    .select({
      id: applications.id,
      status: applications.status,
      outcome: applications.outcome,
      ats: applications.ats,
      applyUrl: sql<string | null>`coalesce(${jobs.applicationUrl}, ${jobs.url})`,
      reviewHash: applications.reviewPackageHash,
      reasonDetail: applications.reasonDetail,
      updatedAt: applications.updatedAt,
      jobId: jobs.id,
      company: jobs.company,
      title: jobs.title,
      score: jobs.evaluationScore,
      // newest tailored resume PDF for this application, and how many form questions have an answer
      resumeId: sql<string | null>`(select d.id from documents d where d.application_id = ${applications.id} and d.kind = 'cv_pdf' and d.path ilike '%.pdf' order by d.created_at desc limit 1)`,
      answered: sql<number>`(select count(*)::int from application_fields f where f.application_id = ${applications.id} and coalesce(f.final_value, f.human_value, f.proposed_value, '') <> '')`,
    })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .orderBy(sql`(${applications.status} = 'READY_FOR_REVIEW') desc`, desc(applications.updatedAt))
    .limit(200);
}

export async function applicationDetail(id: string) {
  const d = db();
  const [row] = await d
    .select({
      app: applications,
      job: {
        id: jobs.id, company: jobs.company, title: jobs.title, url: jobs.url, applicationUrl: jobs.applicationUrl, score: jobs.evaluationScore,
        locations: jobs.locations, remotePolicy: jobs.remotePolicy, employmentType: jobs.employmentType, seniority: jobs.seniority,
        salaryMin: jobs.salaryMin, salaryMax: jobs.salaryMax, currency: jobs.currency, postedAt: jobs.postedAt, firstSeenAt: jobs.firstSeenAt,
        priority: jobs.priority, sourceId: jobs.sourceId, technologies: jobs.technologies,
      },
      sourceKind: jobSources.kind,
      sourceName: jobSources.name,
    })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .leftJoin(jobSources, eq(jobs.sourceId, jobSources.id))
    .where(eq(applications.id, id));
  if (!row) return null;
  const [history, fields, docs, approvalRows, attempts, tasks, [evaluation]] = await Promise.all([
    d.select().from(applicationStatusHistory).where(eq(applicationStatusHistory.applicationId, id)).orderBy(asc(applicationStatusHistory.id)),
    d.select().from(applicationFields).where(eq(applicationFields.applicationId, id)).orderBy(asc(applicationFields.updatedAt)),
    d.select().from(documents).where(eq(documents.applicationId, id)).orderBy(asc(documents.createdAt)),
    d.select().from(approvals).where(eq(approvals.applicationId, id)).orderBy(desc(approvals.approvedAt)),
    d.select().from(submissionAttempts).where(eq(submissionAttempts.applicationId, id)).orderBy(desc(submissionAttempts.attemptNo)),
    d.select({ id: humanTasks.id, type: humanTasks.type, title: humanTasks.title, status: humanTasks.status }).from(humanTasks).where(eq(humanTasks.applicationId, id)).orderBy(desc(humanTasks.createdAt)).limit(20),
    d
      .select({ archetype: evaluations.archetype, subScores: evaluations.subScores, blocks: evaluations.blocks, globalScore: evaluations.globalScore, reportNum: evaluations.reportNum, reportPath: evaluations.reportPath, createdAt: evaluations.createdAt })
      .from(evaluations)
      .where(and(eq(evaluations.jobId, row.job.id), eq(evaluations.isAudit, false)))
      .orderBy(desc(evaluations.createdAt))
      .limit(1),
  ]);
  // Rehearsal screenshot: the newest screenshot artifact referenced from this application's events.
  const [shot] = await d
    .select({ sha: artifacts.sha256 })
    .from(artifacts)
    .where(and(eq(artifacts.kind, 'screenshot'), sql`exists (select 1 from agent_events e where e.application_id = ${id} and e.evidence::text like '%' || ${artifacts.sha256} || '%')`))
    .orderBy(desc(artifacts.createdAt))
    .limit(1);
  return { ...row, history, fields, docs, approvals: approvalRows, attempts, tasks, evaluation: evaluation ?? null, rehearsalSha: shot?.sha ?? null };
}
export type ApplicationDetail = NonNullable<Awaited<ReturnType<typeof applicationDetail>>>;

// ── Applied tracker ─────────────────────────────────────────────────────────
const SENT = ['SUBMITTED', 'SUBMISSION_UNCONFIRMED'] as const;

/** Every application the agent sent (confirmed or not), newest first, with source, documents, answers and proof. */
export async function appliedList() {
  const d = db();
  const rows = await d
    .select({
      id: applications.id,
      status: applications.status,
      outcome: applications.outcome,
      ats: applications.ats,
      reviewPackage: applications.reviewPackage,
      jobId: jobs.id,
      company: jobs.company,
      title: jobs.title,
      locations: jobs.locations,
      remotePolicy: jobs.remotePolicy,
      score: jobs.evaluationScore,
      postingUrl: jobs.url,
      applyUrl: sql<string | null>`coalesce(${jobs.applicationUrl}, ${jobs.url})`,
      postedAt: jobs.postedAt,
      firstSeenAt: jobs.firstSeenAt,
      sourceName: jobSources.name,
      sourceKind: jobSources.kind,
    })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .leftJoin(jobSources, eq(jobs.sourceId, jobSources.id))
    .where(sql`${applications.status} in (${sql.join(SENT.map((s) => sql`${s}`), sql`, `)})`);
  const out = await Promise.all(
    rows.map(async (r) => {
      const [attempt] = await d
        .select()
        .from(submissionAttempts)
        .where(and(eq(submissionAttempts.applicationId, r.id), sql`${submissionAttempts.clickedAt} is not null`))
        .orderBy(desc(submissionAttempts.attemptNo))
        .limit(1);
      const approval = attempt ? (await d.select().from(approvals).where(eq(approvals.id, attempt.approvalId)))[0] : undefined;
      const docs = await d.select().from(documents).where(eq(documents.applicationId, r.id)).orderBy(desc(documents.createdAt));
      const fields = await d
        .select({ atsFieldId: applicationFields.atsFieldId, label: applicationFields.label })
        .from(applicationFields)
        .where(eq(applicationFields.applicationId, r.id));
      const [evaluation] = await d
        .select({ reportNum: evaluations.reportNum })
        .from(evaluations)
        .where(and(eq(evaluations.jobId, r.jobId), eq(evaluations.isAudit, false)))
        .orderBy(desc(evaluations.createdAt))
        .limit(1);
      const labels = new Map(fields.map((f) => [f.atsFieldId, f.label]));
      const sent = ((r.reviewPackage as { fields?: Record<string, string> } | null)?.fields ?? {}) as Record<string, string>;
      const answers = Object.entries(sent)
        .filter(([, v]) => v !== '')
        .map(([id, value]) => ({ label: labels.get(id) ?? id, value }));
      const ev = (attempt?.evidence ?? {}) as Record<string, unknown>;
      const pdf = (kind: string) => docs.find((x) => x.kind === kind && !!x.path && /\.pdf$/i.test(x.path));
      const submittedAt = attempt?.clickedAt ?? attempt?.finishedAt ?? null;
      const posted = r.postedAt ?? r.firstSeenAt;
      return {
        ...r,
        submittedAt,
        ageAtApplyDays: submittedAt && posted ? (submittedAt.getTime() - posted.getTime()) / 86_400_000 : null,
        approver: approval?.approver ?? null,
        result: attempt?.result ?? null,
        screenshotSha: typeof ev.screenshotSha === 'string' && /^[0-9a-f]{64}$/.test(ev.screenshotSha) ? ev.screenshotSha : null,
        resumeId: pdf('cv_pdf')?.id ?? null,
        coverId: pdf('cover_letter')?.id ?? null,
        reportNum: evaluation?.reportNum ?? null,
        answers,
      };
    }),
  );
  return out.sort((a, b) => (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0));
}
export type AppliedRow = Awaited<ReturnType<typeof appliedList>>[number];

// ── Settings page ───────────────────────────────────────────────────────────
export async function settingsPageData() {
  const [settings, standing, calls] = await Promise.all([
    getSettings(db()),
    db().select().from(standingAnswers).orderBy(asc(standingAnswers.key)),
    subscriptionCallsToday(),
  ]);
  let gaps: string[] = [];
  let profileError: string | null = null;
  try {
    gaps = profileGaps(loadProfile(repoRoot()));
  } catch (e) {
    profileError = (e as Error).message;
  }
  return { settings, standing, calls, gaps, profileError };
}
