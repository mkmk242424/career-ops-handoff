#!/usr/bin/env node
// One-off: generate a REAL tailored resume with the local Ollama engine and write it to output/.
// Uses the real pipeline (DocumentService.prepareDocuments): tailor -> fact guard -> grade/revise
// -> QA gate -> Playwright PDF. Reads the real cv.md / config / template from the repo root.
// Not a pipeline dependency. Run: node scripts/demo-resume.ts
import { defaultSettings } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import type { LlmClient } from '@career-ops/llm';
import { createDocumentService } from '../apps/worker/src/documents/index.ts';
import type { StageContext } from '../apps/worker/src/stage.ts';

const JD = `Senior AI Engineer

Build and ship production LLM features: retrieval-augmented generation (RAG) pipelines,
agentic workflows, and evaluation harnesses. Strong Python and TypeScript required. Experience
with vector databases, prompt engineering, and deploying services to the cloud (AWS or Azure).
SQL for analytics. You will own services end to end, from design through deployment and monitoring.`;

const rootDir = process.cwd();
const { db, close } = await createTestDb();

const stubLlm = {
  structured: async () => ({ ok: false, error: { kind: 'provider_error', retryable: false, message: 'stub ctx.llm (should be unused on the ollama documents path)' } }),
  spentTodayUsd: async () => 0,
} as unknown as LlmClient;

try {
  await db.insert(schema.jobSources).values({ id: 'demo', kind: 'manual', name: 'demo' });
  const [job] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'demo', sourceJobId: 'demo1', company: 'Demo AI Co', title: 'Senior AI Engineer',
      normalizedTitle: 'senior ai engineer', url: 'https://demo.test/1', canonicalUrl: 'https://demo.test/1',
      country: 'CA', remotePolicy: 'remote', employmentType: 'full_time', discoveryMethod: 'api',
      fingerprint: 'demofp', descHash: 'demodh', descriptionText: JD, status: 'SHORTLISTED',
    })
    .returning();
  const [app] = await db.insert(schema.applications).values({ jobId: job!.id, ats: 'greenhouse' }).returning();

  const settings = defaultSettings();
  settings.models.documents.provider = 'ollama';
  settings.models.documents.ollama.model = 'mistral:7b';

  const ctx: StageContext = {
    db, settings, owner: 'demo', runId: null, rootDir,
    llm: stubLlm, log: (...a: unknown[]) => console.error('[log]', ...a), signal: new AbortController().signal,
  };

  console.error('Generating tailored resume with mistral:7b (real pipeline)... this makes several local calls.');
  const t0 = Date.now();
  const svc = createDocumentService(); // real Playwright renderer, real Ollama HTTP transport
  const docs = await svc.prepareDocuments(ctx, job as Job, { needCoverLetter: false, applicationId: app!.id });
  const secs = Math.round((Date.now() - t0) / 1000);

  console.log(JSON.stringify({
    ok: true,
    seconds: secs,
    resumePdfPath: docs.resumePdfPath,
    resumeHtmlPath: docs.resumeHtmlPath,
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
