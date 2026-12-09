import 'server-only';
import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNotNull, lt, notInArray, or, sql, type SQL } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { db } from './db.ts';
import { ACTION_GROUPS, type ActionGroup } from './event-meta.ts';

const { agentEvents, agentRuns, jobs, jobSources, settings, llmCalls, triageResults, jobStatusHistory, blockedEvents, evaluations } = schema;

export type EventRow = typeof agentEvents.$inferSelect;

export { ACTION_GROUPS, type ActionGroup };

export interface EventFilters {
  group?: ActionGroup;
  result?: string;
  runId?: string;
  jobId?: string;
  before?: number; // id cursor (exclusive)
  after?: number; // only newer than this id
  limit?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string | undefined): s is string => !!s && UUID_RE.test(s);

export async function listEvents(f: EventFilters = {}): Promise<EventRow[]> {
  const w: (SQL | undefined)[] = [];
  if (f.group === 'discovery') w.push(inArray(agentEvents.action, [...ACTION_GROUPS.discovery]));
  if (f.group === 'judgment') w.push(inArray(agentEvents.action, [...ACTION_GROUPS.judgment]));
  if (f.group === 'errors') w.push(or(inArray(agentEvents.result, ['error', 'blocked']), eq(agentEvents.action, 'ERROR')));
  if (f.result) w.push(eq(agentEvents.result, f.result));
  if (isUuid(f.runId)) w.push(eq(agentEvents.runId, f.runId));
  if (isUuid(f.jobId)) w.push(eq(agentEvents.jobId, f.jobId));
  if (f.before) w.push(lt(agentEvents.id, f.before));
  if (f.after) w.push(gt(agentEvents.id, f.after));
  return db()
    .select()
    .from(agentEvents)
    .where(and(...w))
    .orderBy(desc(agentEvents.id))
    .limit(Math.min(f.limit ?? 100, 500));
}

export async function getEvent(id: number): Promise<EventRow | undefined> {
  const [r] = await db().select().from(agentEvents).where(eq(agentEvents.id, id));
  return r;
}

export async function recentRuns(n = 20) {
  return db().select().from(agentRuns).orderBy(desc(agentRuns.startedAt)).limit(n);
}

// ── Control bar status ──────────────────────────────────────────────────────
export async function controlStatus() {
  const d = db();
  const [[s], [active], [last], [spend]] = await Promise.all([
    d.select().from(settings).where(eq(settings.id, 1)),
    d.select().from(agentRuns).where(inArray(agentRuns.status, ['running', 'requested', 'cancelling'])).orderBy(desc(agentRuns.startedAt)).limit(1),
    d.select().from(agentRuns).where(notInArray(agentRuns.status, ['running', 'requested', 'cancelling'])).orderBy(desc(agentRuns.startedAt)).limit(1),
    d
      .select({ total: sql<number>`coalesce(sum(${llmCalls.costUsd}), 0)::float8` })
      .from(llmCalls)
      .where(gte(llmCalls.createdAt, sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`)),
  ]);
  return {
    paused: s?.value?.paused ?? false,
    active: active ?? null,
    last: last ?? null,
    spendToday: spend?.total ?? 0,
  };
}

// ── Jobs list ───────────────────────────────────────────────────────────────
export interface JobFilters {
  status: string[];
  reason?: string;
  kind?: string;
  country?: string;
  q?: string;
  minRelevance?: number;
  sort: 'relevance' | 'first_seen';
  page: number;
}
export const JOBS_PAGE_SIZE = 50;

function jobWhere(f: JobFilters) {
  const w: (SQL | undefined)[] = [];
  if (f.status.length) w.push(inArray(jobs.status, f.status as never[]));
  if (f.reason) w.push(eq(jobs.reasonCode, f.reason as never));
  if (f.kind) w.push(eq(jobSources.kind, f.kind));
  if (f.country) w.push(eq(jobs.country, f.country.toUpperCase()));
  if (f.q) {
    const like = `%${f.q.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    w.push(or(ilike(jobs.title, like), ilike(jobs.company, like)));
  }
  if (f.minRelevance !== undefined && !Number.isNaN(f.minRelevance)) w.push(gte(jobs.relevanceScore, f.minRelevance));
  return and(...w);
}

export async function listJobs(f: JobFilters) {
  const where = jobWhere(f);
  const order =
    f.sort === 'relevance'
      ? [sql`${jobs.relevanceScore} desc nulls last`, desc(jobs.firstSeenAt)]
      : [desc(jobs.firstSeenAt)];
  const [rows, [tot]] = await Promise.all([
    db()
      .select({
        id: jobs.id,
        company: jobs.company,
        title: jobs.title,
        locations: jobs.locations,
        country: jobs.country,
        remotePolicy: jobs.remotePolicy,
        kind: jobSources.kind,
        status: jobs.status,
        reasonCode: jobs.reasonCode,
        reasonDetail: jobs.reasonDetail,
        relevance: jobs.relevanceScore,
        score: jobs.evaluationScore,
        firstSeenAt: jobs.firstSeenAt,
      })
      .from(jobs)
      .innerJoin(jobSources, eq(jobs.sourceId, jobSources.id))
      .where(where)
      .orderBy(...order)
      .limit(JOBS_PAGE_SIZE)
      .offset((Math.max(f.page, 1) - 1) * JOBS_PAGE_SIZE),
    db().select({ n: count() }).from(jobs).innerJoin(jobSources, eq(jobs.sourceId, jobSources.id)).where(where),
  ]);
  return { rows, total: tot?.n ?? 0 };
}

export async function jobFacets() {
  const [kinds, reasons, countries] = await Promise.all([
    db().selectDistinct({ v: jobSources.kind }).from(jobSources).orderBy(asc(jobSources.kind)),
    db().selectDistinct({ v: jobs.reasonCode }).from(jobs).where(isNotNull(jobs.reasonCode)).orderBy(asc(jobs.reasonCode)),
    db().selectDistinct({ v: jobs.country }).from(jobs).where(isNotNull(jobs.country)).orderBy(asc(jobs.country)),
  ]);
  return { kinds: kinds.map((r) => r.v), reasons: reasons.map((r) => r.v!), countries: countries.map((r) => r.v!) };
}

// ── Job detail ──────────────────────────────────────────────────────────────
export async function jobDetail(id: string) {
  const d = db();
  const [row] = await d
    .select({ job: jobs, source: { id: jobSources.id, name: jobSources.name, kind: jobSources.kind } })
    .from(jobs)
    .innerJoin(jobSources, eq(jobs.sourceId, jobSources.id))
    .where(eq(jobs.id, id));
  if (!row) return null;
  const [triage, history, events, calls, evals] = await Promise.all([
    d.select().from(triageResults).where(eq(triageResults.jobId, id)).orderBy(asc(triageResults.createdAt)),
    d.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, id)).orderBy(asc(jobStatusHistory.id)),
    listEvents({ jobId: id, limit: 200 }),
    d.select().from(llmCalls).where(eq(llmCalls.jobId, id)).orderBy(desc(llmCalls.createdAt)),
    d.select().from(evaluations).where(eq(evaluations.jobId, id)).orderBy(desc(evaluations.createdAt)).limit(1),
  ]);
  return { ...row, triage, history, events, calls, evaluation: evals[0] ?? null };
}

// ── Sources ─────────────────────────────────────────────────────────────────
export async function sourcesOverview() {
  const d = db();
  const [sources, counts, blocked] = await Promise.all([
    d.select().from(jobSources).orderBy(asc(jobSources.kind), asc(jobSources.name)),
    // matched = got past the role/location filters; applied = an application really went out
    d
      .select({
        sourceId: jobs.sourceId,
        n: count(),
        matched: sql<number>`count(*) filter (where ${jobs.status} <> 'DUPLICATE' and not (${jobs.status} = 'REJECTED' and ${jobs.reasonCode} in ('TITLE_NO_POSITIVE','TITLE_NEGATIVE','MARKET_MISMATCH','EMPLOYMENT_TYPE_MISMATCH','REMOTE_POLICY_MISMATCH')))`.mapWith(Number),
        applied: sql<number>`count(*) filter (where exists (select 1 from applications a where a.job_id = ${jobs.id} and a.status in ('SUBMITTED','SUBMISSION_UNCONFIRMED')))`.mapWith(Number),
      })
      .from(jobs)
      .groupBy(jobs.sourceId),
    d.select().from(blockedEvents).orderBy(desc(blockedEvents.id)).limit(30),
  ]);
  const byId = new Map(counts.map((c) => [c.sourceId, c]));
  return {
    sources: sources
      .map((s) => {
        const c = byId.get(s.id);
        return { ...s, jobCount: c?.n ?? 0, matchedCount: c?.matched ?? 0, appliedCount: c?.applied ?? 0 };
      })
      .sort((a, b) => b.appliedCount - a.appliedCount || b.matchedCount - a.matchedCount || a.name.localeCompare(b.name)),
    blocked,
  };
}
