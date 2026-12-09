// Evaluate: TRIAGED → EVALUATED → SHORTLISTED | ARCHIVED (one transaction), or FAILED.
//   - NO separate model call: the triage call already returned a compact evaluation (prompts/triage.ts
//     TriageEvaluation) for every job that passed. It is read back here through triage_results.llm_call_id.
//   - CODE verifies every quote against the real CV / posting text (an unverifiable quote is dropped, never re-asked),
//     computes cv_match from requirement coverage and compensation from posted pay vs config/profile.yml, takes the
//     other sub-scores from the model, and computes the global score from settings.weights.
//   - Only a job triaged before this design (no stored evaluation) costs one fast call ('evaluate-lite').
//   - the markdown report is written AFTER the DB commit (idempotent)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import {
  SCORE_DIMENSIONS,
  computeGlobalScore,
  normalizeForQuote,
  priorityFor,
  type DimensionScore,
  type EvaluationProposal,
  type Priority,
  type ReasonCode,
} from '@career-ops/core';
import { createHumanTask, emitEvent, schema, transitionJob, type Job } from '@career-ops/db';
import { DeferError, llmBudgetDeferral, reserveForApplications, type RowStage, type StageContext } from '../stage.ts';
import { TriageOutput, buildTriagePrompt, buildTriageUser, type TriageEvaluation } from '../prompts/triage.ts';
import { buildJobBody, loadCandidateContext } from '../prompts/evaluate.ts';
import { reserveReportNum } from '../reports/numbering.ts';
import { renderReport, reportNumStr, reportRelPath } from '../reports/render.ts';
import { salaryFloorFor, salaryFloorFromProfile } from './triage.ts';

const ACTOR = 'stage:evaluate' as const;
const HOUR_MS = 3_600_000;
export const INJECTION_DETAIL = 'INJECTION_SUSPECTED — needs human review';
/** Prompt id of the one fallback call for a job whose triage answer carries no evaluation. */
export const EVALUATE_LITE_ID = 'evaluate-lite';

const today = (): string => new Date().toISOString().slice(0, 10);

/** Distinct jobs that needed the fallback call today (settings.budget.backfillMaxEvaluations caps them). */
async function fallbackCallsToday(ctx: StageContext): Promise<number> {
  const midnight = new Date(`${today()}T00:00:00.000Z`);
  const [row] = await ctx.db
    .select({ n: sql<number>`count(distinct ${schema.llmCalls.jobId})::int` })
    .from(schema.llmCalls)
    .where(
      and(
        eq(schema.llmCalls.promptId, EVALUATE_LITE_ID),
        gte(schema.llmCalls.createdAt, midnight),
        sql`(${schema.llmCalls.validation}->>'ok' = 'true' or coalesce(${schema.llmCalls.outputTokens}, 0) > 0)`,
      ),
    );
  return Number(row?.n ?? 0);
}

/** The newest triage answer for this job that carries an evaluation, or null. */
export async function storedTriage(ctx: StageContext, jobId: string): Promise<{ out: TriageOutput; callId: string } | null> {
  const rows = await ctx.db
    .select({ id: schema.llmCalls.id, output: schema.llmCalls.output })
    .from(schema.triageResults)
    .innerJoin(schema.llmCalls, eq(schema.llmCalls.id, schema.triageResults.llmCallId))
    .where(and(eq(schema.triageResults.jobId, jobId), eq(schema.triageResults.stage, 'llm')))
    .orderBy(desc(schema.triageResults.createdAt))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const parsed = TriageOutput.safeParse(row.output);
  return parsed.success && parsed.data.evaluation ? { out: parsed.data, callId: row.id } : null;
}

/** Stand-in triage answer for jobSelection 'all': neutral scores, no requirements, no model involved. */
const UNSCORED: TriageOutput = {
  relevance: 0,
  reasons: ['not scored (apply-to-all)'],
  mismatches: [],
  injection_suspected: false,
  evaluation: {
    archetype: 'Not scored (apply-to-all)',
    domain: '',
    function: '',
    tldr: 'Passed the rules; applied to without AI scoring.',
    keywords: [],
    requirements: [],
    scores: { north_star: 3, seniority_fit: 3, growth: 3, company: 3, role_quality: 3, red_flags: 3 },
    postedSalary: null,
    redFlags: [],
    dealBreakersHit: [],
  },
};

// ── Code scoring ───────────────────────────────────────────────────────────────

const MODEL_RATIONALE = 'Fast-model sub-score from the triage answer.';

/** Requirement coverage (must = 2, nice = 1; met = 1, partial = 0.5) as a 1-5 score; 3 when nothing was extracted. */
export function coverageScore(reqs: ReadonlyArray<{ importance: 'must' | 'nice'; status: 'met' | 'partial' | 'gap' }>): { score: number; percent: number | null } {
  let total = 0;
  let got = 0;
  for (const r of reqs) {
    const w = r.importance === 'must' ? 2 : 1;
    total += w;
    got += w * (r.status === 'met' ? 1 : r.status === 'partial' ? 0.5 : 0);
  }
  if (total === 0) return { score: 3, percent: null };
  const percent = Math.round((got / total) * 100);
  return { score: Math.min(5, Math.max(1, 1 + Math.round(percent / 25))), percent };
}

/** Posted pay vs the profile floor: 5 = 15 %+ above, 4 = at/above, 2 = below, 3 = unknown or not comparable. */
export function compensationScore(job: { salaryMax?: number | null }, floor: number | undefined, posted: string | null): { score: number; rationale: string } {
  if (job.salaryMax && floor) {
    if (job.salaryMax >= floor * 1.15) return { score: 5, rationale: `Posted max ${job.salaryMax} is well above the profile minimum ${floor}.` };
    if (job.salaryMax >= floor) return { score: 4, rationale: `Posted max ${job.salaryMax} meets the profile minimum ${floor}.` };
    return { score: 2, rationale: `Posted max ${job.salaryMax} is below the profile minimum ${floor}.` };
  }
  return { score: 3, rationale: posted ? 'Pay is posted but cannot be compared with the profile minimum.' : 'Pay is not stated in the posting.' };
}

/**
 * Build the full EvaluationProposal from the compact triage evaluation. Quotes are checked as substrings
 * (normalizeForQuote): a bad jdQuote is blanked, a bad cvQuote is removed and its "met" becomes "partial".
 */
export function proposalFromTriage(
  ev: TriageEvaluation,
  injectionSuspected: boolean,
  job: Pick<Job, 'seniority' | 'remotePolicy' | 'salaryMin' | 'salaryMax' | 'descriptionText'>,
  corpus: { cv: string; jd: string },
  salaryFloor: number | undefined,
): { proposal: EvaluationProposal; dropped: number; coverage: number | null } {
  const cvN = normalizeForQuote(corpus.cv);
  const jdN = normalizeForQuote(corpus.jd);
  const found = (hay: string, q: string | null): boolean => !!q && normalizeForQuote(q).length >= 3 && hay.includes(normalizeForQuote(q));
  let dropped = 0;
  const reqs = ev.requirements.map((r) => {
    const jdOk = found(jdN, r.jdQuote);
    const cvOk = r.status !== 'gap' && found(cvN, r.cvQuote);
    if (r.jdQuote && !jdOk) dropped++;
    if (r.cvQuote && r.status !== 'gap' && !cvOk) dropped++;
    const status = r.status === 'met' && !cvOk ? ('partial' as const) : r.status;
    return { ...r, jdQuote: jdOk ? r.jdQuote : '', cvQuote: cvOk ? r.cvQuote : null, status };
  });
  const cov = coverageScore(reqs);
  const verified = reqs.filter((r) => r.cvQuote).slice(0, 4).map((r) => ({ source: 'cv' as const, quote: r.cvQuote! }));
  const posted = verifyPostedSalary(ev.postedSalary, job);
  const comp = compensationScore(job, salaryFloor, posted);
  const model = (d: keyof TriageEvaluation['scores']): DimensionScore => ({ score: ev.scores[d], rationale: MODEL_RATIONALE, evidence: [] });
  const dims: Record<(typeof SCORE_DIMENSIONS)[number], DimensionScore> = {
    cv_match: {
      score: cov.score,
      rationale: cov.percent === null ? 'No requirements extracted from the posting.' : `${cov.percent}% weighted requirement coverage, checked against the CV by code.`,
      evidence: verified,
    },
    north_star: model('north_star'),
    seniority_fit: model('seniority_fit'),
    compensation: { score: comp.score, rationale: comp.rationale, evidence: [] },
    growth: model('growth'),
    company: model('company'),
    role_quality: model('role_quality'),
    red_flags: model('red_flags'),
  };
  const proposal: EvaluationProposal = {
    archetype: ev.archetype || 'Unclassified',
    dimensions: dims,
    blockA: { domain: ev.domain, function: ev.function, seniority: job.seniority ?? 'unknown', remote: job.remotePolicy ?? 'unknown', teamSize: null, tldr: ev.tldr },
    blockB: {
      requirements: reqs.map((r) => ({
        requirement: r.requirement,
        jdQuote: r.jdQuote,
        cvQuote: r.cvQuote,
        status: r.status,
        mitigation: r.status === 'met' ? null : `${r.importance === 'must' ? 'Must-have' : 'Nice-to-have'}${r.skill ? ` (${r.skill})` : ''}`,
      })),
    },
    blockC: { levelStrategy: '', ifDownleveled: '' },
    blockD: { postedSalary: posted, marketNotes: '', sources: [] },
    blockE: { cvChanges: [], linkedinChanges: [] },
    blockF: { stories: [] },
    keywords: ev.keywords,
    redFlags: ev.redFlags,
    dealBreakersHit: ev.dealBreakersHit,
    injectionSuspected,
  };
  return { proposal, dropped, coverage: cov.percent };
}

const squash = (s: string): string => s.toLowerCase().replace(/[\s,]+/g, '');

/** Numeric tokens of a salary string in absolute units ("$150k" -> 150000, "120,000" -> 120000). */
function salaryNumbers(s: string): number[] {
  return [...s.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k|m)?\b/gi)].map((m) => {
    const n = Number(m[1]!.replace(/,/g, ''));
    const u = m[2]?.toLowerCase();
    return u === 'k' ? n * 1000 : u === 'm' ? n * 1_000_000 : n;
  });
}

/**
 * A posted salary is accepted only if it is a verbatim (whitespace/comma-normalised) substring of
 * the posting text, or every number in it equals the job's structured salaryMin/salaryMax.
 */
export function verifyPostedSalary(
  candidate: string | null,
  job: { descriptionText?: string | null; salaryMin?: number | null; salaryMax?: number | null },
): string | null {
  const c = candidate?.trim();
  if (!c) return null;
  if (squash(job.descriptionText ?? '').includes(squash(c))) return c;
  const known = [job.salaryMin, job.salaryMax].filter((n): n is number => typeof n === 'number');
  const nums = salaryNumbers(c);
  if (known.length > 0 && nums.length > 0 && nums.every((n) => known.some((k) => Math.abs(k - n) < 1))) return c;
  return null;
}

const FIGURE_REMOVED = '(figure removed: no verified source)';

/** Drop every sentence that carries a number or currency symbol: the no-web call cannot know pay. */
export function stripFigures(notes: string): string {
  return notes
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((s) => (/\d|[$€£¥]/.test(s) ? FIGURE_REMOVED : s))
    .filter((s, i, a) => s !== FIGURE_REMOVED || a[i - 1] !== FIGURE_REMOVED)
    .join(' ');
}

/**
 * Comp figures are never presented as verified:
 *  - postedSalary only if verbatim in the posting or equal to its structured salary fields;
 *  - the main (no-web) call's marketNotes lose every sentence containing a figure;
 *  - web-search figures are labelled model-reported (the CLI result does not expose the real
 *    search-result URLs), and only http(s) URLs the model listed are kept.
 */
export function mergeBlockD(
  p: EvaluationProposal['blockD'],
  comp: { data: { postedSalary: string | null; marketRange: string | null; notes: string; sources: string[] } } | null,
  job: { descriptionText?: string | null; salaryMin?: number | null; salaryMax?: number | null } = {},
): EvaluationProposal['blockD'] {
  const sources = (comp?.data.sources ?? []).filter((s) => /^https?:\/\//i.test(s.trim())).map((s) => s.trim());
  const sourced = sources.length > 0;
  const parts = [stripFigures(p.marketNotes)];
  if (comp) {
    if (sourced) {
      const web = [comp.data.marketRange ? `market range ${comp.data.marketRange}.` : '', comp.data.notes.trim()].filter(Boolean).join(' ');
      parts.push(`**Model-reported via web search, sources not independently verified:** ${web}`);
    } else {
      parts.push('No sourced market compensation data found.');
    }
  }
  return {
    postedSalary: verifyPostedSalary(p.postedSalary, job) ?? verifyPostedSalary(comp?.data.postedSalary ?? null, job),
    marketNotes: parts.filter(Boolean).join(' '),
    // The main call has no web access: any sources it listed are not grounded, drop them.
    sources,
  };
}

// ── Story bank ─────────────────────────────────────────────────────────────────

export function appendStories(rootDir: string, evaluationId: string, num: number, job: Job, p: EvaluationProposal): boolean {
  if (p.blockF.stories.length === 0) return false;
  const file = join(rootDir, 'interview-prep', 'story-bank.md');
  const marker = `<!-- eval:${evaluationId} -->`;
  const existing = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  if (existing.includes(marker)) return false;
  const nl = existing.includes('\r\n') ? '\r\n' : '\n';
  const body = [
    '',
    marker,
    `## ${job.company} — ${job.title} (Report #${reportNumStr(num)})`,
    '',
    ...p.blockF.stories.flatMap((s) => [
      `### [${p.archetype}] ${s.requirement}`,
      `**Source:** Report #${reportNumStr(num)} — ${job.company} — ${job.title}`,
      `**S (Situation):** ${s.situation}`,
      `**T (Task):** ${s.task}`,
      `**A (Action):** ${s.action}`,
      `**R (Result):** ${s.result}`,
      `**Reflection:** ${s.reflection}`,
      `**Grounded in CV:** "${s.cvQuote}"`,
      '',
    ]),
  ].join(nl);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${existing && !/\n$/.test(existing) ? nl : ''}${body}`, 'utf-8');
  return true;
}

// ── Stage ──────────────────────────────────────────────────────────────────────

async function process(job: Job, ctx: StageContext): Promise<void> {
  const base = { jobId: job.id, actor: ACTOR, runId: ctx.runId, from: 'TRIAGED' as const };
  const callIds: string[] = [];

  // ── 1. the compact evaluation from triage; one fast fallback call only for jobs triaged without it ──
  // apply-to-all: nothing is scored by a model; every job that passed the rules is shortlisted below.
  const applyAll = ctx.settings.jobSelection === 'all';
  let triage = applyAll ? { out: UNSCORED, callId: '' } : await storedTriage(ctx, job.id);
  if (triage) {
    if (triage.callId) callIds.push(triage.callId);
  } else {
    if ((await fallbackCallsToday(ctx)) >= ctx.settings.budget.backfillMaxEvaluations) {
      throw new DeferError(`evaluation backfill cap reached (${ctx.settings.budget.backfillMaxEvaluations}/day)`, HOUR_MS);
    }
    await reserveForApplications(ctx);
    // evalFrom 0: the model always fills the evaluation.
    const res = await ctx.llm.structured({
      role: 'fast',
      reasoning: 'minimal',
      prompt: { ...buildTriagePrompt(ctx.rootDir, 0), id: EVALUATE_LITE_ID },
      user: buildTriageUser(job),
      schema: TriageOutput,
      maxTokens: 2500,
      context: { jobId: job.id, runId: ctx.runId ?? undefined },
    });
    if (!res.ok) {
      if (res.error.kind === 'budget_exceeded') throw llmBudgetDeferral(res.error);
      throw new Error(`evaluate LLM call failed: ${JSON.stringify(res.error)}`);
    }
    if (!res.value.evaluation) throw new Error('evaluate: the model returned no evaluation');
    triage = { out: res.value, callId: res.callId };
    callIds.push(res.callId);
  }

  // ── 2. code builds the proposal, verifies quotes, scores ──
  const cand = loadCandidateContext(ctx.rootDir);
  const { proposal: finalProposal, dropped } = proposalFromTriage(
    triage.out.evaluation!,
    triage.out.injection_suspected,
    job,
    { cv: cand.cv, jd: buildJobBody(job) },
    salaryFloorFor(job, salaryFloorFromProfile(ctx.rootDir)),
  );
  const global = computeGlobalScore(finalProposal, ctx.settings.weights);
  const priority: Priority = applyAll ? 'apply' : priorityFor(global, ctx.settings.thresholds);
  // A posting that tried to instruct the model is never auto-shortlisted.
  const injected = finalProposal.injectionSuspected === true;

  // ── 5. persist atomically ──
  const num = await reserveReportNum(ctx.db, ctx.rootDir);
  const date = today();
  const reportPath = reportRelPath(num, job.company, date);
  const notes = [
    applyAll
      ? 'Apply-to-all mode: passed the rules and was shortlisted without AI scoring (only posted pay is scored, by code).'
      : 'Scored by code from the fast triage answer (requirement coverage, posted pay, model sub-scores); no separate evaluation call.',
    ...(dropped > 0 ? [`${dropped} quote${dropped === 1 ? '' : 's'} not found verbatim in the CV / posting ${dropped === 1 ? 'was' : 'were'} removed (a "met" without proof counts as partial).`] : []),
  ];

  const evaluationId = await ctx.db.transaction(async (tx) => {
    const [ev] = await tx
      .insert(schema.evaluations)
      .values({
        jobId: job.id,
        profileVersionId: null,
        subScores: finalProposal.dimensions,
        globalScore: global,
        weightsUsed: { ...ctx.settings.weights },
        archetype: finalProposal.archetype,
        blocks: {
          A: finalProposal.blockA,
          B: finalProposal.blockB,
          C: finalProposal.blockC,
          D: finalProposal.blockD,
          E: finalProposal.blockE,
          F: finalProposal.blockF,
          redFlags: finalProposal.redFlags,
          dealBreakersHit: finalProposal.dealBreakersHit,
          injectionSuspected: finalProposal.injectionSuspected,
          reasked: false,
          source: 'triage',
        },
        keywords: finalProposal.keywords,
        llmCallIds: callIds,
        reportNum: num,
        reportPath,
      })
      .returning({ id: schema.evaluations.id });
    const id = ev!.id;
    const evidence = { evaluationId: id, globalScore: global, priority, reportNum: num, llmCallIds: callIds, ...(finalProposal.injectionSuspected ? { injectionSuspected: true } : {}) };

    await transitionJob(tx, {
      ...base,
      to: 'EVALUATED',
      patch: { evaluationScore: global, priority },
      action: 'JOB_EVALUATED',
      result: 'ok',
      summary: `Evaluated ${global.toFixed(1)}/5 — ${finalProposal.archetype}`,
      evidence,
    });
    if (injected) {
      await transitionJob(tx, {
        jobId: job.id,
        actor: ACTOR,
        runId: ctx.runId,
        from: 'EVALUATED',
        to: 'ARCHIVED',
        reasonCode: 'OPTIONAL_BAND' satisfies ReasonCode, // the contract has no better code; reasonDetail says why
        reasonDetail: INJECTION_DETAIL,
        action: 'JOB_ARCHIVED',
        result: 'ok',
        summary: `Archived pending human review (injection suspected) ${global.toFixed(1)}/5 — ${finalProposal.archetype}`,
        evidence,
      });
    } else if (priority === 'high' || priority === 'apply') {
      await transitionJob(tx, {
        jobId: job.id,
        actor: ACTOR,
        runId: ctx.runId,
        from: 'EVALUATED',
        to: 'SHORTLISTED',
        action: 'JOB_SHORTLISTED',
        result: 'ok',
        summary: `Shortlisted (${priority}) ${global.toFixed(1)}/5 — ${finalProposal.archetype}`,
        evidence,
      });
    } else {
      const reasonCode: ReasonCode = priority === 'optional' ? 'OPTIONAL_BAND' : 'LOW_SCORE';
      await transitionJob(tx, {
        jobId: job.id,
        actor: ACTOR,
        runId: ctx.runId,
        from: 'EVALUATED',
        to: 'ARCHIVED',
        reasonCode,
        reasonDetail: `score ${global.toFixed(1)} below ${priority === 'optional' ? 'shortlist' : 'optional'} threshold`,
        action: 'JOB_ARCHIVED',
        result: 'ok',
        summary: `Archived (${reasonCode}) ${global.toFixed(1)}/5 — ${finalProposal.archetype}`,
        evidence,
      });
    }
    return id;
  });

  // ── 6. side effects AFTER commit (each idempotent; failures never undo the evaluation) ──
  const warn = (what: string, err: unknown) => {
    ctx.log(`evaluate: ${what} failed (evaluation already committed)`, { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
  };
  try {
    const markdown = renderReport({ job: { company: job.company, title: job.title, url: job.url }, num, date, proposal: finalProposal, global, priority, weights: ctx.settings.weights, notes });
    const abs = join(ctx.rootDir, reportPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, markdown, 'utf-8'); // same number → same path → overwrite
    await emitEvent(ctx.db, {
      runId: ctx.runId,
      jobId: job.id,
      actor: ACTOR,
      action: 'REPORT_CREATED',
      result: 'ok',
      summary: `Report #${reportNumStr(num)} written: ${reportPath}`,
      evidence: { evaluationId, reportPath, reportNum: num },
      idempotencyKey: `report:${evaluationId}`,
    });
  } catch (err) {
    warn('report write', err);
  }
  try {
    appendStories(ctx.rootDir, evaluationId, num, job, finalProposal);
  } catch (err) {
    warn('story bank append', err);
  }
  if (injected) {
    try {
      await createHumanTask(ctx.db, {
        type: 'REVIEW_JOB',
        title: `Review: ${job.company} — ${job.title} (posting contains instructions aimed at the AI)`,
        reason: `The posting appeared to contain instructions aimed at an AI model (prompt-injection suspected), so it was NOT shortlisted automatically. It scored ${global.toFixed(1)}/5 from evidence only. Read the posting; if it is genuine you can "prepare anyway" (ARCHIVED → SHORTLISTED).`,
        links: [
          { label: 'Job posting', href: job.url },
          { label: 'Job in dashboard', href: `/jobs/${job.id}` },
          { label: 'Evaluation report', href: reportPath },
        ],
        jobId: job.id,
        dedupeKey: `injection:${job.id}`,
      });
    } catch (err) {
      warn('injection review task', err);
    }
  }
  if (priority === 'high' && !injected) {
    try {
      await createHumanTask(ctx.db, {
        type: 'HIGH_VALUE_JOB',
        title: `High-value match: ${job.company} — ${job.title} (${global.toFixed(1)}/5)`,
        reason: `Scored ${global.toFixed(1)}/5 (${finalProposal.archetype}). Review the report and decide whether to apply.`,
        links: [
          { label: 'Job posting', href: job.url },
          { label: 'Job in dashboard', href: `/jobs/${job.id}` },
          { label: 'Evaluation report', href: reportPath },
        ],
        jobId: job.id,
        dedupeKey: `high-value:${job.id}`,
      });
    } catch (err) {
      warn('human task', err);
    }
  }
}

export const evaluateStage: RowStage<'jobs'> = {
  name: 'evaluate',
  table: 'jobs',
  input: 'TRIAGED',
  batchSize: 2,
  concurrency: 2,
  leaseMs: 10 * 60_000,
  maxAttempts: 3,
  enabled: (s) => s.stages.evaluation && !s.paused,
  process,
};
