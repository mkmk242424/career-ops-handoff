import 'server-only';
import { sql } from 'drizzle-orm';
import { getSettings } from '@db/repos.ts';
import { db } from '@/lib/db';

type Row = Record<string, unknown>;
const rows = (r: unknown): Row[] => (Array.isArray(r) ? r : ((r as { rows?: Row[] }).rows ?? [])) as Row[];
const num = (v: unknown): number => Number(v ?? 0) || 0;

export interface OverviewStats {
  found: { today: number; week: number };
  shortlisted: { today: number; week: number };
  applied: { today: number; week: number };
  responses: { week: number; interviews: number };
  funnel: Array<{ stage: string; count: number }>;
  budget: { used: number; cap: number };
  schedule: { mode: string; intervalMinutes: number; lastRunAt: Date | null; nextRunAt: Date | null; running: boolean };
  switches: { submitEnabled: boolean; autoApprove: boolean; maxPerDay: number; maxJobAgeDays: number };
}

export async function overviewStats(): Promise<OverviewStats> {
  const d = db();
  const [counts] = rows(
    await d.execute(sql`
      select
        (select count(*) from jobs where first_seen_at > now() - interval '1 day') as found_today,
        (select count(*) from jobs where first_seen_at > now() - interval '7 days') as found_week,
        (select count(*) from job_status_history where to_status = 'SHORTLISTED' and created_at > now() - interval '1 day') as sl_today,
        (select count(*) from job_status_history where to_status = 'SHORTLISTED' and created_at > now() - interval '7 days') as sl_week,
        -- sent = the application really went through; a Submit click that ended at a security code or CAPTCHA is not
        (select count(distinct s.application_id) from submission_attempts s join applications a on a.id = s.application_id where s.clicked_at > now() - interval '1 day' and a.status in ('SUBMITTED','SUBMISSION_UNCONFIRMED')) as ap_today,
        (select count(distinct s.application_id) from submission_attempts s join applications a on a.id = s.application_id where s.clicked_at > now() - interval '7 days' and a.status in ('SUBMITTED','SUBMISSION_UNCONFIRMED')) as ap_week,
        (select count(*) from applications where outcome <> 'none' and updated_at > now() - interval '7 days') as resp_week,
        (select count(*) from applications where outcome in ('interview', 'offer')) as interviews,
        (select count(*) from llm_calls where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc') as llm_today
    `),
  );
  const [funnel] = rows(
    await d.execute(sql`
      with recent as (select id, status, reason_code from jobs where first_seen_at > now() - interval '7 days')
      select
        (select count(*) from recent) as found,
        (select count(*) from recent where status <> 'DUPLICATE' and not (status = 'REJECTED' and reason_code in ('TITLE_NEGATIVE','TITLE_NO_POSITIVE','MARKET_MISMATCH','JOB_TOO_OLD','REMOTE_POLICY_MISMATCH','EMPLOYMENT_TYPE_MISMATCH','DEAL_BREAKER','BELOW_SALARY_FLOOR'))) as passed,
        (select count(*) from recent r where r.status in ('TRIAGED','EVALUATED','SHORTLISTED','ARCHIVED') or exists (select 1 from applications a where a.job_id = r.id)) as relevant,
        (select count(*) from recent r where r.status = 'SHORTLISTED' or exists (select 1 from applications a where a.job_id = r.id)) as shortlisted,
        (select count(*) from recent r where exists (select 1 from applications a where a.job_id = r.id and a.status in ('SUBMITTED','SUBMISSION_UNCONFIRMED'))) as applied
    `),
  );
  const [run] = rows(await d.execute(sql`select max(coalesce(completed_at, started_at)) as last, bool_or(status in ('running','requested')) as running from agent_runs where started_at > now() - interval '2 days' or status in ('running','requested')`));
  const s = await getSettings(d);
  const lastRunAt = run?.last ? new Date(String(run.last)) : null;
  const interval = s.schedule.intervalMinutes ?? 180;
  return {
    found: { today: num(counts?.found_today), week: num(counts?.found_week) },
    shortlisted: { today: num(counts?.sl_today), week: num(counts?.sl_week) },
    applied: { today: num(counts?.ap_today), week: num(counts?.ap_week) },
    responses: { week: num(counts?.resp_week), interviews: num(counts?.interviews) },
    funnel: [
      { stage: 'Found', count: num(funnel?.found) },
      { stage: 'Passed filters', count: num(funnel?.passed) },
      { stage: 'Relevant (AI triage)', count: num(funnel?.relevant) },
      { stage: 'Shortlisted', count: num(funnel?.shortlisted) },
      { stage: 'Applied', count: num(funnel?.applied) },
    ],
    budget: { used: num(counts?.llm_today), cap: s.budget.dailySubscriptionCalls },
    schedule: {
      mode: s.schedule.mode,
      intervalMinutes: interval,
      lastRunAt,
      nextRunAt: s.schedule.mode === 'interval' && lastRunAt ? new Date(lastRunAt.getTime() + interval * 60_000) : null,
      running: run?.running === true,
    },
    switches: { submitEnabled: s.submitEnabled, autoApprove: s.autoApprove, maxPerDay: s.submissions.maxPerDay, maxJobAgeDays: s.maxJobAgeDays },
  };
}

export interface NeedsItem {
  id: string;
  type: string;
  title: string;
  question: string | null;
  reason: string | null;
  suggestion: string | null;
  links: Array<{ label: string; href: string }>;
  applicationId: string | null;
  jobId: string | null;
  company: string | null;
  createdAt: Date;
}

/** Open tasks, most urgent first: security codes (time-limited), employer replies, gap interview, then the rest. */
export async function needsYou(limit = 30): Promise<NeedsItem[]> {
  const r = rows(
    await db().execute(sql`
      select t.id, t.type, t.title, t.question, t.reason, t.suggestion, t.links, t.application_id, t.job_id, j.company, t.created_at
      from human_tasks t left join jobs j on j.id = t.job_id
      where t.status = 'open'
      order by case t.type when 'SECURITY_CODE' then 0 when 'SEND_NOW' then 1 when 'EMPLOYER_REPLY' then 1 when 'GAP_INTERVIEW' then 2 when 'FIELD_DECISION' then 3 else 4 end, t.created_at desc
      limit ${limit}
    `),
  );
  return r.map((x) => ({
    id: String(x.id),
    type: String(x.type),
    title: String(x.title),
    question: (x.question as string | null) ?? null,
    reason: (x.reason as string | null) ?? null,
    suggestion: (x.suggestion as string | null) ?? null,
    links: Array.isArray(x.links) ? (x.links as Array<{ label: string; href: string }>).filter((l) => /^https:\/\//.test(String(l?.href))) : [],
    applicationId: (x.application_id as string | null) ?? null,
    jobId: (x.job_id as string | null) ?? null,
    company: (x.company as string | null) ?? null,
    createdAt: new Date(String(x.created_at)),
  }));
}

export interface RecentApp {
  id: string;
  company: string;
  title: string;
  status: string;
  outcome: string;
  score: number | null;
  matchPercent: number | null;
  updatedAt: Date;
}

export async function recentApplications(limit = 12): Promise<RecentApp[]> {
  const r = rows(
    await db().execute(sql`
      select a.id, j.company, j.title, a.status, a.outcome, j.evaluation_score, a.updated_at,
        (select (d.fact_guard_report->'match'->>'percent')::int from documents d where d.job_id = a.job_id and d.kind = 'cv_pdf' order by d.created_at desc limit 1) as match_percent
      from applications a join jobs j on j.id = a.job_id
      where a.status <> 'CANCELLED'
      order by a.updated_at desc
      limit ${limit}
    `),
  );
  return r.map((x) => ({
    id: String(x.id),
    company: String(x.company),
    title: String(x.title),
    status: String(x.status),
    outcome: String(x.outcome),
    score: x.evaluation_score === null || x.evaluation_score === undefined ? null : Number(x.evaluation_score),
    matchPercent: x.match_percent === null || x.match_percent === undefined ? null : Number(x.match_percent),
    updatedAt: new Date(String(x.updated_at)),
  }));
}
