// Server-side access to reports/*.md. Only plain basenames inside <root>/reports are ever read.
import 'server-only';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function repoRoot(): string {
  const env = process.env.CAREER_OPS_ROOT;
  if (env && existsSync(join(env, 'reports'))) return resolve(env);
  for (const c of [resolve(/*turbopackIgnore: true*/ process.cwd(), '../..'), resolve(/*turbopackIgnore: true*/ process.cwd())]) if (existsSync(join(c, 'reports'))) return c;
  return resolve(/*turbopackIgnore: true*/ process.cwd(), '../..');
}

/** Read the markdown report for a number; `hintPath` is evaluations.report_path (untrusted: only its basename is used). */
export function readReport(num: number, hintPath?: string | null): { file: string; text: string } | null {
  const dir = join(/*turbopackIgnore: true*/ repoRoot(), 'reports');
  const candidates: string[] = [];
  if (hintPath) candidates.push(basename(hintPath.replace(/\\/g, '/')));
  try {
    const prefix = `${String(num).padStart(3, '0')}-`;
    for (const f of readdirSync(dir)) if (f.startsWith(prefix) && f.endsWith('.md')) candidates.push(f);
  } catch {
    return null;
  }
  for (const f of candidates) {
    if (!/^[\w.-]+\.md$/.test(f)) continue;
    const p = join(dir, f);
    try {
      return { file: f, text: readFileSync(p, 'utf-8') };
    } catch {
      /* try next */
    }
  }
  return null;
}
