#!/usr/bin/env node
// Benchmark local Ollama models on the REAL resume-tailoring task, to pick the writing model for
// your hardware. NOT a pipeline dependency and NOT run automatically — run it once when the GPU is
// free, then set models.documents.ollama.model to the winner.
//
//   npm run bench-resume -- [--models mistral:7b,qwen2.5vl:7b] [--jd path/to/jd.txt]
//
// For each model it runs one tailor call through the actual prompt + TailorPlan schema and records:
// latency, structured-output validity, output tokens, tokens/sec, and resident VRAM (ollama /api/ps).
// Results are written to data/benchmarks/<timestamp>.json with a recommendation.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ollamaChat } from '@career-ops/llm';
import { loadFacts } from '@career-ops/core';
import { parseCv } from '../apps/worker/src/documents/cvParse.ts';
import { buildTailorPrompt, buildTailorUser, TailorPlan } from '../apps/worker/src/prompts/tailor.ts';
import type { EvalDigest } from '../apps/worker/src/documents/shared.ts';

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const models = (flag('--models') ?? 'mistral:7b,qwen2.5vl:7b').split(',').map((s) => s.trim()).filter(Boolean);
const endpoint = flag('--endpoint') ?? process.env.OLLAMA_HOST ?? 'http://localhost:11434';
const rootDir = process.cwd();

const DEFAULT_JD = `Senior AI Engineer. Build production LLM and RAG systems in Python and TypeScript. Own
evaluation pipelines and agentic workflows. Strong SQL and cloud (Azure/AWS) experience required.`;

const cvText = readFileSync(join(rootDir, 'cv.md'), 'utf-8').replace(/\r\n/g, '\n');
const cv = parseCv(cvText);
const facts = loadFacts(rootDir);
const jd = flag('--jd') && existsSync(flag('--jd')!) ? readFileSync(flag('--jd')!, 'utf-8') : DEFAULT_JD;
const emptyEv: EvalDigest = { keywords: [], cvChanges: [], tldr: '', matches: [], stories: [] };
const prompt = buildTailorPrompt(cv, facts);
const user = buildTailorUser({ title: 'Senior AI Engineer', company: 'Acme', descriptionText: jd }, emptyEv);

async function vramBytes(model: string): Promise<number> {
  try {
    const res = await fetch(`${endpoint.replace(/\/$/, '')}/api/ps`);
    const json = (await res.json()) as { models?: Array<{ model?: string; name?: string; size_vram?: number }> };
    return json.models?.find((m) => m.model === model || m.name === model)?.size_vram ?? 0;
  } catch {
    return 0;
  }
}

interface Row { model: string; ok: boolean; latencyMs: number; outputTokens: number; tokensPerSec: number; vramBytes: number; bullets: number; error?: string }

const rows: Row[] = [];
for (const model of models) {
  process.stdout.write(`\nBenchmarking ${model} ... `);
  const started = Date.now();
  const res = await ollamaChat({ endpoint, timeoutMs: 300_000 }, { model, system: prompt.system, user, schema: TailorPlan });
  const latencyMs = Date.now() - started;
  const vram = await vramBytes(model);
  if (res.ok) {
    const out = res.usage.outputTokens;
    rows.push({ model, ok: true, latencyMs, outputTokens: out, tokensPerSec: out > 0 ? +(out / (latencyMs / 1000)).toFixed(1) : 0, vramBytes: vram, bullets: res.value.selectedBullets.length });
    console.log(`ok (${latencyMs}ms, ${out} tok, ${(vram / 1e9).toFixed(1)}GB VRAM)`);
  } else {
    rows.push({ model, ok: false, latencyMs, outputTokens: 0, tokensPerSec: 0, vramBytes: vram, bullets: 0, error: JSON.stringify(res.error) });
    console.log(`FAILED: ${JSON.stringify(res.error)}`);
  }
}

// Recommend the fastest model that produced valid structured output.
const valid = rows.filter((r) => r.ok).sort((a, b) => b.tokensPerSec - a.tokensPerSec);
const recommended = valid[0]?.model ?? null;

const outDir = join(rootDir, 'data', 'benchmarks');
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), endpoint, recommended, rows }, null, 2), 'utf-8');

console.log('\n' + '─'.repeat(60));
for (const r of rows) console.log(`${r.ok ? '✓' : '✗'} ${r.model.padEnd(20)} ${r.ok ? `${r.tokensPerSec} tok/s, ${(r.vramBytes / 1e9).toFixed(1)}GB` : r.error}`);
console.log('─'.repeat(60));
console.log(recommended ? `\nRecommended writing model: ${recommended}\n  → set models.documents.ollama.model = "${recommended}"` : '\nNo model produced valid output. Check Ollama and the installed models.');
console.log(`\nFull results: ${file}`);
