#!/usr/bin/env node
// Resume accept/reject loop (100% local). For a JD: generate a tailored resume (mistral:7b),
// score it against a rubric BUILT FROM THAT JD (HackerRank hiring-agent), feed the weak spots
// back, and regenerate until it clears a threshold or hits an iteration cap. Keeps the best.
//
//   node scripts/score-loop.mjs --jd jd.txt --title "Senior AI Engineer" --company "Acme" \
//       [--name acme_sai] [--max-iters 3] [--threshold 75] [--hiring-agent <dir>]
//
// Generation + scoring run SEQUENTIALLY (one 7B model fits the 8GB GPU at a time).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'role';
}

const ROOT = process.cwd();
const jdPath = arg('jd');
const title = arg('title', 'Senior AI Engineer');
const company = arg('company', 'Demo AI Co');
const maxIters = Number(arg('max-iters', '3'));
const threshold = Number(arg('threshold', '75'));
const hiringAgent = arg('hiring-agent', 'C:/Users/varta/Downloads/hiring-agent');
const slug = slugify(arg('name', `${title}_${company}`));

if (!jdPath || !existsSync(jdPath)) {
  console.error(`required: --jd <file> (got ${jdPath})`);
  process.exit(2);
}
const py = resolve(hiringAgent, '.venv/Scripts/python.exe');
if (!existsSync(py)) {
  console.error(`python venv not found at ${py} — set --hiring-agent <dir>`);
  process.exit(2);
}

const loopDir = join(ROOT, 'output', 'loop');
mkdirSync(loopDir, { recursive: true });
const log = (...a) => console.error('[loop]', ...a);

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

// ── Component C: build the per-JD role once ──
log(`generating JD rubric "${slug}" (local model)...`);
let roleOut;
try {
  roleOut = run(py, ['make_role.py', '--title', title, '--company', company, '--jd', resolve(jdPath), '--name', slug],
    { cwd: hiringAgent });
} catch (e) {
  console.error('make_role.py failed:', e.stderr || e.message);
  process.exit(1);
}
log(`role ready: ${roleOut.trim().split('\n').pop()}`);

// ── score one PDF, with one retry on a scorer crash/parse failure ──
function scorePdf(pdfAbs) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = run(py, ['score_json.py', pdfAbs, '--role', slug], { cwd: hiringAgent });
      const line = out.split('\n').find((l) => l.startsWith('__SCORE_JSON__'));
      if (!line) throw new Error('no __SCORE_JSON__ line in scorer output');
      return JSON.parse(line.slice('__SCORE_JSON__'.length));
    } catch (e) {
      log(`score attempt ${attempt} failed: ${(e.stderr || e.message || '').toString().slice(0, 200)}`);
    }
  }
  return null; // skip this iteration rather than abort the loop
}

// ── the loop ──
const iterations = [];
let feedbackFile = null;
let accepted = false;

for (let i = 1; i <= maxIters; i++) {
  const pdfRel = `output/loop/${slug}-iter${i}.pdf`;
  const pdfAbs = join(ROOT, pdfRel);
  log(`iteration ${i}/${maxIters}: generating resume...`);

  let gen;
  try {
    const genArgs = ['scripts/make-resume.ts', '--jd', resolve(jdPath), '--title', title, '--company', company, '--out', pdfRel];
    if (feedbackFile) genArgs.push('--feedback', feedbackFile);
    const genOut = run('node', genArgs, { cwd: ROOT });
    gen = JSON.parse(genOut.trim());
  } catch (e) {
    log(`generation failed on iter ${i}: ${(e.stderr || e.message || '').toString().slice(0, 300)}`);
    continue;
  }
  if (!gen.ok) { log(`generation reported not-ok on iter ${i}: ${gen.error}`); continue; }
  log(`  generated in ${gen.seconds}s, ${gen.pages}p, factGuardOk=${gen.factGuardOk}`);

  log(`  scoring...`);
  const score = scorePdf(pdfAbs);
  if (!score) { log(`  scoring failed twice on iter ${i}; skipping`); continue; }

  const weak = Object.entries(score.categories)
    .sort((a, b) => a[1].pct - b[1].pct)
    .slice(0, 3)
    .map(([k, v]) => `${k} (${v.score}/${v.max}, ${v.pct}%)`);
  iterations.push({
    iter: i, percent: score.percent, total: score.total, max: score.max,
    pdf: pdfRel, factGuardOk: gen.factGuardOk, seconds: gen.seconds,
    categories: score.categories, areasForImprovement: score.areas_for_improvement, weakest: weak,
  });
  log(`  score: ${score.percent}% (threshold ${threshold}%). weakest: ${weak.join('; ')}`);

  if (score.percent >= threshold) { accepted = true; log(`  ACCEPTED at iter ${i}`); break; }

  // build feedback for the next round: weakest categories + the scorer's suggestions
  const fb = [
    `Weakest areas to strengthen (surface genuine, resume-supported evidence only):`,
    ...weak.map((w) => `- ${w}`),
    ...(score.areas_for_improvement.length ? ['', 'Scorer suggestions:', ...score.areas_for_improvement.map((a) => `- ${a}`)] : []),
  ].join('\n');
  feedbackFile = join(loopDir, `${slug}-feedback-${i}.txt`);
  writeFileSync(feedbackFile, fb, 'utf8');
}

// ── pick the best, write the report ──
if (iterations.length === 0) {
  console.error('no successful iterations');
  const report = { slug, title, company, threshold, maxIters, accepted: false, iterations: [], best: null };
  writeFileSync(join(loopDir, `${slug}-report.json`), JSON.stringify(report, null, 2));
  process.exit(1);
}
const best = iterations.reduce((a, b) => (b.percent > a.percent ? b : a));
const bestPdfRel = `output/loop/${slug}-best.pdf`;
copyFileSync(join(ROOT, best.pdf), join(ROOT, bestPdfRel));
const bestHtmlSrc = join(ROOT, best.pdf.replace(/\.pdf$/, '.html'));
if (existsSync(bestHtmlSrc)) copyFileSync(bestHtmlSrc, join(ROOT, bestPdfRel.replace(/\.pdf$/, '.html')));

const report = {
  slug, title, company, threshold, maxIters,
  accepted, acceptedAtIter: accepted ? best.iter : null,
  best: { iter: best.iter, percent: best.percent, pdf: bestPdfRel },
  iterations,
  generatedAt: new Date().toISOString(),
};
const reportPath = join(loopDir, `${slug}-report.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2));

console.log(JSON.stringify({
  ok: true, accepted, bestIter: best.iter, bestPercent: best.percent,
  threshold, iterations: iterations.map((it) => ({ iter: it.iter, percent: it.percent })),
  bestPdf: bestPdfRel, report: `output/loop/${slug}-report.json`,
}, null, 2));
