import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { loadProfile, type FieldFillResult, type FormSchema, type ResolvedField } from '@career-ops/core';
import { greenhouseAdapter, detectBlock } from './greenhouse.ts';
import { leverAdapter } from './lever.ts';
import { ashbyAdapter } from './ashby.ts';
import { classifyField } from './classify.ts';
import { resolveFields, type StandingAnswer } from './resolve.ts';

// Rehearsal: read the form, decide values, fill the REAL page, read back, screenshot + trace, STOP.
// This file never clicks submit; it only calls adapter.fill() (Greenhouse, Lever or Ashby, chosen from the URL).
// --schema-only: do NOT type into the page at all. Extract the schema, open the form read-only, screenshot it untouched,
// and report the field count/classes (safe for live postings).

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function arg(name: string): string | true | undefined {
  const a = process.argv.slice(2);
  const i = a.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const next = a[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

function newestPdf(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const pdfs = readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.pdf'))
    .map((f) => ({ p: join(dir, f), t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return pdfs[0]?.p ?? null;
}

async function loadStandingAnswers(): Promise<{ map: Map<string, StandingAnswer>; note: string }> {
  const map = new Map<string, StandingAnswer>();
  const url = process.env.DATABASE_URL;
  if (!url) return { map, note: 'DATABASE_URL not set: no standing answers' };
  try {
    const { createDb, schema } = await import('@career-ops/db');
    const db = createDb(url, { max: 1 });
    const rows = await Promise.race([
      db.select().from(schema.standingAnswers),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout after 4s')), 4000)),
    ]);
    for (const r of rows) map.set(r.key, { answer: r.answer, fieldClass: r.fieldClass });
    return { map, note: `${rows.length} standing answers from DB` };
  } catch (e) {
    return { map, note: `DB unreachable (${(e as Error).message.split('\n')[0]}): no standing answers` };
  }
}

const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function matches(schema: FormSchema, rv: ResolvedField, fr: FieldFillResult | undefined): string {
  if (!fr || !fr.filled) return fr?.error ? 'ERR' : '-';
  const field = schema.fields.find((f) => f.id === rv.fieldId)!;
  let expected = rv.value ?? '';
  if (field.type === 'select') expected = field.options.find((o) => o.value === rv.value)?.label ?? expected;
  if (field.type === 'file') expected = basename(expected);
  return norm(fr.readBack) === norm(expected) ? 'MATCH' : `MISMATCH (got "${fr.readBack ?? ''}")`;
}

async function main(): Promise<void> {
  const url = arg('url');
  if (typeof url !== 'string') {
    console.error('usage: npm run apply:rehearse -- --url <greenhouse|lever|ashby job url> [--headed] [--resume <pdf>] [--schema-only]');
    process.exit(2);
  }
  const adapter = [greenhouseAdapter, leverAdapter, ashbyAdapter].find((a) => a.matches(url));
  if (!adapter) throw new Error(`not a Greenhouse/Lever/Ashby URL: ${url}`);
  const schemaOnly = arg('schema-only') === true;
  const headed = arg('headed') === true;
  const resumeArg = arg('resume');
  const resumePath = typeof resumeArg === 'string' ? resolve(resumeArg) : newestPdf(join(ROOT, 'output'));

  // Every adapter derives slug + job id from the URL alone.
  const schema = await adapter.extractForm({ url, applicationUrl: url, sourceConfig: {}, sourceJobId: '' });
  const applyParts = new URL(schema.applyUrl);
  const segs = applyParts.pathname.split('/').filter(Boolean);
  const slug = (applyParts.searchParams.get('for') ?? segs[0] ?? 'job').replace(/[^\w-]/g, '_');
  const jobId = (applyParts.searchParams.get('token') ?? segs.find((p) => /^\d+$|^[0-9a-f]{8}-/.test(p)) ?? '').slice(0, 12);
  const profile = loadProfile(ROOT) as Record<string, unknown>;
  const cvText = existsSync(join(ROOT, 'cv.md')) ? readFileSync(join(ROOT, 'cv.md'), 'utf-8') : '';
  const digestText = existsSync(join(ROOT, 'article-digest.md')) ? readFileSync(join(ROOT, 'article-digest.md'), 'utf-8') : '';
  const standing = await loadStandingAnswers();
  const values = resolveFields(schema, { profile, cvText, digestText, standingAnswers: standing.map, resumePath });

  if (schemaOnly) {
    // Read-only: GET the page, wait for the form, screenshot, classify. Nothing is typed, clicked or uploaded.
    const stampS = new Date().toISOString().replace(/[:.]/g, '-');
    const dirS = join(ROOT, 'data', 'artifacts', 'rehearsals');
    mkdirSync(dirS, { recursive: true });
    const browser = await chromium.launch({ headless: !headed });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
      const block = await detectBlock(page);
      const shot = join(dirS, `${stampS}-${adapter.ats}-${slug}-${jobId}-untouched.png`);
      await page.screenshot({ path: shot, fullPage: true });
      const counts: Record<string, number> = {};
      const rowsS: string[] = [];
      for (const fld of schema.fields) {
        const c = classifyField(fld);
        if (c.skip) continue;
        counts[c.fieldClass] = (counts[c.fieldClass] ?? 0) + 1;
        rowsS.push(`${c.fieldClass.padEnd(14)} ${fld.type.padEnd(11)} ${fld.required ? 'REQ' : '   '} ${fld.label.slice(0, 70)} [${fld.id.slice(0, 40)}]`);
      }
      console.log(`SCHEMA-ONLY (nothing typed): ${adapter.ats} ${schema.applyUrl}`);
      console.log(`page: ${page.url()} | title: ${await page.title()} | source: ${schema.source}`);
      console.log(rowsS.join('\n'));
      console.log(`\nfields: ${schema.fields.length} | classes: ${JSON.stringify(counts)} | visible captcha/auth block: ${block ? `${block.kind}: ${block.detail}` : 'none'}`);
      console.log(`screenshot (untouched form): ${shot}\nSUBMIT BUTTON WAS NOT CLICKED. Nothing was typed. Browser closed.`);
    } finally {
      await browser.close();
    }
    return;
  }

  console.log(`Rehearsal (NO SUBMIT): ${url}`);
  console.log(`Resume: ${resumePath ?? '(none found in output/)'} | ${standing.note} | ${schema.fields.length} fields`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = join(ROOT, 'data', 'artifacts', 'rehearsals');
  mkdirSync(outDir, { recursive: true });
  const profileDir = join(ROOT, 'data', 'browser-profile', adapter.ats);
  mkdirSync(profileDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, { headless: !headed, viewport: { width: 1280, height: 900 } });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = context.pages()[0] ?? (await context.newPage());
  let results: FieldFillResult[] = [];
  let blocked: { kind: string; detail: string } | null = null;
  const png = join(outDir, `${stamp}-${slug}-${jobId}.png`);
  const trace = join(outDir, `${stamp}.zip`);
  try {
    const r = await adapter.fill(page, schema, values, { resumePath: resumePath ?? '' });
    results = r.results;
    blocked = r.blocked;
    await page.screenshot({ path: png, fullPage: true });
  } finally {
    await context.tracing.stop({ path: trace });
    await context.close(); // closes without submitting
  }

  if (blocked) console.log(`\nBLOCKED (${blocked.kind}): ${blocked.detail}`);
  const rows: string[][] = [['field label', 'class', 'value', 'filled', 'read-back']];
  let auto = 0;
  let human = 0;
  for (const f of schema.fields) {
    const rv = values.find((v) => v.fieldId === f.id);
    if (!rv) continue;
    const fr = results.find((r) => r.fieldId === f.id);
    const val = rv.needsHuman ? `NEEDS YOU: ${rv.reason}` : rv.value === null ? `(left empty: ${rv.reason})` : f.type === 'file' ? basename(rv.value) : rv.value;
    if (rv.needsHuman) human++;
    else if (rv.value !== null) auto++;
    const label = f.label.length > 48 ? `${f.label.slice(0, 45)}...` : f.label;
    rows.push([`${label} [${f.id}]`, rv.fieldClass, val.length > 90 ? `${val.slice(0, 87)}...` : val, fr ? (fr.filled ? 'yes' : fr.error ? `no: ${fr.error}` : 'no') : '-', matches(schema, rv, fr)]);
  }
  for (const row of rows) console.log(row.join(' | '));
  const filled = results.filter((r) => r.filled).length;
  const verified = values.filter((v) => matches(schema, v, results.find((r) => r.fieldId === v.fieldId)) === 'MATCH').length;
  console.log(`\nauto-resolved: ${auto} | need human: ${human} | filled in DOM: ${filled} | read-back verified: ${verified}`);
  console.log(`screenshot: ${png}\ntrace: ${trace}\nSUBMIT BUTTON WAS NOT CLICKED. Browser closed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
