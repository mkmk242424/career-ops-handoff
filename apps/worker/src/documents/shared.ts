// Shared helpers for document generation: candidate sources, fact corpus, evaluation lookup, LLM call wrapper.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { buildFactCorpus, loadProfile, type FactCorpus, type FactGuardFinding } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import type { PromptSpec } from '@career-ops/llm';
import { DeferError, LlmCallError, llmBudgetDeferral, type StageContext } from '../stage.ts';
import { factsText, loadFacts, type Fact } from '@career-ops/core';

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export const HOUR_MS = 3_600_000;

/** How long a row waits after a transient provider failure (local model crash, 5xx, connection reset). */
export const PROVIDER_RETRY_MS = 5 * 60_000;

export interface CandidateSources {
  cv: string; // cv.md, LF-normalised
  profileYaml: string; // config/profile.yml raw (compensation is stripped by the corpus builder)
  digest: string; // article-digest.md or ''
  /** Experience confirmed in gap interviews (data/facts.yml); confirmed ones are part of the corpus. */
  facts: Fact[];
  /** Hash of cv.md + confirmed facts: document caches are invalidated when either changes. */
  cvSha: string;
  corpus: FactCorpus;
  candidateName: string;
}

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf-8').replace(/\r\n/g, '\n') : '');

export function loadSources(rootDir: string): CandidateSources {
  const cv = readText(join(rootDir, 'cv.md'));
  if (!cv.trim()) throw new Error(`cv.md not found or empty under ${rootDir}; cannot generate documents`);
  const profileYaml = readText(join(rootDir, 'config', 'profile.yml'));
  const digest = readText(join(rootDir, 'article-digest.md'));
  let candidateName = '';
  try {
    candidateName = String((loadProfile(rootDir) as Record<string, any>).candidate?.full_name ?? '');
  } catch {
    /* profile optional for the guard */
  }
  if (!candidateName) candidateName = /^#\s*(?:CV\s*(?:--|-|–|—)\s*)?(.+)$/m.exec(cv)?.[1]?.trim() ?? 'Candidate';
  const facts = loadFacts(rootDir);
  const confirmed = factsText(facts);
  const digestWithFacts = confirmed ? [digest, 'Confirmed experience:', confirmed].join('\n\n') : digest;
  const cvSha = confirmed ? sha256([cv, confirmed].join('\n')) : sha256(cv);
  return { cv, profileYaml, digest, facts, cvSha, corpus: buildFactCorpus({ cv, profileYaml, digest: digestWithFacts, facts }), candidateName };
}

export const slug = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'x';

export const today = (): string => new Date().toISOString().slice(0, 10);

/** Drop null/undefined/empty values recursively (for prompt-bound YAML). */
export function stripEmpty(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripEmpty).filter((x) => x !== undefined);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      const s = stripEmpty(val);
      if (s === undefined || s === null || s === '' || (Array.isArray(s) && s.length === 0)) continue;
      out[k] = s;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return v;
}

export const wordCount = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

export function formatFindings(findings: FactGuardFinding[], limit = 12): string {
  return findings
    .slice(0, limit)
    .map((f) => `- [${f.kind}] "${f.token}" in: "${f.context}"`)
    .join('\n');
}

export type EvaluationRow = typeof schema.evaluations.$inferSelect;

export async function latestEvaluation(db: Db, jobId: string): Promise<EvaluationRow | null> {
  const rows = await db.select().from(schema.evaluations).where(eq(schema.evaluations.jobId, jobId)).orderBy(desc(schema.evaluations.createdAt)).limit(1);
  return rows[0] ?? null;
}

/** The slice of an evaluation that document prompts use. All fields tolerate older/partial rows. */
export interface EvalDigest {
  keywords: string[];
  cvChanges: string[];
  tldr: string;
  matches: Array<{ requirement: string; status: string; cvQuote: string | null }>;
  stories: Array<{ requirement: string; situation: string; task: string; action: string; result: string; cvQuote: string }>;
}

export function digestEvaluation(ev: EvaluationRow | null): EvalDigest {
  const blocks = (ev?.blocks ?? {}) as Record<string, any>;
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    keywords: strs(ev?.keywords),
    cvChanges: strs(blocks.E?.cvChanges),
    tldr: typeof blocks.A?.tldr === 'string' ? blocks.A.tldr : '',
    matches: Array.isArray(blocks.B?.requirements)
      ? blocks.B.requirements.map((r: any) => ({ requirement: String(r.requirement ?? ''), status: String(r.status ?? ''), cvQuote: typeof r.cvQuote === 'string' ? r.cvQuote : null }))
      : [],
    stories: Array.isArray(blocks.F?.stories)
      ? blocks.F.stories.map((s: any) => ({
          requirement: String(s.requirement ?? ''),
          situation: String(s.situation ?? ''),
          task: String(s.task ?? ''),
          action: String(s.action ?? ''),
          result: String(s.result ?? ''),
          cvQuote: String(s.cvQuote ?? ''),
        }))
      : [],
  };
}

/** Structured LLM call that maps failures onto the stage runner's conventions. */
export async function callLlm<S extends z.ZodType>(
  ctx: StageContext,
  job: Job,
  applicationId: string | undefined,
  req: { prompt: PromptSpec; user: string; schema: S; maxTokens?: number },
): Promise<{ value: z.infer<S>; callId: string }> {
  const res = await ctx.llm.structured({
    role: 'reasoning',
    reasoning: 'default',
    prompt: req.prompt,
    user: req.user,
    schema: req.schema,
    maxTokens: req.maxTokens ?? 8000,
    context: { jobId: job.id, applicationId, runId: ctx.runId ?? undefined },
  });
  if (!res.ok) {
    if (res.error.kind === 'budget_exceeded') throw llmBudgetDeferral(res.error);
    // A provider/model outage is infrastructure, never evidence that the candidate has no honest answer.
    // Defer the row so the runner retries it later instead of cancelling the application.
    if (res.error.kind === 'provider_error' && res.error.retryable) {
      throw new DeferError(`LLM provider error (retryable): ${res.error.message}`, PROVIDER_RETRY_MS);
    }
    throw new LlmCallError(`${req.prompt.id} LLM call failed: ${JSON.stringify(res.error)}`, res.error);
  }
  return { value: res.value, callId: res.callId };
}
