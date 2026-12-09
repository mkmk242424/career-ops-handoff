// Worker stage contract. Each pipeline stage is a module exporting a `Stage`.
// The runner (main.ts) claims leased rows for the stage's input status, calls `process`
// per row, and handles retries via failAttempt. Stages never claim rows themselves and
// never call LLM vendors directly (use @career-ops/llm).
import { and, gte, like, sql } from 'drizzle-orm';
import { schema, type Db, type Job, type Application } from '@career-ops/db';
import type { AgentSettings } from '@career-ops/core';
import type { LlmClient, LlmFailure } from '@career-ops/llm';

export interface StageContext {
  db: Db;
  settings: AgentSettings;
  /** Lease owner id for this worker process, e.g. 'worker-1:triage'. */
  owner: string;
  runId: string | null;
  rootDir: string; // repo root (cv.md, config/, portals.yml, reports/)
  llm: LlmClient;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  signal: AbortSignal;
}

/**
 * Row stage: claims rows in `input` status. `process` MUST end with exactly one of:
 *   - a transitionJob/transitionApplication out of `input` (lease is cleared by the transition), or
 *   - throwing → the runner calls failAttempt (retry with backoff, FAILED at max attempts), or
 *   - throwing `DeferError` → runner releases the lease and sets next_attempt_at (e.g. budget exhausted).
 */
export interface RowStage<T extends 'jobs' | 'applications'> {
  name: string;
  table: T;
  input: T extends 'jobs' ? import('@career-ops/core').JobStatus : import('@career-ops/core').ApplicationStatus;
  batchSize: number;
  /** Rows of one batch processed at the same time (default 1). Only for stages that never drive a browser. */
  concurrency?: number;
  leaseMs: number;
  maxAttempts?: number;
  /** Jobs only: claim rows from one source (`only`) or from every other source (`except`). Pasted links and found jobs
   *  both start in DISCOVERED; this keeps link-open and normalize off each other's rows. */
  source?: import('@career-ops/db').SourceFilter;
  /** Return false to skip this stage this tick (e.g. stage disabled in settings, paused). */
  enabled(settings: AgentSettings): boolean;
  process(row: T extends 'jobs' ? Job : Application, ctx: StageContext): Promise<void>;
}

/** Tick stage: not row-driven (e.g. discovery scans sources, export writes applications.md). */
export interface TickStage {
  name: string;
  enabled(settings: AgentSettings): boolean;
  tick(ctx: StageContext): Promise<{ counters?: Record<string, number> }>;
}

export class DeferError extends Error {
  readonly delayMs: number;
  constructor(message: string, delayMs: number) {
    super(message);
    this.name = 'DeferError';
    this.delayMs = delayMs;
  }
}

/**
 * An LLM call failed for an infrastructure or output-quality reason (provider outage, refusal, invalid or truncated
 * output). This is NOT evidence that a form field has no honest answer: stages must never cancel an application
 * because of it. Retryable provider failures are a DeferError instead; this is the fatal-or-bad-output case.
 */
export class LlmCallError extends Error {
  readonly failure: LlmFailure;
  constructor(message: string, failure: LlmFailure) {
    super(message);
    this.name = 'LlmCallError';
    this.failure = failure;
  }
}

/** Deferral for an LLM budget/usage-limit refusal: until the provider's reset time when known, else an hour. */
export function llmBudgetDeferral(error: { unit?: string; retryAt?: string }, now: Date = new Date()): DeferError {
  const until = error.retryAt ? Date.parse(error.retryAt) - now.getTime() : NaN;
  const delay = Number.isFinite(until) && until > 0 ? until : 3_600_000;
  const what = error.unit === 'rate_limit' ? 'LLM usage limit reached' : 'daily LLM budget exhausted';
  return new DeferError(what, delay);
}

/** Share of the daily subscription-call cap that triage / evaluation may use; the rest is kept for applications. */
export const DISCOVERY_SHARE = 0.6;

/**
 * Defer triage / evaluation once they have used their share of today's subscription calls, so tailoring documents and
 * answering form questions for applications already in flight never starve behind new jobs.
 */
export async function reserveForApplications(ctx: StageContext): Promise<void> {
  const cap = ctx.settings.budget.dailySubscriptionCalls;
  if (!cap) return;
  const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.llmCalls)
    .where(
      and(
        gte(schema.llmCalls.createdAt, midnight),
        like(schema.llmCalls.model, 'claude-cli:%'),
        sql`(${schema.llmCalls.validation}->>'ok' = 'true' or coalesce(${schema.llmCalls.outputTokens}, 0) > 0)`,
      ),
    );
  const used = Number(row?.n ?? 0);
  const share = Math.floor(cap * DISCOVERY_SHARE);
  const hardReserve = Math.min(cap - share, HARD_RESERVE_CALLS);
  if (used >= cap - hardReserve) throw new DeferError(`LLM calls ${used}/${cap} today: the last ${hardReserve} are kept for applications`, 60 * 60_000);
  // Applications first: the plan's rolling usage limit can run out long before the daily cap. While an application
  // is waiting for AI work (documents, form answers), sorting new jobs waits so the ready ones get sent.
  const [waiting] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.applications)
    .where(sql`${schema.applications.status} in ('PREPARING', 'DOCS_READY')`);
  if (Number(waiting?.n ?? 0) > 0) throw new DeferError(`${waiting!.n} application(s) need AI work first`, 10 * 60_000);
  // Past its share, sorting new jobs keeps going only while no application could use the calls: an idle reserve
  // sends nothing, and the next application can only come from a job that has been evaluated.
  if (used >= share) {
    const [inFlight] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.applications)
      .where(sql`${schema.applications.status} in ('FORM_INSPECTED', 'FORM_FILLED', 'NEEDS_INPUT', 'READY_FOR_REVIEW', 'APPROVED', 'SUBMITTING')`);
    if (Number(inFlight?.n ?? 0) > 0) throw new DeferError(`LLM calls ${used}/${cap} today: the last ${cap - share} are kept for applications in progress`, 60 * 60_000);
  }
}

/** Calls always kept for applications, even when none is in progress yet. */
export const HARD_RESERVE_CALLS = 40;
