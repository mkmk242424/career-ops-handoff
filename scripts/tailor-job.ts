#!/usr/bin/env node
// Tailor ONE resume (+ cover letter) for a job description, with the same document pipeline the worker uses
// (tailor -> fact guard -> grade/revise -> QA -> PDF), on the configured provider (claude-cli by default).
// Used when Claude applies in the user's own Chrome: make the PDF here, upload it to the form there.
//
//   node --env-file-if-exists=.env scripts/tailor-job.ts --jd jd.txt --title "AI Engineer" --company "Acme" --out output/chrome/acme.pdf
import { readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defaultSettings } from '@career-ops/core';
import { schema, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createDocumentService } from '../apps/worker/src/documents/index.ts';
import { buildLlm } from '../apps/worker/src/llm-setup.ts';
import type { StageContext } from '../apps/worker/src/stage.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

const jdPath = arg('jd');
const title = arg('title');
const company = arg('company');
const outPath = arg('out');
if (!jdPath || !title || !company || !outPath) {
  console.log(JSON.stringify({ ok: false, error: 'required: --jd <file> --title <t> --company <c> --out <path.pdf>' }));
  process.exit(2);
}

const rootDir = process.cwd();
const jd = readFileSync(jdPath, 'utf8').trim();
const { db, close } = await createTestDb();
try {
  const settings = defaultSettings();
  settings.models.provider = 'claude-cli';
  settings.models.documents.provider = 'claude-cli';
  const setup = await buildLlm(db, settings);
  if (!setup.llm) throw new Error(setup.problem.reason);

  await db.insert(schema.jobSources).values({ id: 'chrome', kind: 'manual', name: 'chrome' });
  const stamp = Date.now();
  const [job] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'chrome', sourceJobId: `chrome-${stamp}`, company, title,
      normalizedTitle: title.toLowerCase(), url: `https://chrome.local/${stamp}`, canonicalUrl: `https://chrome.local/${stamp}`,
      country: 'CA', remotePolicy: 'unknown', employmentType: 'full_time', discoveryMethod: 'api',
      fingerprint: `fp-${stamp}`, descHash: `dh-${stamp}`, descriptionText: jd, status: 'SHORTLISTED',
    })
    .returning();
  const [app] = await db.insert(schema.applications).values({ jobId: job!.id, ats: 'linkedin-easy' }).returning();

  const ctx: StageContext = {
    db, settings, owner: 'chrome', runId: null, rootDir,
    llm: setup.llm, log: (...a: unknown[]) => console.error('[log]', ...a), signal: new AbortController().signal,
  };
  const t0 = Date.now();
  const docs = await createDocumentService().prepareDocuments(ctx, job as Job, { needCoverLetter: true, applicationId: app!.id });

  const outAbs = resolve(rootDir, outPath);
  mkdirSync(dirname(outAbs), { recursive: true });
  copyFileSync(docs.resumePdfPath, outAbs);
  let coverOut: string | null = null;
  if (docs.coverLetterPath) {
    const src = resolve(rootDir, docs.coverLetterPath);
    coverOut = outAbs.replace(/\.pdf$/i, '-cover' + (src.match(/\.[a-z]+$/i)?.[0] ?? '.pdf'));
    copyFileSync(src, coverOut);
  }
  console.log(JSON.stringify({
    ok: true, seconds: Math.round((Date.now() - t0) / 1000), out: outAbs, coverOut,
    coverFailure: docs.coverLetterFailure ?? null,
    pages: docs.resumePages, factGuardOk: docs.factGuard.ok, fallbacks: docs.fallbacks.map((f) => f.type),
  }, null, 2));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
  process.exitCode = 1;
} finally {
  await close();
}
