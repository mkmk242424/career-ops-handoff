#!/usr/bin/env node
// Board trial: search LinkedIn / Indeed / ZipRecruiter for up to N postings each and push them through the real
// pipeline stages (normalize -> triage -> evaluate -> planner -> prepare) in free mode (local Ollama only), on an
// ISOLATED in-memory database. Nothing touches the main database, and nothing is filled in or submitted
// (inspect / fill / auto-approve / submit are not run).
//
//   node --env-file-if-exists=.env scripts/board-trial.ts <outDir> [--per 10] [--boards linkedin,indeed,ziprecruiter]
//
// Reads the real settings and board rows (queries, sign-in state) from DATABASE_URL, read-only.
// Writes <outDir>/report.html, report.json, the reports/ and data/artifacts/ (resume PDFs) the stages produce.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq, inArray } from 'drizzle-orm';
import { createDb, getSettings, schema, startRun, updateSettings } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, createOllamaProvider } from '@career-ops/llm';
import { executeRun, type RunnerDeps } from '../apps/worker/src/runner.ts';
import { createLogger } from '../apps/worker/src/log.ts';
import { discoveryStage } from '../apps/worker/src/stages/discovery.ts';
import { finishNormalizeStage, normalizeStage } from '../apps/worker/src/stages/normalize.ts';
import { triageStage } from '../apps/worker/src/stages/triage.ts';
import { evaluateStage } from '../apps/worker/src/stages/evaluate.ts';
import { applicationStages } from '../apps/worker/src/stages/application/index.ts';
import type { RowStage } from '../apps/worker/src/stage.ts';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const outDir = resolve(argv[0] && !argv[0].startsWith('--') ? argv[0] : join(repo, 'output', `trial-${Date.now()}`));
const opt = (k: string, d: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1]! : d);
const PER = Number(opt('--per', '10'));
const BOARDS = opt('--boards', 'linkedin,indeed,ziprecruiter').split(',');

// ── 1. real settings + board rows (read-only) ─────────────────────────────────
const real = createDb(process.env.DATABASE_URL!);
const realSettings = await getSettings(real);
const boardRows = await real.select().from(schema.jobSources).where(inArray(schema.jobSources.id, BOARDS.map((b) => `${b}:main`)));
await (real as unknown as { $client: { end(): Promise<void> } }).$client.end();

// ── 2. a sandbox root holding copies of the user's inputs; stage outputs land here ─
mkdirSync(outDir, { recursive: true });
for (const rel of ['cv.md', 'config', 'portals.yml', 'article-digest.md', 'modes/_profile.md', 'data/facts.yml', 'interview-prep/story-bank.md']) {
  const src = join(repo, rel);
  if (!existsSync(src)) continue;
  mkdirSync(dirname(join(outDir, rel)), { recursive: true });
  cpSync(src, join(outDir, rel), { recursive: true });
}

// ── 3. isolated database in free mode ──────────────────────────────────────────
const { db, close } = await createTestDb();
await updateSettings(
  db,
  {
    ...realSettings,
    paused: false,
    models: { ...realSettings.models, provider: 'local', documents: { ...realSettings.models.documents, provider: 'ollama' } },
    jobSelection: 'all',
    stages: { discovery: true, evaluation: true, applications: true },
    autoApprove: false,
    submitEnabled: false,
    schedule: { ...realSettings.schedule, mode: 'manual' },
  } as never,
  'board-trial',
);
for (const r of boardRows) {
  const { guard: _g, ...config } = r.config as Record<string, unknown>;
  const limits = { ...((config.limits as object) ?? {}), maxDetailViewsPerDay: PER, hoursStart: 0, hoursEnd: 24 };
  await db.insert(schema.jobSources).values({ ...r, config: { ...config, limits }, enabled: true, blockedUntil: null, lastRunAt: null, lastSuccessAt: null, consecutiveFailures: 0 } as never);
}

const s = await getSettings(db);
const o = s.models.documents.ollama;
const llm = createLlmClient({
  db,
  provider: createOllamaProvider({ endpoint: o.endpoint, numCtx: o.numCtx, keepAlive: o.keepAlive }),
  getSettings: async () => {
    const x = await getSettings(db);
    return { ...x, models: { ...x.models, fast: o.model, reasoning: o.model } };
  },
});

// ── 4. run: search -> ... -> tailored resume. No inspect / fill / approve / submit. ─
const rowStages = [normalizeStage, finishNormalizeStage, triageStage, evaluateStage, applicationStages.prepare] as RowStage<'jobs' | 'applications'>[];
const deps: RunnerDeps = {
  db,
  workerId: 'board-trial',
  rootDir: outDir,
  llm,
  logger: createLogger({ rootDir: outDir }),
  tickStages: [discoveryStage],
  applicationTickStages: [applicationStages.planner],
  finalStages: [],
  rowStages,
  signal: new AbortController().signal,
};
const started = Date.now();
// Phase 1: board search + dedup (no model needed). Phase 2, once the local model is pulled: triage -> resume.
const searchStatus = await executeRun(deps, { id: await startRun(db, { trigger: 'manual', mode: 'discovery' }), mode: 'discovery' });
console.log(JSON.stringify({ phase: 'search done', searchStatus, jobs: (await db.select({ id: schema.jobs.id }).from(schema.jobs)).length }));
for (;;) {
  try {
    const tags = (await (await fetch(`${o.endpoint}/api/tags`)).json()) as { models?: { name: string }[] };
    if (tags.models?.some((m) => m.name === o.model || m.name === `${o.model}:latest`)) break;
  } catch {
    // Ollama not up yet
  }
  console.log(JSON.stringify({ phase: `waiting for ${o.model} in Ollama` }));
  await new Promise((r) => setTimeout(r, 30_000));
}
const status = await executeRun({ ...deps, tickStages: [] }, { id: await startRun(db, { trigger: 'manual', mode: 'full' }), mode: 'full' });

// ── 5. collect what happened to each job ──────────────────────────────────────
const J = schema;
const jobs = await db.select().from(J.jobs).orderBy(asc(J.jobs.createdAt));
const out = [];
for (const j of jobs) {
  const hist = await db.select().from(J.jobStatusHistory).where(eq(J.jobStatusHistory.jobId, j.id)).orderBy(asc(J.jobStatusHistory.id));
  const tri = await db.select().from(J.triageResults).where(eq(J.triageResults.jobId, j.id));
  const [ev] = await db.select().from(J.evaluations).where(eq(J.evaluations.jobId, j.id));
  const [app] = await db.select().from(J.applications).where(eq(J.applications.jobId, j.id));
  const appHist = app ? await db.select().from(J.applicationStatusHistory).where(eq(J.applicationStatusHistory.applicationId, app.id)).orderBy(asc(J.applicationStatusHistory.id)) : [];
  const docs = await db.select().from(J.documents).where(eq(J.documents.jobId, j.id));
  const calls = await db.select().from(J.llmCalls).where(eq(J.llmCalls.jobId, j.id));
  const html = docs.find((d) => d.kind === 'cv_html');
  out.push({
    board: j.sourceId.split(':')[0],
    title: j.title,
    company: j.company,
    url: j.url,
    applicationUrl: j.applicationUrl,
    locations: j.locations,
    remote: j.remotePolicy,
    postedAt: j.postedAt,
    status: j.status,
    reason: [j.reasonCode, j.reasonDetail].filter(Boolean).join(': '),
    jobPath: hist.map((h) => ({ to: h.toStatus, reason: h.reasonCode, by: h.actor })),
    triage: tri.map((t) => ({ stage: t.stage, passed: t.passed, reasons: t.reasons })),
    evaluation: ev ? { score: ev.globalScore, report: ev.reportPath } : null,
    application: app ? { ats: app.ats, status: app.status, detail: app.reasonDetail, path: appHist.map((h) => h.toStatus) } : null,
    documents: docs.map((d) => ({ kind: d.kind, path: d.path, factGuard: d.factGuardReport })),
    resumeHtml: html?.path && existsSync(join(outDir, html.path)) ? readFileSync(join(outDir, html.path), 'utf-8') : null,
    llmCalls: calls.map((c) => ({ prompt: c.promptId, model: c.model, ok: (c.validation as { ok?: boolean } | null)?.ok ?? null, ms: c.latencyMs })),
    jd: j.descriptionText,
  });
}
const tasks = await db.select().from(J.humanTasks);
const sources = await db.select().from(J.jobSources);
const allCalls = await db.select().from(J.llmCalls);
const summary = {
  status,
  minutes: Math.round((Date.now() - started) / 600) / 100,
  model: o.model,
  boards: sources.map((x) => ({ id: x.id, guard: (x.config as Record<string, unknown>).guard, blockedUntil: x.blockedUntil, lastError: x.lastError })),
  claudeCalls: allCalls.filter((c) => /claude/i.test(c.model)).length,
  localCalls: allCalls.length,
  tasks: tasks.map((t) => ({ type: t.type, title: t.title, reason: t.reason })),
};
writeFileSync(join(outDir, 'report.json'), JSON.stringify({ summary, jobs: out }, null, 2));
writeFileSync(join(outDir, 'report.html'), renderHtml(summary, out));
await close();
console.log(JSON.stringify({ outDir, ...summary, jobs: out.length, byStatus: count(out.map((x) => `${x.board}:${x.status}${x.application ? `/${x.application.status}` : ''}`)) }, null, 2));

function count(xs: string[]) {
  const m: Record<string, number> = {};
  for (const x of xs) m[x] = (m[x] ?? 0) + 1;
  return m;
}

function esc(x: unknown): string {
  return String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderHtml(sum: typeof summary, rows: typeof out): string {
  const cards = rows
    .map((r, i) => {
      const pdf = r.documents.find((d) => d.kind === 'cv_pdf')?.path;
      return `<details class="job" ${r.resumeHtml ? 'open' : ''}><summary><b>${i + 1}. [${esc(r.board)}] ${esc(r.title)}</b> — ${esc(r.company)} <span class="st">${esc(r.status)}${r.application ? ' / ' + esc(r.application.status) : ''}</span></summary>
<p><a href="${esc(r.url)}">posting</a> · ${esc(r.locations.join('; '))} · ${esc(r.remote)} · posted ${esc(r.postedAt ? new Date(r.postedAt).toISOString().slice(0, 10) : '?')}${r.reason ? ` · <i>${esc(r.reason)}</i>` : ''}</p>
<h4>Stages</h4><ol>${r.jobPath.map((h) => `<li>${esc(h.to)}${h.reason ? ` (${esc(h.reason)})` : ''}</li>`).join('')}${r.application ? r.application.path.map((p) => `<li>application: ${esc(p)}</li>`).join('') : ''}</ol>
${r.application?.detail ? `<p>Application note: ${esc(r.application.detail)}</p>` : ''}
<h4>Triage</h4><ul>${r.triage.map((t) => `<li>${esc(t.stage)}: ${t.passed ? 'passed' : 'failed'} ${esc(t.reasons.map((x) => `${x.code} ${x.detail}`).join('; '))}</li>`).join('')}</ul>
${r.evaluation ? `<p>Evaluation: ${esc(r.evaluation.score)} · <a href="${esc(r.evaluation.report)}">report</a></p>` : ''}
<p>Local model calls: ${r.llmCalls.length ? esc(r.llmCalls.map((c) => `${c.prompt} ${c.ok === false ? '✗' : '✓'} ${c.ms ? Math.round(c.ms / 1000) + 's' : ''}`).join(', ')) : 'none'}</p>
<div class="two"><div><h4>Job description</h4><pre>${esc(r.jd)}</pre></div>
<div><h4>Tailored resume ${pdf ? `(<a href="${esc(pdf)}">PDF</a>)` : ''}</h4>${r.resumeHtml ? `<iframe srcdoc="${esc(r.resumeHtml)}"></iframe>` : '<p>No resume produced.</p>'}</div></div></details>`;
    })
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Board trial</title><style>
body{font:14px system-ui,sans-serif;margin:16px;background:#fafafa;color:#222}.job{background:#fff;border:1px solid #ddd;border-radius:6px;margin:10px 0;padding:8px 12px}
summary{cursor:pointer}.st{color:#555;font-size:12px;margin-left:8px}.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
pre{white-space:pre-wrap;max-height:600px;overflow:auto;background:#f4f4f4;padding:8px;font-size:12px}iframe{width:100%;height:600px;border:1px solid #ccc;background:#fff}
@media(max-width:900px){.two{grid-template-columns:1fr}}</style></head><body>
<h1>Board trial</h1><p>Run ${esc(sum.status)} in ${sum.minutes} min · model ${esc(sum.model)} · ${sum.localCalls} local calls · ${sum.claudeCalls} Claude calls · ${rows.length} jobs</p>
<pre>${esc(JSON.stringify(sum.boards, null, 1))}</pre>
${sum.tasks.length ? `<h3>Needs-you tasks</h3><ul>${sum.tasks.map((t) => `<li><b>${esc(t.type)}</b> ${esc(t.title)} — ${esc(t.reason)}</li>`).join('')}</ul>` : ''}
${cards}</body></html>`;
}
