// DOCS_READY -> FORM_INSPECTED: read the form, decide every value from evidence, draft open questions
// (drafts are suggestions only: needsHuman stays true), and persist one application_fields row per field.
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { resolveFields } from '@career-ops/apply';
import { loadProfile, type FormField, type ResolvedField } from '@career-ops/core';
import { schema, transitionApplication, type Application } from '@career-ops/db';
import { DeferError, LlmCallError, type RowStage } from '../../stage.ts';
import {
  STAGE_NAMES,
  adapterFor,
  applyUrlOf,
  coerceValue,
  currentDocs,
  extractFormResolvingExternal,
  formWantsCoverLetter,
  loadJob,
  loadStandingAnswers,
  NEEDS_HUMAN_PREFIX,
  rawFinal,
  readIfExists,
  resolveDeps,
  type ApplicationDeps,
  type FieldRow,
} from './shared.ts';
import { classifyField } from '@career-ops/apply';
import { autoAnswerField, loadAutoEnv } from './auto.ts';

const { applicationFields } = schema;

export function createInspectStage(over: Partial<ApplicationDeps> = {}): RowStage<'applications'> {
  const deps = resolveDeps(over);
  return {
    name: STAGE_NAMES.inspect,
    table: 'applications',
    input: 'DOCS_READY',
    batchSize: 3,
    leaseMs: 15 * 60_000,
    enabled: (s) => s.stages.applications,
    async process(app: Application, ctx) {
      let job = await loadJob(ctx.db, app.jobId);
      const adapter = adapterFor(deps, job);
      if (!adapter) throw new Error(`no ATS adapter for ${applyUrlOf(job)}`);
      const docsService = await deps.documents();

      const extracted = await extractFormResolvingExternal(ctx, deps, job, adapter, app, 'DOCS_READY', `stage:${STAGE_NAMES.inspect}`);
      // No in-board apply and no supported ATS behind it: parked as APPLY_MANUALLY (terminal).
      if (!extracted) return;
      job = extracted.job;
      const form = extracted.form;
      let docs = await currentDocs(ctx, job, app);
      if (!docs.resumePath) {
        const p = await docsService.prepareDocuments(ctx, job, { needCoverLetter: formWantsCoverLetter(form, classifyField), applicationId: app.id });
        docs = { resumePath: p.resumePdfPath, resumeSha: p.resumeSha256, coverLetterPath: p.coverLetterPath, coverLetterSha: p.coverLetterSha256 };
      }

      const profile = loadProfile(ctx.rootDir) as Record<string, unknown>;
      const resolved = resolveFields(form, {
        profile,
        cvText: readIfExists(join(ctx.rootDir, 'cv.md')),
        digestText: readIfExists(join(ctx.rootDir, 'article-digest.md')),
        standingAnswers: await loadStandingAnswers(ctx.db),
        resumePath: docs.resumePath,
        coverLetterPath: docs.coverLetterPath,
      });

      const existing = new Map<string, FieldRow>(
        (await ctx.db.select().from(applicationFields).where(sql`${applicationFields.applicationId} = ${app.id}`)).map((r) => [r.atsFieldId, r]),
      );
      const byId = new Map<string, FormField>(form.fields.map((f) => [f.id, f]));

      // Drafts for open questions (never for a field a human already answered).
      let drafts = 0;
      let autoAnswered = 0;
      const autoOn = ctx.settings.autoAnswer.enabled;
      const autoEnv = autoOn ? loadAutoEnv(ctx.rootDir) : null;
      const finalResolved: ResolvedField[] = [];
      for (const rv of resolved) {
        const field = byId.get(rv.fieldId)!;
        const prior = existing.get(rv.fieldId);
        if (autoOn && autoEnv && rv.needsHuman && !prior?.humanValue && rv.fieldClass !== 'FILE_UPLOAD') {
          const a = await autoAnswerField(ctx, deps, job, app.id, field, classifyField(field), autoEnv);
          if (a) {
            autoAnswered++;
            finalResolved.push({ ...rv, value: a.value, valueSource: a.valueSource, citation: `${a.citation} | ${a.reason}`, confidence: a.confidence, needsHuman: false, suggestion: null, reason: `${rv.reason}; ${a.reason}` });
            continue;
          }
        }
        const isOpen = (rv.fieldClass === 'OPEN_QUESTION' || rv.fieldClass === 'CV_DERIVED') && rv.value === null;
        if (isOpen && !prior?.humanValue) {
          try {
            const d = await docsService.draftAnswer(ctx, job, field, { applicationId: app.id });
            if (d.answer) {
              drafts++;
              finalResolved.push({
                ...rv,
                value: d.answer,
                valueSource: 'llm_draft',
                citation: d.citations.join('; ') || null,
                confidence: 0.5,
                needsHuman: true, // drafts ALWAYS need human review
                suggestion: d.answer,
                reason: d.reason ? `${rv.reason}; ${d.reason}` : rv.reason,
              });
              continue;
            }
            finalResolved.push({ ...rv, needsHuman: true, reason: `${rv.reason}; no grounded draft (${d.reason})` });
            continue;
          } catch (err) {
            if (err instanceof DeferError || err instanceof LlmCallError) throw err;
            ctx.log('application inspect: draft failed', { field: rv.fieldId, error: err instanceof Error ? err.message : String(err) });
            finalResolved.push({ ...rv, needsHuman: true, reason: `${rv.reason}; drafting failed` });
            continue;
          }
        }
        finalResolved.push(rv);
      }

      let autoFilled = 0;
      let needsHuman = 0;
      for (const rv of finalResolved) {
        const field = byId.get(rv.fieldId)!;
        const prior = existing.get(rv.fieldId);
        const humanValue = prior?.humanValue ?? null;
        const row = {
          options: field.options,
          type: field.type,
          humanValue,
          needsHuman: rv.needsHuman,
          proposedValue: rv.value,
        };
        const final = humanValue !== null ? coerceValue(row, humanValue) : rawFinal(row) === null ? null : coerceValue(row, rawFinal(row));
        if (final !== null && humanValue === null) autoFilled++;
        if (rv.needsHuman && humanValue === null) needsHuman++;
        const values = {
          applicationId: app.id,
          atsFieldId: rv.fieldId,
          label: field.label,
          type: field.type,
          required: field.required,
          options: field.options,
          fieldClass: rv.fieldClass,
          // For needs-human fields the proposal is only a suggestion (never auto-used, see rawFinal).
          proposedValue: rv.value ?? rv.suggestion,
          valueSource: humanValue !== null ? 'human' : rv.valueSource,
          citation: rv.needsHuman ? [rv.citation, `${NEEDS_HUMAN_PREFIX}${rv.reason}`].filter(Boolean).join(' | ') : rv.citation,
          confidence: rv.confidence,
          needsHuman: rv.needsHuman,
          humanValue,
          finalValue: final,
          filled: false,
          verified: false,
        };
        await ctx.db
          .insert(applicationFields)
          .values(values)
          .onConflictDoUpdate({
            target: [applicationFields.applicationId, applicationFields.atsFieldId],
            set: {
              label: values.label,
              type: values.type,
              required: values.required,
              options: values.options,
              fieldClass: values.fieldClass,
              proposedValue: values.proposedValue,
              valueSource: values.valueSource,
              citation: values.citation,
              confidence: values.confidence,
              needsHuman: values.needsHuman,
              finalValue: values.finalValue,
              filled: false,
              verified: false,
              updatedAt: sql`now()`,
            },
          });
      }

      await transitionApplication(ctx.db, {
        applicationId: app.id,
        from: 'DOCS_READY',
        to: 'FORM_INSPECTED',
        actor: `stage:${STAGE_NAMES.inspect}`,
        runId: ctx.runId,
        action: 'FORM_INSPECTED',
        summary: `Form inspected: ${finalResolved.length} fields, ${autoFilled} auto-resolved, ${needsHuman} need you, ${drafts} drafted, ${autoAnswered} answered by the agent`,
        evidence: { fields: finalResolved.length, autoResolved: autoFilled, needsHuman, drafts, autoAnswered, applyUrl: form.applyUrl, source: form.source },
      });
    },
  };
}
