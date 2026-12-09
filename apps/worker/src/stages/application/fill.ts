// FORM_INSPECTED -> NEEDS_INPUT | FORM_FILLED -> READY_FOR_REVIEW (or a blocked/failure status).
// Rehearsal only: the form is filled in a real browser, every value is read back and compared, evidence is
// stored, the review package is hashed, and a human task asks for approval. The submit button is never touched
// and this stage never approves anything.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { classifyField } from '@career-ops/apply';
import type { ApplicationStatus, FormSchema, ResolvedField } from '@career-ops/core';
import { createHumanTask, emitEvent, schema, transitionApplication, type Application, type Job } from '@career-ops/db';
import type { RowStage, StageContext } from '../../stage.ts';
import {
  STAGE_NAMES,
  adapterFor,
  applyUrlOf,
  artifactHref,
  buildReviewPackage,
  coerceValue,
  currentDocs,
  extractFormResolvingExternal,
  formWantsCoverLetter,
  isFileRow,
  latestEvaluation,
  loadJob,
  needsHumanReason,
  rawFinal,
  readBackMatches,
  resolveDeps,
  storeArtifact,
  type ApplicationDeps,
  type DocPaths,
  type FieldRow,
} from './shared.ts';
import { autoResolveRows, rowToField } from './auto.ts';

const { applicationFields } = schema;

const actor = `stage:${STAGE_NAMES.fill}` as const;

type Link = { label: string; href: string };

async function taskLinks(ctx: StageContext, app: Application, job: Job, extra: Link[] = []): Promise<Link[]> {
  const evaln = await latestEvaluation(ctx.db, job.id);
  const links: Link[] = [{ label: 'Job posting', href: job.url }];
  const applyUrl = applyUrlOf(job);
  if (applyUrl !== job.url) links.push({ label: 'Application form', href: applyUrl });
  links.push({ label: 'Application', href: `/applications/${app.id}` });
  if (evaln?.reportPath) links.push({ label: 'Evaluation report', href: evaln.reportPath });
  return [...links, ...extra];
}

function shaOfFile(path: string | null): string | null {
  if (!path) return null;
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

interface Computed {
  row: FieldRow;
  final: string | null;
  /** Human answer that no longer fits the form (e.g. matches none of a select's options). */
  invalidHuman: boolean;
}

export function createFillStage(over: Partial<ApplicationDeps> = {}): RowStage<'applications'> {
  const deps = resolveDeps(over);
  return {
    name: STAGE_NAMES.fill,
    table: 'applications',
    input: 'FORM_INSPECTED',
    batchSize: 1,
    leaseMs: 15 * 60_000,
    maxAttempts: 2, // one retry on a read-back mismatch / transient browser error, then FAILED + task
    enabled: (s) => s.stages.applications,
    async process(app: Application, ctx) {
      let job = await loadJob(ctx.db, app.jobId);
      let adapter = adapterFor(deps, job);
      if (!adapter) throw new Error(`no ATS adapter for ${applyUrlOf(job)}`);
      const extracted = await extractFormResolvingExternal(ctx, deps, job, adapter, app, 'FORM_INSPECTED', actor);
      // No in-board apply and no supported ATS behind it: parked as APPLY_MANUALLY (terminal).
      if (!extracted) return;
      job = extracted.job;
      adapter = extracted.adapter;
      const form: FormSchema = extracted.form;
      const formField = new Map(form.fields.map((f) => [f.id, f]));
      const rows = await ctx.db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
      const rowById = new Map(rows.map((r) => [r.atsFieldId, r]));

      for (const f of form.fields) {
        if (!classifyField(f).skip && !rowById.has(f.id)) throw new Error(`form changed since inspection: new field "${f.label}" (${f.id}); re-inspect needed`);
      }

      let docs: DocPaths = await currentDocs(ctx, job, app);
      if (!docs.resumePath) {
        const p = await (await deps.documents()).prepareDocuments(ctx, job, { needCoverLetter: formWantsCoverLetter(form, classifyField), applicationId: app.id });
        docs = { resumePath: p.resumePdfPath, resumeSha: p.resumeSha256, coverLetterPath: p.coverLetterPath, coverLetterSha: p.coverLetterSha256 };
      }

      // ── final values ──────────────────────────────────────────────────────
      const computed: Computed[] = rows.map((row) => {
        const field = formField.get(row.atsFieldId);
        if (isFileRow(row)) {
          const key = field ? classifyField(field).key : null;
          const path = key === 'resume' ? docs.resumePath : key === 'cover_letter' ? docs.coverLetterPath : null;
          return { row, final: path, invalidHuman: false };
        }
        const raw = rawFinal(row);
        const final = coerceValue(row, raw);
        return { row, final, invalidHuman: raw !== null && final === null && row.humanValue !== null };
      });
      // Text alternates of a file upload (resume_text next to resume) are never needed on their own.
      const isAlt = (c: Computed): boolean => {
        const f = formField.get(c.row.atsFieldId);
        return f ? (classifyField(f).key ?? '').endsWith('_alt') : false;
      };
      let missing = computed.filter((c) => c.row.required && c.final === null && !isAlt(c));

      // Persist final values (also the audit trail of what will be filled).
      for (const c of computed) {
        if ((c.row.finalValue ?? null) !== c.final) {
          await ctx.db.update(applicationFields).set({ finalValue: c.final, updatedAt: sql`now()` }).where(eq(applicationFields.id, c.row.id));
        }
      }

      // ── autoAnswer: the agent answers what is missing; only the truly impossible cancels ─────
      if (missing.length > 0 && ctx.settings.autoAnswer.enabled) {
        const auto = await autoResolveRows(ctx, deps, job, app.id, missing.map((c) => c.row), (row) => formField.get(row.atsFieldId) ?? rowToField(row));
        for (const x of auto.resolved) {
          const c = computed.find((k) => k.row.id === x.row.id)!;
          c.final = x.value;
          c.invalidHuman = false;
          Object.assign(c.row, { humanValue: null, proposedValue: x.value, finalValue: x.value, needsHuman: false, valueSource: x.result.valueSource });
        }
        missing = missing.filter((c) => c.final === null);
        if (missing.length > 0) {
          // Reaching this point means autoAnswer looked for an honest value and found none. A transient provider
          // failure arrives here as DeferError (see documents/shared.ts) and retries later: it must never cancel.
          const names = missing.map((c) => `"${c.row.label}" (${needsHumanReason(c.row.citation) ?? 'no honest answer available'})`).join('; ');
          await transitionApplication(ctx.db, {
            applicationId: app.id,
            from: 'FORM_INSPECTED',
            to: 'CANCELLED',
            actor,
            runId: ctx.runId,
            action: 'STATUS_CHANGED',
            result: 'skipped',
            reasonDetail: `cannot answer required field(s) without inventing facts: ${names}`.slice(0, 900),
            summary: `Cancelled ${job.company}: required field(s) cannot be answered honestly (${missing.map((c) => c.row.label).join(' | ').slice(0, 200)})`,
            evidence: { fields: missing.map((c) => c.row.atsFieldId), autoAnswered: auto.resolved.length },
          });
          return;
        }
      }

      // ── missing required values -> one human task per field ───────────────
      if (missing.length > 0) {
        const links = await taskLinks(ctx, app, job);
        await ctx.db.transaction(async (tx) => {
          for (const c of missing) {
            if (c.invalidHuman) await tx.update(applicationFields).set({ humanValue: null, updatedAt: sql`now()` }).where(eq(applicationFields.id, c.row.id));
            const why = c.invalidHuman
              ? `your previous answer "${c.row.humanValue}" matches none of the options [${(c.row.options ?? []).map((o) => o.label).join(' | ')}]`
              : (needsHumanReason(c.row.citation) ?? 'no value available from your profile, CV or saved answers');
            const f = formField.get(c.row.atsFieldId);
            await createHumanTask(tx, {
              type: 'FIELD_DECISION',
              title: `${job.company} — ${c.row.label}`,
              question: [c.row.label, f?.description].filter(Boolean).join('\n'),
              suggestion: c.row.proposedValue,
              reason: `${c.row.fieldClass}: ${why}${c.row.required ? ' (required)' : ''}`,
              links,
              jobId: job.id,
              applicationId: app.id,
              fieldId: c.row.id,
              dedupeKey: `field:${app.id}:${c.row.atsFieldId}`,
            });
          }
          await transitionApplication(tx, {
            applicationId: app.id,
            from: 'FORM_INSPECTED',
            to: 'NEEDS_INPUT',
            actor,
            runId: ctx.runId,
            action: 'HUMAN_REVIEW_REQUIRED',
            result: 'blocked',
            summary: `${missing.length} required field(s) need your answer for ${job.company}`,
            evidence: { fields: missing.map((c) => c.row.atsFieldId) },
          });
        });
        return;
      }

      // ── rehearse in the browser (NO SUBMIT) ───────────────────────────────
      const values: ResolvedField[] = computed.map(({ row, final }) => ({
        fieldId: row.atsFieldId,
        fieldClass: row.fieldClass as ResolvedField['fieldClass'],
        value: final,
        valueSource: (row.valueSource as ResolvedField['valueSource']) ?? null,
        citation: row.citation,
        confidence: row.confidence ?? 0,
        needsHuman: false,
        suggestion: null,
        reason: '',
      }));
      const session = await deps.browser(ctx.rootDir).withPage(adapter.ats, (page) =>
        adapter.fill(page, form, values, { resumePath: docs.resumePath ?? '', ...(docs.coverLetterPath ? { coverLetterPath: docs.coverLetterPath } : {}) }),
      );
      const { results, blocked } = session.value;
      const screenshotSha = session.screenshot ? await storeArtifact(ctx.db, ctx.rootDir, 'screenshot', session.screenshot, 'png') : null;
      const traceSha = session.trace ? await storeArtifact(ctx.db, ctx.rootDir, 'trace', session.trace, 'zip') : null;
      const artifactLinks: Link[] = screenshotSha ? [{ label: 'Filled form screenshot', href: artifactHref(screenshotSha, 'png') }] : [];
      const evidenceArtifacts = [screenshotSha, traceSha].filter((s): s is string => s !== null);

      if (blocked) {
        const map: Record<typeof blocked.kind, { status: ApplicationStatus; taskType: string; title: string }> = {
          captcha: { status: 'BLOCKED_CAPTCHA', taskType: 'CAPTCHA', title: 'CAPTCHA blocks the application form' },
          auth: { status: 'AUTH_REQUIRED', taskType: 'AUTH_REQUIRED', title: 'Login required for the application form' },
          unsupported: { status: 'UNSUPPORTED_FORM', taskType: 'APPLY_MANUALLY', title: 'Application form not supported by the agent' },
        };
        const m = map[blocked.kind];
        const blockedLinks = await taskLinks(ctx, app, job, artifactLinks);
        await ctx.db.transaction(async (tx) => {
          await createHumanTask(tx, {
            type: m.taskType,
            title: `${job.company} — ${m.title}`,
            question: 'The agent never bypasses CAPTCHAs or logins. Finish this application yourself, or cancel it.',
            reason: blocked.detail,
            links: blockedLinks,
            jobId: job.id,
            applicationId: app.id,
            dedupeKey: `blocked:${blocked.kind}:${app.id}`,
          });
          await transitionApplication(tx, {
            applicationId: app.id,
            from: 'FORM_INSPECTED',
            to: m.status,
            actor,
            runId: ctx.runId,
            action: 'APPLICATION_FAILED',
            result: 'blocked',
            reasonDetail: blocked.detail,
            summary: `Rehearsal blocked (${blocked.kind}) for ${job.company}: ${blocked.detail}`,
            evidence: { blocked, artifacts: evidenceArtifacts, screenshotSha, traceSha },
          });
        });
        return;
      }

      // ── read-back verification ────────────────────────────────────────────
      const outcome = new Map<string, { filled: boolean; verified: boolean; readBack: string | null; error: string | null }>();
      const problems: string[] = [];
      for (const c of computed) {
        if (c.final === null) continue;
        const fr = results.find((r) => r.fieldId === c.row.atsFieldId);
        const filled = fr?.filled === true;
        const verified = filled && readBackMatches(c.row, c.final, fr?.readBack ?? null);
        outcome.set(c.row.atsFieldId, { filled, verified, readBack: fr?.readBack ?? null, error: fr?.error ?? null });
        if (!verified) {
          const shown = isFileRow(c.row) ? 'file' : 'value';
          problems.push(
            filled
              ? `${c.row.label} [${c.row.atsFieldId}]: read-back mismatch (${shown} shows "${fr?.readBack ?? ''}")`
              : `${c.row.label} [${c.row.atsFieldId}]: not filled${fr?.error ? ` (${fr.error})` : ''}`,
          );
        }
      }
      for (const c of computed) {
        const o = outcome.get(c.row.atsFieldId);
        await ctx.db
          .update(applicationFields)
          .set({ filled: o?.filled ?? false, verified: o?.verified ?? false, updatedAt: sql`now()` })
          .where(eq(applicationFields.id, c.row.id));
      }

      if (problems.length > 0) {
        await emitEvent(ctx.db, {
          runId: ctx.runId,
          jobId: job.id,
          applicationId: app.id,
          actor,
          action: 'ERROR',
          result: 'error',
          summary: `Rehearsal verification failed (${problems.length} field(s)) for ${job.company}`,
          evidence: { problems, artifacts: evidenceArtifacts, screenshotSha, traceSha },
        });
        throw new Error(`form verification failed: ${problems.join('; ')}`); // runner: retry once, then FAILED + task
      }

      // ── success: FORM_FILLED -> READY_FOR_REVIEW ──────────────────────────
      const filledRows = computed.filter((c) => c.final !== null);
      const uploads = filledRows.filter((c) => isFileRow(c.row)).map((c) => ({ field: c.row.atsFieldId, readBack: outcome.get(c.row.atsFieldId)?.readBack ?? null }));
      const resumeSha = docs.resumeSha ?? shaOfFile(docs.resumePath);
      const coverSha = docs.coverLetterPath ? (docs.coverLetterSha ?? shaOfFile(docs.coverLetterPath)) : null;
      const { pkg, hash } = buildReviewPackage({
        applicationId: app.id,
        applyUrl: form.applyUrl,
        fields: computed.map((c) => ({ atsFieldId: c.row.atsFieldId, type: c.row.type, fieldClass: c.row.fieldClass, finalValue: c.final })),
        resumeSha,
        coverLetterSha: coverSha,
      });

      const approveLinks = await taskLinks(ctx, app, job, artifactLinks);
      await ctx.db.transaction(async (tx) => {
        await transitionApplication(tx, {
          applicationId: app.id,
          from: 'FORM_INSPECTED',
          to: 'FORM_FILLED',
          actor,
          runId: ctx.runId,
          action: 'FIELD_FILLED',
          summary: `Filled ${filledRows.length} field(s) for ${job.company}, all read back and verified`,
          evidence: { filled: filledRows.length, verified: filledRows.length, artifacts: evidenceArtifacts, screenshotSha, traceSha },
        });
        if (uploads.length > 0) {
          await emitEvent(tx, {
            runId: ctx.runId,
            jobId: job.id,
            applicationId: app.id,
            actor,
            action: 'DOCUMENT_UPLOADED',
            result: 'ok',
            summary: `Uploaded and verified ${uploads.length} document(s)`,
            evidence: { uploads, resumeSha, coverLetterSha: coverSha },
          });
        }
        await transitionApplication(tx, {
          applicationId: app.id,
          from: 'FORM_FILLED',
          to: 'READY_FOR_REVIEW',
          actor,
          runId: ctx.runId,
          action: 'HUMAN_REVIEW_REQUIRED',
          result: 'blocked',
          summary: `Ready for your review: ${job.company} — ${job.title}`,
          evidence: { packageHash: hash, fields: Object.keys(pkg.fields).length, documents: Object.keys(pkg.documents), uploads: uploads.length, artifacts: evidenceArtifacts },
          patch: { reviewPackage: pkg as unknown as Record<string, unknown>, reviewPackageHash: hash },
        });
        await createHumanTask(tx, {
          type: 'APPROVE_SUBMISSION',
          title: `${job.company} — approve application: ${job.title}`,
          question: 'Review the filled application and approve (or send it back). Nothing is submitted until you approve.',
          reason: `${Object.keys(pkg.fields).length} field(s) and ${Object.keys(pkg.documents).length} document(s) verified; package ${hash.slice(0, 12)}`,
          links: approveLinks,
          jobId: job.id,
          applicationId: app.id,
          dedupeKey: `approve:${app.id}`,
        });
      });
    },
  };
}
