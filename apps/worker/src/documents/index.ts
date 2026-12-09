// DocumentService implementation (contract.ts): tailored resume + optional cover letter + drafted answers.
// Idempotent per (job, cv hash, prompt version, kind) via documents.idempotency_key. Everything the model
// wrote that reaches a document or a draft has passed the deterministic fact guard (packages/core factGuard).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { documentsAreLocal, type FormField } from '@career-ops/core';
import { emitEvent, schema, type Job } from '@career-ops/db';
import { createLlmClient, createOllamaProvider, type LlmClient, type OllamaTransport } from '@career-ops/llm';
import type { StageContext } from '../stage.ts';
import { COVER_PROMPT_VERSION } from '../prompts/cover.ts';
import { TAILOR_PROMPT_VERSION } from '../prompts/tailor.ts';
import { draftAnswer as draftAnswerImpl } from './answer.ts';
import { decideAnswer as decideAnswerImpl } from './decide.ts';
import type { DocumentService, DraftedAnswer, FactGuardFinding, FactGuardReport, PreparedDocuments } from './contract.ts';
import { generateCoverLetter } from './cover.ts';
import { type TailorFallback } from './cv.ts';
import { tailorAndGrade } from './match.ts';
import { createPlaywrightRenderer, loadTemplate, type PdfRenderer } from './render.ts';
import { validateResume } from './validate.ts';
import { digestEvaluation, latestEvaluation, loadSources, sha256, slug, today, type CandidateSources } from './shared.ts';

export * from './contract.ts';
export { parseCv, bulletIndex } from './cvParse.ts';
export { NotAnOpenQuestionError } from './answer.ts';
export { createPlaywrightRenderer, type PdfRenderer } from './render.ts';

const ACTOR = 'stage:documents' as const;
const { documents } = schema;

export interface PreparedDocumentsDetail extends PreparedDocuments {
  /** Page count of the resume PDF. */
  resumePages: number;
  /** true when every document came from an existing, intact documents row (no LLM calls). */
  reused: boolean;
  /** Items that fell back to the original CV text (failed bullets, summary, page trims, ...). */
  fallbacks: TailorFallback[];
  /** Set when a cover letter was requested but could not be produced verifiably. */
  coverLetterFailure: string | null;
  llmCallIds: string[];
}

export interface DocumentServiceOptions {
  /** Inject a PDF renderer (tests). Default: Playwright Chromium, started per call and closed after. */
  renderer?: PdfRenderer;
  now?: () => Date;
  /** Override the LLM client for document generation (tests). Default: derived from ctx.settings —
   *  a strict local Ollama client when settings.models.documents.provider === 'ollama', else ctx.llm. */
  llm?: LlmClient;
  /** Test hook: replaces the Ollama HTTP transport on the local documents client (no network). */
  ollamaTransport?: OllamaTransport;
}

/**
 * The LLM client used for resume/cover/answer generation. When the documents provider is 'ollama',
 * this is a dedicated LOCAL client (strict local-only: no Claude fallback) whose role→model routing
 * points 'reasoning'/'fast' at the configured Ollama model. Otherwise the stage's own ctx.llm (Claude).
 */
function documentsLlm(options: DocumentServiceOptions, ctx: StageContext): LlmClient {
  if (options.llm) return options.llm;
  const d = ctx.settings.models.documents;
  if (!documentsAreLocal(ctx.settings)) return ctx.llm;
  const o = d.ollama;
  return createLlmClient({
    db: ctx.db,
    provider: createOllamaProvider({ endpoint: o.endpoint, numCtx: o.numCtx, keepAlive: o.keepAlive, transport: options.ollamaTransport }),
    // Route every document call to the local model (billing 'metered', costUsd 0 → budget never blocks).
    getSettings: () => ({ ...ctx.settings, models: { ...ctx.settings.models, reasoning: o.model, fast: o.model } }),
    // No response cache: local calls are free, and a resume that fails the QA gate must be regenerated on retry.
  });
}

const toReport = (r: Record<string, unknown> | null | undefined): FactGuardReport => ({
  ok: r?.ok !== false,
  unsupported: Array.isArray(r?.unsupported) ? (r!.unsupported as FactGuardFinding[]) : [],
  checkedAt: typeof r?.checkedAt === 'string' ? r.checkedAt : new Date().toISOString(),
});

/** DocumentService whose prepareDocuments also reports page count, fallbacks and LLM call ids. */
export interface DetailedDocumentService extends DocumentService {
  prepareDocuments(ctx: StageContext, job: Job, opts: { needCoverLetter: boolean; applicationId: string }): Promise<PreparedDocumentsDetail>;
}

export function createDocumentService(options: DocumentServiceOptions = {}): DetailedDocumentService {
  const now = options.now ?? (() => new Date());

  async function uniqueRel(ctx: StageContext, job: Job, base: string, ext: string): Promise<string> {
    const rel = `output/${base}${ext}`;
    const holders = await ctx.db.select({ jobId: documents.jobId }).from(documents).where(eq(documents.path, rel));
    return holders.some((h) => h.jobId !== job.id) ? `output/${base}-${job.id.slice(0, 8)}${ext}` : rel;
  }

  function write(rootDir: string, rel: string, data: string | Buffer): string {
    const abs = resolve(rootDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    return abs;
  }

  const intact = (rootDir: string, row: { path: string | null; artifactSha: string } | undefined): boolean => {
    if (!row?.path) return false;
    const abs = resolve(rootDir, row.path);
    return existsSync(abs) && sha256(readFileSync(abs)) === row.artifactSha;
  };

  async function prepareDocuments(ctx: StageContext, job: Job, opts: { needCoverLetter: boolean; applicationId: string }): Promise<PreparedDocumentsDetail> {
    const src = loadSources(ctx.rootDir);
    // LLM calls for the resume/cover go through the documents client (local Ollama when configured);
    // DB writes and events keep using ctx (same connection).
    const lctx: StageContext = { ...ctx, llm: documentsLlm(options, ctx) };
    const key = (version: string, kind: string): string => `${job.id}:${src.cvSha}:${version}:${kind}`;
    const keys = { pdf: key(TAILOR_PROMPT_VERSION, 'cv_pdf'), html: key(TAILOR_PROMPT_VERSION, 'cv_html'), cover: key(COVER_PROMPT_VERSION, 'cover_letter') };
    const load = async () => {
      const rows = await ctx.db.select().from(documents).where(inArray(documents.idempotencyKey, [keys.pdf, keys.html, keys.cover]));
      return { pdf: rows.find((r) => r.idempotencyKey === keys.pdf), html: rows.find((r) => r.idempotencyKey === keys.html), cover: rows.find((r) => r.idempotencyKey === keys.cover) };
    };
    let existing = await load();
    const resumeIntact = intact(ctx.rootDir, existing.pdf) && intact(ctx.rootDir, existing.html);

    const ownRenderer = !options.renderer;
    const renderer = options.renderer ?? createPlaywrightRenderer();
    try {
      const ev = digestEvaluation(await latestEvaluation(ctx.db, job.id));
      const date = now().toISOString().slice(0, 10) || today();
      const nameSlug = slug(src.candidateName);
      const companySlug = slug(job.company);
      const llmCallIds: string[] = [];
      let fallbacks: TailorFallback[] = [];
      let resumeReport: FactGuardReport;
      let resumePages = 0;
      let reused = true;
      let pdfRow = existing.pdf;
      let htmlRow = existing.html;
      let pdfAbs: string;
      let htmlAbs: string;

      // ── resume ──
      if (resumeIntact && pdfRow && htmlRow) {
        pdfAbs = resolve(ctx.rootDir, pdfRow.path!);
        htmlAbs = resolve(ctx.rootDir, htmlRow.path!);
        const stored = (pdfRow.factGuardReport ?? {}) as Record<string, any>;
        resumeReport = toReport(stored);
        resumePages = Number(stored.pages ?? 0);
        fallbacks = Array.isArray(stored.fallbacks) ? stored.fallbacks : [];
      } else {
        reused = false;
        const t = await tailorAndGrade({ ctx: lctx, job, applicationId: opts.applicationId, src, ev, template: loadTemplate(ctx.rootDir), renderer });
        // QA gate (local engine only): a failed resume must not reach the application workflow.
        // Throwing before any document row is written means the stage retries and regenerates.
        if (documentsAreLocal(ctx.settings)) {
          const qa = validateResume({ html: t.html, pages: t.pages, factGuardOk: t.factGuard.ok, keywords: ev.keywords });
          if (!qa.ok) throw new Error(`resume QA failed (local engine): ${qa.failures.join('; ')}`);
        }
        llmCallIds.push(...t.llmCallIds);
        fallbacks = t.fallbacks;
        resumeReport = t.factGuard;
        resumePages = t.pages;
        const base = `cv-${nameSlug}-${companySlug}-${date}`;
        const pdfRel = await uniqueRel(ctx, job, base, '.pdf');
        const htmlRel = pdfRel.replace(/\.pdf$/, '.html');
        pdfAbs = write(ctx.rootDir, pdfRel, t.pdf);
        htmlAbs = write(ctx.rootDir, htmlRel, t.html);
        const pdfSha = sha256(t.pdf);
        const htmlSha = sha256(t.html);
        const details = {
          ...t.factGuard,
          pages: t.pages,
          fallbacks: t.fallbacks,
          summarySource: t.summarySource,
          rewrittenBulletIds: t.rewrittenBulletIds,
          keptBulletIds: t.keptBulletIds,
          keywordCoverage: t.keywordCoverage,
          llmCallIds: t.llmCallIds,
          promptVersion: TAILOR_PROMPT_VERSION,
          headline: t.headline,
          summary: t.summary,
          addedBulletIds: t.addedBulletIds,
          match: t.match,
          matchRounds: t.rounds,
          text: t.text,
        } as Record<string, unknown>;
        await ctx.db
          .insert(documents)
          .values([
            { jobId: job.id, applicationId: opts.applicationId, kind: 'cv_html', artifactSha: htmlSha, path: htmlRel, idempotencyKey: keys.html, factGuardReport: details },
            { jobId: job.id, applicationId: opts.applicationId, kind: 'cv_pdf', artifactSha: pdfSha, path: pdfRel, idempotencyKey: keys.pdf, factGuardReport: details },
          ])
          .onConflictDoUpdate({
            target: documents.idempotencyKey,
            set: { artifactSha: sql`excluded.artifact_sha`, path: sql`excluded.path`, factGuardReport: sql`excluded.fact_guard_report`, applicationId: opts.applicationId },
          });
        existing = await load();
        pdfRow = existing.pdf!;
        htmlRow = existing.html!;
        await emitEvent(ctx.db, {
          runId: ctx.runId,
          jobId: job.id,
          applicationId: opts.applicationId,
          actor: ACTOR,
          action: 'DOCUMENT_CREATED',
          result: 'ok',
          summary: `Tailored resume created: ${t.match.percent}% requirement match (${t.rounds.map((r) => `${r.percent}%`).join(' -> ')}), ${t.rewrittenBulletIds.length} bullet${t.rewrittenBulletIds.length === 1 ? '' : 's'} rewritten, ${t.addedBulletIds.length} added from confirmed facts, ${t.pages} page${t.pages === 1 ? '' : 's'}`,
          evidence: { artifacts: [pdfSha, htmlSha], path: pdfRel, fallbacks: t.fallbacks.length },
        });
        const factFallbacks = t.fallbacks.filter((f) => f.type === 'bullet_rewrite' || f.type === 'summary');
        if (factFallbacks.length) {
          await emitEvent(ctx.db, {
            runId: ctx.runId,
            jobId: job.id,
            applicationId: opts.applicationId,
            actor: ACTOR,
            action: 'FACT_GUARD_FAILED',
            result: 'rejected',
            summary: `${factFallbacks.length} tailored item${factFallbacks.length === 1 ? '' : 's'} failed the fact guard and fell back to the original CV text`,
            evidence: { fallbacks: factFallbacks.map((f) => ({ type: f.type, ref: f.ref, findings: f.findings ?? [] })) },
          });
        }
      }

      // ── cover letter ──
      let coverPath: string | null = null;
      let coverSha: string | null = null;
      let coverRowId: string | null = null;
      let coverReport: FactGuardReport | null = null;
      let coverFailure: string | null = null;
      if (opts.needCoverLetter) {
        if (intact(ctx.rootDir, existing.cover)) {
          const row = existing.cover!;
          coverPath = resolve(ctx.rootDir, row.path!);
          coverSha = row.artifactSha;
          coverRowId = row.id;
          coverReport = toReport(row.factGuardReport);
        } else {
          reused = false;
          const letter = await generateCoverLetter(lctx, job, opts.applicationId, src, ev, renderer, now());
          if ('reason' in letter) {
            llmCallIds.push(...letter.llmCallIds);
            coverFailure = letter.reason;
            await emitEvent(ctx.db, {
              runId: ctx.runId,
              jobId: job.id,
              applicationId: opts.applicationId,
              actor: ACTOR,
              action: 'FACT_GUARD_FAILED',
              result: 'rejected',
              summary: 'Cover letter failed the fact guard after one re-ask; no cover letter will be attached',
              evidence: { findings: letter.findings, reason: letter.reason },
            });
          } else {
            const l = letter;
            llmCallIds.push(...l.llmCallIds);
            const rel = await uniqueRel(ctx, job, `cover-${nameSlug}-${companySlug}-${date}`, '.pdf');
            coverPath = write(ctx.rootDir, rel, l.pdf);
            coverSha = sha256(l.pdf);
            coverReport = l.factGuard;
            await ctx.db
              .insert(documents)
              .values({
                jobId: job.id,
                applicationId: opts.applicationId,
                kind: 'cover_letter',
                artifactSha: coverSha,
                path: rel,
                idempotencyKey: keys.cover,
                factGuardReport: { ...l.factGuard, words: l.words, reasked: l.reasked, llmCallIds: l.llmCallIds, promptVersion: COVER_PROMPT_VERSION } as Record<string, unknown>,
              })
              .onConflictDoUpdate({
                target: documents.idempotencyKey,
                set: { artifactSha: coverSha, path: rel, applicationId: opts.applicationId },
              });
            existing = await load();
            coverRowId = existing.cover!.id;
            await emitEvent(ctx.db, {
              runId: ctx.runId,
              jobId: job.id,
              applicationId: opts.applicationId,
              actor: ACTOR,
              action: 'DOCUMENT_CREATED',
              result: 'ok',
              summary: `Cover letter created (${l.words} words${l.reasked ? ', after one re-ask' : ''})`,
              evidence: { artifacts: [coverSha], path: rel },
            });
          }
        }
      }

      const combined: FactGuardReport = {
        ok: resumeReport.ok && (coverReport?.ok ?? true),
        unsupported: [...resumeReport.unsupported, ...(coverReport?.unsupported ?? [])],
        checkedAt: new Date().toISOString(),
      };
      return {
        resumePdfPath: pdfAbs,
        resumeSha256: pdfRow!.artifactSha,
        resumeHtmlPath: htmlAbs,
        coverLetterPath: coverPath,
        coverLetterSha256: coverSha,
        factGuard: combined,
        documentIds: [pdfRow!.id, htmlRow!.id, ...(coverRowId ? [coverRowId] : [])],
        resumePages,
        reused,
        fallbacks,
        coverLetterFailure: coverFailure,
        llmCallIds,
      };
    } finally {
      if (ownRenderer) await renderer.close();
    }
  }

  async function draftAnswer(ctx: StageContext, job: Job, field: FormField, opts: { applicationId: string }): Promise<DraftedAnswer> {
    const src: CandidateSources = loadSources(ctx.rootDir);
    const ev = digestEvaluation(await latestEvaluation(ctx.db, job.id));
    const lctx: StageContext = { ...ctx, llm: documentsLlm(options, ctx) };
    const out = await draftAnswerImpl(lctx, job, field, opts, src, ev);
    if (!out.factGuard.ok) {
      await emitEvent(ctx.db, {
        runId: ctx.runId,
        jobId: job.id,
        applicationId: opts.applicationId,
        actor: ACTOR,
        action: 'FACT_GUARD_FAILED',
        result: 'rejected',
        summary: `Drafted answer for "${field.label.slice(0, 80)}" failed the fact guard after one re-ask; no draft offered`,
        evidence: { fieldId: field.id, findings: out.factGuard.unsupported, reason: out.reason },
      });
    }
    return out;
  }

  async function decideAnswer(ctx: StageContext, job: Job, field: FormField, opts: { applicationId: string }) {
    const src: CandidateSources = loadSources(ctx.rootDir);
    const answersPath = resolve(ctx.rootDir, 'config', 'application-answers.yml');
    const answersYaml = existsSync(answersPath) ? readFileSync(answersPath, 'utf-8').replace(/\r\n/g, '\n') : '';
    const lctx: StageContext = { ...ctx, llm: documentsLlm(options, ctx) };
    return decideAnswerImpl(lctx, job, field, opts, src, answersYaml);
  }

  return { prepareDocuments, draftAnswer, decideAnswer };
}
