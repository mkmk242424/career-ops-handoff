// Triage: VERIFIED → TRIAGED | REJECTED.
//   1. deterministic rules (pure, @career-ops/core applyRules) — no LLM cost for obvious misses
//   2. cheap LLM relevance score (fast model); LLM PROPOSES, this code decides via the threshold.
//      Above the threshold the same call returns the compact evaluation the evaluate stage scores in code.
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { applyRules, loadPortals, loadProfile, type ReasonCode } from '@career-ops/core';
import { schema, transitionJob, type Job } from '@career-ops/db';
import { AGGREGATOR_KINDS, LINKEDIN_HOLD_MS, linkedinFromProvenance } from '@career-ops/sources';
import { DeferError, llmBudgetDeferral, reserveForApplications, type RowStage, type StageContext } from '../stage.ts';
import { TriageOutput, buildTriagePrompt, buildTriageUser } from '../prompts/triage.ts';

const ACTOR = 'stage:triage' as const;
const HOUR_MS = 3_600_000;

export function dealBreakersFromProfile(rootDir: string): string[] {
  try {
    const p = loadProfile(rootDir) as Record<string, any>;
    const raw = p.deal_breakers ?? p.narrative?.deal_breakers ?? p.target_roles?.deal_breakers;
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** config/profile.yml compensation.minimum ("120K", "120000") as an annual amount in compensation.currency; undefined when unset. */
export function salaryFloorFromProfile(rootDir: string): { amount: number; currency: string } | undefined {
  try {
    const c = (loadProfile(rootDir) as Record<string, any>).compensation ?? {};
    const m = /([\d.,]+)\s*(k)?/i.exec(String(c.minimum ?? ''));
    if (!m) return undefined;
    const amount = Number(m[1]!.replace(/,/g, '')) * (m[2] ? 1000 : 1);
    return amount > 0 ? { amount, currency: String(c.currency ?? 'CAD').toUpperCase() } : undefined;
  } catch {
    return undefined;
  }
}

const USD_PER_CAD = 0.73;

/** The floor in the job's own salary units, or undefined (no floor, or pay that is not an annual figure). */
export function salaryFloorFor(job: { currency?: string | null; salaryMax?: number | null }, floor: { amount: number; currency: string } | undefined): number | undefined {
  if (!floor || !job.salaryMax || job.salaryMax < 10_000) return undefined; // hourly / monthly figures are not compared
  const cur = (job.currency ?? floor.currency).toUpperCase();
  if (cur === floor.currency) return floor.amount;
  if (floor.currency === 'CAD' && cur === 'USD') return Math.round(floor.amount * USD_PER_CAD);
  if (floor.currency === 'USD' && cur === 'CAD') return Math.round(floor.amount / USD_PER_CAD);
  return undefined; // other currencies: no reliable conversion, skip
}

async function triageCallsToday(ctx: StageContext): Promise<number> {
  const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.llmCalls)
    .where(
      and(
        eq(schema.llmCalls.promptId, 'triage'),
        gte(schema.llmCalls.createdAt, midnight),
        // Calls the provider refused (usage limit: no output) did no triage and don't count toward the cap.
        sql`(${schema.llmCalls.validation}->>'ok' = 'true' or coalesce(${schema.llmCalls.outputTokens}, 0) > 0)`,
      ),
    );
  return Number(row?.n ?? 0);
}

/**
 * Hold (no LLM spend) for an aggregator copy whose apply link is a LinkedIn job page: the logged-in LinkedIn source will
 * fetch that posting (discovery queues provenance.linkedin ids) and normalize then marks this copy DUPLICATE of it.
 * The copy stays VERIFIED and is re-tried hourly. It is never lost: no hold when LinkedIn is not connected / paused, or
 * once the copy is older than LINKEDIN_HOLD_MS (48 h) - then it is triaged as a normal aggregator job.
 * Returns the defer reason, or null to proceed.
 */
export async function linkedinHold(job: Job, ctx: StageContext, now: Date = new Date()): Promise<string | null> {
  const id = linkedinFromProvenance(job.provenance);
  if (!id || now.getTime() - job.firstSeenAt.getTime() >= LINKEDIN_HOLD_MS) return null;
  const [own] = await ctx.db.select({ kind: schema.jobSources.kind }).from(schema.jobSources).where(eq(schema.jobSources.id, job.sourceId));
  if (!own || own.kind === 'linkedin' || !AGGREGATOR_KINDS.includes(own.kind)) return null;
  const sources = await ctx.db.select().from(schema.jobSources).where(and(eq(schema.jobSources.kind, 'linkedin'), eq(schema.jobSources.enabled, true)));
  const live = sources.filter((s) => s.config.session_ok === true && (!s.blockedUntil || s.blockedUntil <= now));
  if (live.length === 0) return null;
  const li = await ctx.db
    .select({ status: schema.jobs.status })
    .from(schema.jobs)
    .where(and(inArray(schema.jobs.sourceId, live.map((s) => s.id)), eq(schema.jobs.sourceJobId, id)));
  // The LinkedIn job exists and has moved past normalize: normalize already settled the duplicate question; carry on.
  if (li.some((r) => r.status !== 'DISCOVERED' && r.status !== 'NORMALIZED')) return null;
  return `waiting for LinkedIn posting ${id} (fetched via the logged-in LinkedIn source, up to 48 h)`;
}

async function process(job: Job, ctx: StageContext): Promise<void> {
  const base = { jobId: job.id, actor: ACTOR, runId: ctx.runId, from: 'VERIFIED' as const };

  // ── 1. deterministic rules ──
  const portals = loadPortals(ctx.rootDir);
  const rules = applyRules(job, {
    settings: ctx.settings,
    titleFilter: portals.titleFilter,
    dealBreakers: dealBreakersFromProfile(ctx.rootDir),
    minSalaryUsd: salaryFloorFor(job, salaryFloorFromProfile(ctx.rootDir)),
  });
  // triage_results rows are written only on the decision path, in the same transaction as the transition,
  // so a retry (Defer, crash, thrown error) never leaves orphan rows behind.
  const rulesRow = {
    jobId: job.id,
    stage: 'rules',
    passed: rules.pass,
    reasons: rules.pass ? rules.notes.map((n) => ({ code: 'NOTE', detail: n })) : rules.hits,
  };

  if (!rules.pass) {
    const first = rules.hits[0]!;
    await ctx.db.transaction(async (tx) => {
      await tx.insert(schema.triageResults).values(rulesRow);
      await transitionJob(tx, {
        ...base,
        to: 'REJECTED',
        reasonCode: first.code,
        reasonDetail: rules.hits.map((h) => `${h.code}: ${h.detail}`).join(' | '),
        action: 'JOB_RULE_REJECTED',
        result: 'rejected',
        summary: `Rule-rejected (${first.code}): ${first.detail}`,
        evidence: { hits: rules.hits },
      });
    });
    return;
  }

  // ── 1b. pending LinkedIn posting: hold before spending any LLM call ──
  const hold = await linkedinHold(job, ctx);
  if (hold) throw new DeferError(hold, HOUR_MS);

  // ── 1c. apply-to-all: the rules are the whole filter; no model call ──
  if (ctx.settings.jobSelection === 'all') {
    await ctx.db.transaction(async (tx) => {
      await tx.insert(schema.triageResults).values(rulesRow);
      await transitionJob(tx, {
        ...base,
        to: 'TRIAGED',
        action: 'JOB_TRIAGED',
        result: 'ok',
        summary: 'Passed the rules (apply-to-all: no AI sorting)',
        evidence: { jobSelection: 'all', notes: rules.notes },
      });
    });
    return;
  }

  // ── 2. backfill cap (bounds LLM triage volume per day) ──
  if ((await triageCallsToday(ctx)) >= ctx.settings.budget.backfillMaxTriage) {
    throw new DeferError(`triage backfill cap reached (${ctx.settings.budget.backfillMaxTriage}/day)`, HOUR_MS);
  }
  await reserveForApplications(ctx);

  // ── 3. LLM relevance ──
  const res = await ctx.llm.structured({
    role: 'fast',
    reasoning: 'minimal',
    // Rebuilt per row: cheap, byte-stable, and picks up cv/profile edits. A job that passes also gets the compact
    // evaluation in this same call (read back by the evaluate stage through llmCallId), so evaluate needs no model call.
    prompt: buildTriagePrompt(ctx.rootDir, ctx.settings.thresholds.triageMinRelevance),
    user: buildTriageUser(job),
    schema: TriageOutput,
    maxTokens: 2500,
    context: { jobId: job.id, runId: ctx.runId ?? undefined },
  });
  if (!res.ok) {
    if (res.error.kind === 'budget_exceeded') throw llmBudgetDeferral(res.error);
    throw new Error(`triage LLM call failed: ${JSON.stringify(res.error)}`);
  }

  const out = res.value;
  const reasons = out.reasons.map((r) => r.slice(0, 160));
  const llmRow = {
    jobId: job.id,
    stage: 'llm',
    passed: out.relevance >= ctx.settings.thresholds.triageMinRelevance,
    relevance: out.relevance,
    reasons: [
      ...reasons.map((detail) => ({ code: 'REASON', detail })),
      ...out.mismatches.map((detail) => ({ code: 'MISMATCH', detail })),
      ...(out.injection_suspected ? [{ code: 'INJECTION_SUSPECTED', detail: 'model flagged instructions inside the job posting' }] : []),
    ],
    llmCallId: res.callId,
  };

  const evidence = {
    relevance: out.relevance,
    llmCallId: res.callId,
    mismatches: out.mismatches,
    ...(out.injection_suspected ? { injectionSuspected: true } : {}),
  };

  // The model proposes a score; code applies the threshold.
  await ctx.db.transaction(async (tx) => {
    await tx.insert(schema.triageResults).values(rulesRow);
    await tx.insert(schema.triageResults).values(llmRow);
    if (out.relevance < ctx.settings.thresholds.triageMinRelevance) {
      await transitionJob(tx, {
        ...base,
        to: 'REJECTED',
        reasonCode: 'LOW_RELEVANCE' satisfies ReasonCode,
        reasonDetail: reasons.join(' | '),
        patch: { relevanceScore: out.relevance },
        action: 'JOB_TRIAGED',
        result: 'rejected',
        summary: `Low relevance ${out.relevance}/100 — ${reasons[0]}`,
        evidence,
      });
      return;
    }
    await transitionJob(tx, {
      ...base,
      to: 'TRIAGED',
      patch: { relevanceScore: out.relevance },
      action: 'JOB_TRIAGED',
      result: 'ok',
      summary: `Triaged ${out.relevance}/100 — ${reasons[0]}`,
      evidence,
    });
  });
}

export const triageStage: RowStage<'jobs'> = {
  name: 'triage',
  table: 'jobs',
  input: 'VERIFIED',
  batchSize: 10,
  concurrency: 5,
  leaseMs: 120_000,
  maxAttempts: 4,
  enabled: (s) => s.stages.evaluation && !s.paused,
  process,
};
