// autoAnswer: the agent answers every form question itself, so the user never gets a FIELD_DECISION task.
// Order: (1) deterministic answers map (config/application-answers.yml + cv.md), (2) fact-guarded draft for
// open free-text questions, (3) the LLM "decide" prompt. Only a required value that none of these can
// honestly produce (e.g. a postal code nobody gave us) is "impossible"; the caller then cancels the
// application with a clear reason instead of asking. An LLM failure is NOT "impossible": a retryable provider
// error defers the row and a fatal/output error fails it, so an outage can never cancel an application.
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { answerFromFile, classifyField, loadAnswers, pickOption, type AnswersFile, type Classification, type JobContext } from '@career-ops/apply';
import { answerExperienceQuestion, loadFacts, type Fact, type FormField } from '@career-ops/core';
import { schema, type Job } from '@career-ops/db';
import { DeferError, LlmCallError } from '../../stage.ts';
import type { StageContext } from '../../stage.ts';
import { coerceValue, readIfExists, type ApplicationDeps, type FieldRow } from './shared.ts';

const { applicationFields } = schema;

export type AutoSource = 'answers_file' | 'cv' | 'policy_skip' | 'llm_auto';

export interface AutoResult {
  /** null with policy_skip = leave the field empty on purpose. */
  value: string | null;
  valueSource: AutoSource;
  citation: string;
  reason: string;
  confidence: number;
}

export interface AutoEnv {
  answers: AnswersFile | null;
  cvText: string;
  /** Confirmed gap-interview facts: they add their employer's months to a skill's experience. */
  facts: Fact[];
}

export function loadAutoEnv(rootDir: string): AutoEnv {
  let answers: AnswersFile | null = null;
  try {
    answers = loadAnswers(rootDir);
  } catch {
    answers = null; // an invalid file must not crash the worker; the LLM path still has the CV
  }
  return { answers, cvText: readIfExists(join(rootDir, 'cv.md')).replace(/\r\n/g, '\n'), facts: loadFacts(rootDir) };
}

export function jobContextOf(job: Job): JobContext {
  return {
    country: job.country,
    locations: job.locations ?? [],
    remotePolicy: job.remotePolicy,
    // a pasted link: the board it was pasted from (discoveryMethod 'link:linkedin'), a direct employer link counts as their site
    sourceKind: job.discoveryMethod?.startsWith('link:') ? job.discoveryMethod.slice(5) : (job.sourceId?.split(':')[0] ?? null),
    company: job.company,
    title: job.title,
  };
}

const textual = (f: FormField): boolean => f.type === 'text' || f.type === 'textarea' || f.type === 'email' || f.type === 'url' || f.type === 'tel';

/** Decide one field. null = truly impossible (nothing honest to put in a required field). */
export async function autoAnswerField(
  ctx: StageContext,
  deps: ApplicationDeps,
  job: Job,
  applicationId: string,
  field: FormField,
  cls: Classification,
  env: AutoEnv,
): Promise<AutoResult | null> {
  if (cls.fieldClass === 'FILE_UPLOAD' || field.type === 'file') return null;

  if (env.answers) {
    const d = answerFromFile(field, cls, { answers: env.answers, job: jobContextOf(job), cvText: env.cvText, facts: env.facts });
    if (d) return { value: d.value, valueSource: d.source, citation: d.citation, reason: d.reason, confidence: 1 };
  } else {
    // No answers file: the deterministic years rule still applies (it needs only cv.md + confirmed facts).
    const e = answerExperienceQuestion(field, env.cvText, env.facts);
    if (e) return { value: e.value, valueSource: 'cv', citation: e.citation, reason: e.reason, confidence: 1 };
  }

  // Identity / contact values come from profile.yml only; a model must never fill them.
  if (cls.fieldClass === 'SAFE_AUTOFILL') {
    return field.required ? null : { value: null, valueSource: 'policy_skip', citation: 'policy', reason: 'optional profile field with no value: left blank', confidence: 1 };
  }

  const docs = await deps.documents();

  // Open free-text: the evidence-grounded, fact-guarded draft first.
  if (cls.fieldClass === 'OPEN_QUESTION' && textual(field) && field.options.length === 0) {
    try {
      const d = await docs.draftAnswer(ctx, job, field, { applicationId });
      if (d.answer) {
        return { value: d.answer, valueSource: 'llm_auto', citation: `AI-written, fact-guarded${d.citations.length ? `; evidence: ${d.citations.join(', ')}` : ''}`, reason: d.reason, confidence: 0.6 };
      }
    } catch (err) {
      if (err instanceof DeferError || err instanceof LlmCallError) throw err;
      ctx.log('autoAnswer: draft failed, falling back to decide', { field: field.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (docs.decideAnswer) {
    try {
      const d = await docs.decideAnswer(ctx, job, field, { applicationId });
      if (d.answer !== null && d.answer.trim() !== '') {
        let value: string | null = d.answer.trim();
        if (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect') value = pickOption(value, field.options)?.value ?? null;
        else if (field.type === 'checkbox') value = /^(yes|true|checked|1|i agree)/i.test(value) ? 'true' : 'false';
        if (value !== null) {
          return { value, valueSource: 'llm_auto', citation: `AI-decided (basis: ${d.basis}, confidence ${d.confidence.toFixed(2)})`, reason: d.reason, confidence: d.confidence };
        }
      }
    } catch (err) {
      if (err instanceof DeferError || err instanceof LlmCallError) throw err;
      ctx.log('autoAnswer: decide failed', { field: field.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return field.required ? null : { value: null, valueSource: 'policy_skip', citation: 'policy', reason: 'optional question with no honest answer: left blank', confidence: 1 };
}

export const rowToField = (row: Pick<FieldRow, 'atsFieldId' | 'label' | 'type' | 'required' | 'options'>): FormField => ({
  id: row.atsFieldId,
  label: row.label,
  description: null,
  type: row.type as FormField['type'],
  required: row.required,
  options: row.options ?? [],
  group: null,
});

/**
 * Auto-resolve stored rows (fill stage safety net, and the resolver for tasks opened before autoAnswer was on).
 * Writes the answer back to application_fields. Returns the rows it could and could not answer.
 */
export async function autoResolveRows(
  ctx: StageContext,
  deps: ApplicationDeps,
  job: Job,
  applicationId: string,
  rows: FieldRow[],
  fieldOf: (row: FieldRow) => FormField = rowToField,
): Promise<{ resolved: Array<{ row: FieldRow; value: string | null; result: AutoResult }>; unresolved: FieldRow[] }> {
  const env = loadAutoEnv(ctx.rootDir);
  const resolved: Array<{ row: FieldRow; value: string | null; result: AutoResult }> = [];
  const unresolved: FieldRow[] = [];
  for (const row of rows) {
    const field = fieldOf(row);
    const r = await autoAnswerField(ctx, deps, job, applicationId, field, classifyField(field), env);
    if (!r) {
      unresolved.push(row);
      continue;
    }
    const value = r.value === null ? null : coerceValue(row, r.value);
    if (r.value !== null && value === null) {
      unresolved.push(row);
      continue;
    }
    await ctx.db
      .update(applicationFields)
      .set({ proposedValue: value, finalValue: value, valueSource: r.valueSource, citation: `${r.citation} | ${r.reason}`, confidence: r.confidence, needsHuman: false, humanValue: null, updatedAt: sql`now()` })
      .where(eq(applicationFields.id, row.id));
    resolved.push({ row, value, result: r });
  }
  return { resolved, unresolved };
}
