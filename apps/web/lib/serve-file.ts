import 'server-only';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { contentTypeFor, resolveInside } from './guards.ts';
import { repoRoot } from './reports-fs.ts';

/** Serve `candidate` only if it resolves strictly inside <root>/<subdir> and has a whitelisted type. */
export async function serveInside(subdir: string[], candidate: string | null | undefined): Promise<Response> {
  if (!candidate) return new Response('Not found', { status: 404 });
  const root = repoRoot();
  const base = join(/*turbopackIgnore: true*/ root, ...subdir);
  const abs = resolveInside(base, candidate, root);
  const type = abs ? contentTypeFor(abs) : null;
  if (!abs || !type) return new Response('Forbidden', { status: 403 });
  try {
    const buf = await readFile(abs);
    return new Response(new Uint8Array(buf), {
      headers: {
        'content-type': type,
        'content-disposition': `inline; filename="${basename(abs).replace(/[^\w.-]/g, '_')}"`,
        'x-content-type-options': 'nosniff',
        // A PDF is rendered by the browser's built-in viewer; a default-src 'none' policy blocks that viewer in <iframe>/<object>.
        'content-security-policy': type === 'application/pdf' ? "object-src 'self'; frame-ancestors 'self'" : "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
        'cache-control': 'private, max-age=60',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}
