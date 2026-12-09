import { eq } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { db } from '@/lib/db';
import { isSha256 } from '@/lib/guards';
import { serveInside } from '@/lib/serve-file';

export const dynamic = 'force-dynamic';

/** Serves an artifact (screenshot/pdf) by sha256, only from <root>/data/artifacts/. */
export async function GET(_req: Request, ctx: { params: Promise<{ sha: string }> }) {
  const { sha } = await ctx.params;
  if (!isSha256(sha)) return new Response('Bad sha', { status: 400 });
  const [a] = await db().select({ path: schema.artifacts.path }).from(schema.artifacts).where(eq(schema.artifacts.sha256, sha));
  if (!a) return new Response('Not found', { status: 404 });
  return serveInside(['data', 'artifacts'], a.path);
}
