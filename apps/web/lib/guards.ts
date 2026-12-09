// Pure path / id guards for the file-serving routes. No server-only imports (unit-testable).
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const isSha256 = (s: string): boolean => SHA256_RE.test(s);

/**
 * Resolve `candidate` (absolute, or relative to `root`) and return the absolute path only when it is
 * strictly inside `baseDir`. Returns null on traversal, NUL bytes or anything outside.
 */
export function resolveInside(baseDir: string, candidate: string, root: string = baseDir): string | null {
  if (!candidate || candidate.includes('\0')) return null;
  const base = resolve(baseDir);
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const rel = relative(base, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) return null;
  return abs;
}

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
/** Only these extensions are ever served; everything else is refused (no html => no script execution). */
export function contentTypeFor(path: string): string | null {
  const m = /\.[a-z0-9]+$/i.exec(path);
  return m ? (TYPES[m[0].toLowerCase()] ?? null) : null;
}
