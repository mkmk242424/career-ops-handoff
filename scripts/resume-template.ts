#!/usr/bin/env node
// Build a reusable resume TEMPLATE from a reference design.
//
//   npm run resume:template -- --seed [--name default]
//       Write a template from the built-in LayoutSpec defaults (reproduces the current design).
//       Runs offline, no model — the recommended way to seed the system.
//
//   npm run resume:template -- <reference.png|.jpg> [--name <slug>] [--model qwen2.5vl:7b]
//       Analyze a reference IMAGE with the local vision model and build a matching template.
//
//   npm run resume:template -- <reference.pdf> [--name <slug>] [--model qwen2.5vl:7b]
//       Rasterize the PDF (needs `pdftoppm` on PATH) then analyze it.
//
// Output: config/templates/<name>.html  +  config/templates/<name>.layout.json
// The template uses the same {{PLACEHOLDERS}} as config/cv-template.html, so the resume pipeline
// renders it unchanged. Switch to it later by pointing the renderer at <name> (see docs).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { LayoutSpec, renderTemplateFromLayout } from '../apps/worker/src/documents/reference/layout.ts';
import { analyzeReference } from '../apps/worker/src/documents/reference/analyze.ts';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const seed = args.includes('--seed');
const name = flag('--name') ?? 'default';
const visionModel = flag('--model') ?? 'qwen2.5vl:7b';
const input = args.find((a) => !a.startsWith('--') && a !== name && a !== visionModel);
const rootDir = process.cwd();

/** Rasterize a PDF's first page to PNG via poppler (pdftoppm), if available. */
function pdfToPng(pdfPath: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ref-pdf-'));
  try {
    execFileSync('pdftoppm', ['-png', '-r', '150', '-f', '1', '-l', '1', pdfPath, join(dir, 'page')], { stdio: 'pipe' });
  } catch {
    throw new Error('could not rasterize the PDF (pdftoppm not found). Convert the first page to PNG and pass that instead.');
  }
  const png = readdirSync(dir).find((f) => f.endsWith('.png'));
  if (!png) throw new Error('pdftoppm produced no image');
  return join(dir, png);
}

async function resolveSpec(): Promise<LayoutSpec> {
  if (seed || !input) {
    if (!seed && !input) console.log('No reference given; seeding from LayoutSpec defaults (current design).');
    return LayoutSpec.parse({});
  }
  const abs = resolve(rootDir, input);
  if (!existsSync(abs)) throw new Error(`reference not found: ${abs}`);
  const image = extname(abs).toLowerCase() === '.pdf' ? pdfToPng(abs) : abs;
  console.log(`Analyzing ${image} with ${visionModel} (local Ollama)...`);
  const res = await analyzeReference({ imagePaths: [image], visionModel });
  if (!res.ok || !res.spec) throw new Error(res.error ?? 'analysis failed');
  return res.spec;
}

const spec = await resolveSpec();
const html = renderTemplateFromLayout(spec);
const dir = join(rootDir, 'config', 'templates');
mkdirSync(dir, { recursive: true });
const htmlPath = join(dir, `${name}.html`);
const jsonPath = join(dir, `${name}.layout.json`);
writeFileSync(htmlPath, html, 'utf-8');
writeFileSync(jsonPath, JSON.stringify(spec, null, 2), 'utf-8');
console.log(`\nWrote:\n  ${htmlPath}\n  ${jsonPath}`);
console.log(`\nSection order: ${spec.sectionOrder.join(' -> ')}`);
console.log(`Fonts: ${spec.fontFamily} @ ${spec.baseFontPt}pt | heading ${spec.headingColor} | accent ${spec.accentColor}`);
