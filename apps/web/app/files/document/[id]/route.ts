import { eq } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { db } from '@/lib/db';
import { isUuidLike } from '@/lib/utils';
import { serveInside } from '@/lib/serve-file';

export const dynamic = 'force-dynamic';

/** Serves a generated document by documents.id, only from <root>/output/. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!isUuidLike(id)) return new Response('Bad id', { status: 400 });
  const [doc] = await db().select({ path: schema.documents.path }).from(schema.documents).where(eq(schema.documents.id, id));
  if (!doc) return new Response('Not found', { status: 404 });
  return serveInside(['output'], doc.path);
}
