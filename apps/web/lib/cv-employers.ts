import 'server-only';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '@/lib/reports-fs';

/** Employer names from cv.md's Professional Experience ("### Org -- Location"), newest first. */
export function cvEmployers(): string[] {
  const p = join(/*turbopackIgnore: true*/ repoRoot(), 'cv.md');
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, 'utf-8').replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inExp = false;
  for (const l of lines) {
    if (/^##\s/.test(l)) inExp = /experience/i.test(l);
    else if (inExp && /^###\s/.test(l)) out.push(l.replace(/^###\s+/, '').split(' -- ')[0]!.trim());
  }
  return out;
}
