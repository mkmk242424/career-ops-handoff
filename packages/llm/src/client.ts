import { createHash } from 'node:crypto';
import { and, desc, eq, gte, like, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { AgentSettings } from '@career-ops/core';
import { emitEvent, schema, type Db } from '@career-ops/db';

const schema_ = schema;
const ZERO_USAGE: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
import type { LLMProvider, LlmClient, LlmFailure, LlmUsage, StructuredRequest, StructuredResult } from './types.ts';

export interface LlmClientOptions {
  db: Db;
  provider: LLMProvider;
  getSettings: () => Promise<AgentSettings> | AgentSettings;
  /** Serve byte-identical requests from earlier successful llm_calls rows (settings.budget.cacheDays). The worker turns
   *  this on; off by default so tests and one-off tools see every call. */
  cache?: boolean;
  /** Retries on retryable provider errors (default 2 → up to 3 attempts). */
  maxRetries?: number;
  /** Test hooks. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const MAX_INPUT_CHARS = 20_000;
const BASE_BACKOFF_MS = 500;

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
const utcMidnight = (d: Date): Date => new Date(`${utcDay(d)}T00:00:00.000Z`);

function describeFailure(f: LlmFailure): string[] {
  switch (f.kind) {
    case 'schema_invalid': return f.issues;
    case 'refusal': return [`refusal${f.category ? `:${f.category}` : ''}`];
    case 'truncated': return ['truncated (max_tokens)'];
    case 'provider_error': return [`provider_error(${f.retryable ? 'retryable' : 'fatal'}): ${f.message}`];
    case 'budget_exceeded': return ['budget_exceeded'];
  }
}

export function createLlmClient(opts: LlmClientOptions): LlmClient {
  const { db, provider } = opts;
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 2;

  async function spentTodayUsd(): Promise<number> {
    const [row] = await db
      .select({ total: sql<number>`coalesce(sum(${schema.llmCalls.costUsd}), 0)::float8` })
      .from(schema.llmCalls)
      .where(gte(schema.llmCalls.createdAt, utcMidnight(now())));
    return Number(row?.total ?? 0);
  }

  async function record(
    req: StructuredRequest<z.ZodType>,
    model: string,
    inputHash: string,
    latencyMs: number,
    res: Awaited<ReturnType<LLMProvider['structured']>>,
  ): Promise<string> {
    const errors = res.ok ? undefined : describeFailure(res.error);
    const [row] = await db
      .insert(schema.llmCalls)
      .values({
        role: req.role,
        model,
        promptId: req.prompt.id,
        promptVersion: req.prompt.version,
        inputHash,
        input: { user: req.user.slice(0, MAX_INPUT_CHARS), userChars: req.user.length, systemChars: req.prompt.system.length },
        output: (res.ok ? res.value : (res.raw ?? { error: res.error })) as never,
        validation: res.ok ? { ok: true } : { ok: false, errors },
        inputTokens: res.usage?.inputTokens ?? null,
        outputTokens: res.usage?.outputTokens ?? null,
        cacheReadTokens: res.usage?.cacheReadTokens ?? null,
        costUsd: res.usage?.costUsd ?? null,
        latencyMs,
        jobId: req.context?.jobId ?? null,
        applicationId: req.context?.applicationId ?? null,
        runId: req.context?.runId ?? null,
      })
      .returning({ id: schema.llmCalls.id });
    return row!.id;
  }

  const subscription = provider.billing === 'subscription';
  /** Subscription calls are recorded as 'claude-cli:<model>' so they can be capped by count. */
  const recordedModel = (model: string) => (subscription ? `claude-cli:${model}` : model);

  /** Calls that reached the model today. Calls refused by the provider (usage limit: 0 output tokens) don't count. */
  async function subscriptionCallsToday(): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.llmCalls)
      .where(
        and(
          gte(schema.llmCalls.createdAt, utcMidnight(now())),
          like(schema.llmCalls.model, 'claude-cli:%'),
          sql`(${schema.llmCalls.validation}->>'ok' = 'true' or coalesce(${schema.llmCalls.outputTokens}, 0) > 0)`,
        ),
      );
    return Number(row?.n ?? 0);
  }

  /** Newest successful output for this exact input within `days`, re-validated against today's schema; null on a miss. */
  async function cachedOutput(inputHash: string, model: string, days: number, schema: z.ZodType): Promise<{ id: string; value: unknown; model: string } | null> {
    const since = new Date(now().getTime() - days * 86_400_000);
    const rows = await db
      .select({ id: schema_.llmCalls.id, output: schema_.llmCalls.output, model: schema_.llmCalls.model })
      .from(schema_.llmCalls)
      .where(
        and(
          eq(schema_.llmCalls.inputHash, inputHash),
          eq(schema_.llmCalls.model, model),
          gte(schema_.llmCalls.createdAt, since),
          sql`${schema_.llmCalls.validation}->>'ok' = 'true'`,
        ),
      )
      .orderBy(desc(schema_.llmCalls.createdAt))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const parsed = schema.safeParse(row.output);
    return parsed.success ? { id: row.id, value: parsed.data, model: row.model } : null;
  }

  /** Circuit breaker: set when the provider reports a usage limit; no calls are made until it passes. */
  let pausedUntil: Date | null = null;

  async function pauseFailure(req: StructuredRequest<z.ZodType>, until: Date, callId: string | null, reason: string): Promise<StructuredResult<never>> {
    await emitEvent(db, {
      runId: req.context?.runId ?? null,
      jobId: req.context?.jobId ?? null,
      actor: 'stage:llm',
      action: 'BUDGET_EXCEEDED',
      result: 'blocked',
      summary: `LLM provider usage limit reached; all LLM work paused until ${until.toISOString()} (${reason})`,
      evidence: { unit: 'rate_limit', retryAt: until.toISOString(), reason: reason.slice(0, 300) },
      idempotencyKey: `llm-pause:${until.toISOString()}`,
    });
    return { ok: false, callId, error: { kind: 'budget_exceeded', spentTodayUsd: 0, capUsd: 0, unit: 'rate_limit', retryAt: until.toISOString() } };
  }

  return {
    spentTodayUsd,

    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResult<z.infer<S>>> {
      const settings = await opts.getSettings();
      const model = settings.models[req.role];
      const inputHash = createHash('sha256')
        .update([req.prompt.id, req.prompt.version, model, req.prompt.system, req.user].join('\u0000'))
        .digest('hex');

      // Response cache: a byte-identical request answered successfully before is served from llm_calls with no model
      // call (stage retries, re-runs, the same posting seen twice). Checked before the pause / budget gates: it costs nothing.
      const cacheDays = opts.cache ? (settings.budget.cacheDays ?? 0) : 0;
      if (cacheDays > 0 && !req.noCache && !req.webSearch) {
        const hit = await cachedOutput(inputHash, recordedModel(model), cacheDays, req.schema);
        if (hit) return { ok: true, value: hit.value as z.infer<S>, callId: hit.id, usage: ZERO_USAGE, model: hit.model, cached: true };
      }

      if (pausedUntil && now() < pausedUntil) return pauseFailure(req, pausedUntil, null, 'paused');

      // Budget gate: BEFORE calling; nothing is recorded in llm_calls for a blocked call.
      // API: dollars spent today. Subscription: number of claude -p calls today.
      const unit = subscription ? 'calls' : 'usd';
      const spent = subscription ? await subscriptionCallsToday() : await spentTodayUsd();
      const cap = subscription ? settings.budget.dailySubscriptionCalls : settings.budget.dailyUsd;
      // subscription: 0 = no daily call cap (the plan's own usage limit still pauses via pauseUntil)
      if (!(subscription && cap === 0) && spent >= cap) {
        await emitEvent(db, {
          runId: req.context?.runId ?? null,
          jobId: req.context?.jobId ?? null,
          actor: 'stage:llm',
          action: 'BUDGET_EXCEEDED',
          result: 'blocked',
          summary: subscription
            ? `Daily subscription call cap reached (${spent} of ${cap} claude -p calls); LLM work deferred`
            : `Daily LLM budget reached (${spent.toFixed(4)} of ${cap.toFixed(2)}); LLM work deferred`,
          evidence: { spent, cap, unit },
          idempotencyKey: `budget:${utcDay(now())}`,
        });
        return { ok: false, callId: null, error: { kind: 'budget_exceeded', spentTodayUsd: spent, capUsd: cap, unit } };
      }

      let attempt = 0;
      for (;;) {
        const started = Date.now();
        let res: Awaited<ReturnType<LLMProvider['structured']>>;
        try {
          res = await provider.structured({
            model,
            prompt: req.prompt,
            user: req.user,
            schema: req.schema,
            maxTokens: req.maxTokens,
            webSearch: req.webSearch,
            reasoning: req.reasoning,
          });
        } catch (err) {
          res = { ok: false, error: { kind: 'provider_error', retryable: false, message: err instanceof Error ? err.message : String(err) } };
        }
        const callId = await record(req, recordedModel(model), inputHash, Date.now() - started, res);

        if (res.ok) {
          return { ok: true, value: res.value as z.infer<S>, callId, usage: res.usage, model: res.model };
        }
        // Usage limit: stop calling until the reset, and report it as a deferral (not a job failure).
        if (res.error.kind === 'provider_error' && res.error.pauseUntil) {
          pausedUntil = new Date(res.error.pauseUntil);
          return pauseFailure(req, pausedUntil, callId, res.error.message);
        }
        if (res.error.kind === 'provider_error' && res.error.retryable && attempt < maxRetries) {
          await sleep(BASE_BACKOFF_MS * 2 ** attempt);
          attempt++;
          continue;
        }
        if (res.error.kind === 'schema_invalid' || res.error.kind === 'refusal') {
          await emitEvent(db, {
            runId: req.context?.runId ?? null,
            jobId: req.context?.jobId ?? null,
            applicationId: req.context?.applicationId ?? null,
            actor: 'stage:llm',
            action: 'LLM_OUTPUT_REJECTED',
            result: 'rejected',
            summary: `LLM output rejected (${req.prompt.id}@${req.prompt.version}): ${res.error.kind}`,
            evidence: { callId, promptId: req.prompt.id, promptVersion: req.prompt.version, model, failure: res.error },
          });
        }
        return { ok: false, error: res.error, callId, usage: res.usage as LlmUsage | undefined, model: res.model ?? model };
      }
    },
  };
}
