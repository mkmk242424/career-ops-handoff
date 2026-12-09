#!/usr/bin/env node
// Generate ONE tailored resume locally (Ollama mistral:7b) for a given JD, optionally steered
// by feedback from a previous scoring round, and copy it to a fixed output path.
//
// Used by scripts/score-loop.mjs (the accept/reject loop). Each invocation uses a FRESH
// in-memory test DB, so the documents idempotency cache never serves a stale PDF across
// iterations. Real pipeline: tailor -> fact guard -> grade/revise -> QA gate -> Playwright PDF.
//
//   node scripts/make-resume.ts --jd jd.txt --title "Senior AI Engineer" --company "Acme" \
//       --out output/loop/acme-iter1.pdf [--feedback feedback.txt]
import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defaultSettings } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import type { LlmClient } from '@career-ops/llm';
import { createDocumentService } from '../apps/worker/src/documents/index.ts';
import type { StageContext } from '../apps/worker/src/stage.ts';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const jdPath = arg('jd');
const title = arg('title', 'Senior AI Engineer')!;
const company = arg('company', 'Demo AI Co')!;
const outPath = arg('out');
const feedbackPath = arg('feedback');
if (!jdPath || !outPath) {
  console.log(JSON.stringify({ ok: false, error: 'required: --jd <file> and --out <path>' }));
  process.exit(2);
}

const rootDir = process.cwd();
let jd = readFileSync(jdPath, 'utf8').trim();
if (feedbackPath) {
  const fb = readFileSync(feedbackPath, 'utf8').trim();
  if (fb) {
    // Steering note only. The fact guard still governs what can appear; this cannot inject
    // unsupported claims — it just tells the tailor which real strengths to surface.
    jd += `\n\nREVISION FOCUS (from the last scoring pass — emphasize genuine, resume-supported evidence for these; do NOT invent anything):\n${fb}`;
  }
}

const { db, close } = await createTestDb();
const stubLlm = {
  structured: async () => ({ ok: false, error: { kind: 'provider_error', retryable: false, message: 'stub ctx.llm (unused on ollama documents path)' } }),
  spentTodayUsd: async () => 0,
} as unknown as LlmClient;

try {
  await db.insert(schema.jobSources).values({ id: 'loop', kind: 'manual', name: 'loop' });
  const [job] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'loop', sourceJobId: `loop-${Date.now()}`, company, title,
      normalizedTitle: title.toLowerCase(), url: 'https://loop.test/1', canonicalUrl: 'https://loop.test/1',
      country: 'CA', remotePolicy: 'remote', employmentType: 'full_time', discoveryMethod: 'api',
      fingerprint: `fp-${Date.now()}`, descHash: `dh-${Date.now()}`, descriptionText: jd, status: 'SHORTLISTED',
    })
    .returning();
  const [app] = await db.insert(schema.applications).values({ jobId: job!.id, ats: 'greenhouse' }).returning();

  const settings = defaultSettings();
  settings.models.documents.provider = 'ollama';
  settings.models.documents.ollama.model = 'mistral:7b';

  const ctx: StageContext = {
    db, settings, owner: 'loop', runId: null, rootDir,
    llm: stubLlm, log: (...a: unknown[]) => console.error('[log]', ...a), signal: new AbortController().signal,
  };

  const t0 = Date.now();
  const svc = createDocumentService();
  const docs = await svc.prepareDocuments(ctx, job as Job, { needCoverLetter: false, applicationId: app!.id });
  const secs = Math.round((Date.now() - t0) / 1000);

  const outAbs = resolve(rootDir, outPath);
  mkdirSync(dirname(outAbs), { recursive: true });
  copyFileSync(docs.resumePdfPath, outAbs);
  const outHtml = outAbs.replace(/\.pdf$/i, '.html');
  copyFileSync(docs.resumeHtmlPath, outHtml);

  console.log(JSON.stringify({
    ok: true,
    seconds: secs,
    out: outAbs,
    outHtml,
    pages: docs.resumePages,
    factGuardOk: docs.factGuard.ok,
    factGuardUnsupported: docs.factGuard.unsupported.length,
    fallbacks: docs.fallbacks.map((f) => ({ type: f.type, ref: f.ref })),
    llmCalls: docs.llmCallIds.length,
  }, null, 2));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
  process.exitCode = 1;
} finally {
  await close();
}
