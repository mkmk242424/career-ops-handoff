#!/usr/bin/env node
// One-off: generate a GENERAL (non-job-specific) tailored resume from cv.md via the real pipeline,
// using the user's Claude subscription (claude-cli) for reliability. Writes the PDF/HTML to output/.
// Not a pipeline dependency. Run: node --env-file-if-exists=.env scripts/general-resume.ts
import { defaultSettings } from '@career-ops/core';
import { schema, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createClaudeCliProvider, createLlmClient } from '@career-ops/llm';
import { createDocumentService } from '../apps/worker/src/documents/index.ts';
import type { StageContext } from '../apps/worker/src/stage.ts';

// Broad JD that mirrors Mathew's own target titles so the tailored summary/bullets read as a strong
// general-purpose resume (not aimed at one employer). Content still comes only from cv.md via the fact guard.
const JD = `AI Software Engineer / Full-Stack Developer

Build and ship production software and LLM-powered features across the stack: TypeScript, Python,
Node.js, React/Next.js, FastAPI/Django/ASP.NET, and cloud (AWS, Azure). Design and deploy
retrieval-augmented generation (RAG) pipelines and agentic workflows, REST APIs, and data services.
SQL and vector databases for analytics and retrieval. Own services end to end, from design through
deployment, testing and monitoring. Intermediate-to-senior individual contributor.`;

const rootDir = process.cwd();
const { db, close } = await createTestDb();

try {
  const settings = defaultSettings(); // provider 'claude-cli', documents.provider 'claude-cli'
  const llm = createLlmClient({
    db,
    provider: createClaudeCliProvider({ command: process.env.CLAUDE_CLI_PATH ?? 'claude' }),
    getSettings: async () => settings,
  });

  await db.insert(schema.jobSources).values({ id: 'gen', kind: 'manual', name: 'general' });
  const [job] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'gen', sourceJobId: 'general1', company: 'General', title: 'AI Software Engineer | Full-Stack Developer',
      normalizedTitle: 'ai software engineer', url: 'https://general.test/1', canonicalUrl: 'https://general.test/1',
      country: 'CA', remotePolicy: 'remote', employmentType: 'full_time', discoveryMethod: 'api',
      fingerprint: 'genfp', descHash: 'gendh', descriptionText: JD, status: 'SHORTLISTED',
    })
    .returning();
  const [app] = await db.insert(schema.applications).values({ jobId: job!.id, ats: 'greenhouse' }).returning();

  const ctx: StageContext = {
    db, settings, owner: 'general', runId: null, rootDir,
    llm, log: (...a: unknown[]) => console.error('[log]', ...a), signal: new AbortController().signal,
  };

  console.error('Generating general resume via claude-cli (real pipeline)...');
  const t0 = Date.now();
  const svc = createDocumentService(); // real Playwright renderer; uses ctx.llm (claude-cli) for documents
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
