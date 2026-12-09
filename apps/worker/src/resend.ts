// Redo an application whose submit attempt is VERIFIED as not sent: the post-click page never left the form (e.g. a
// human check stopped it) AND no confirmation email arrived. Marks its attempts `not_sent` (kept as history) and
// sends the application back to DOCS_READY, so the form is read and answered again with the current rules.
// Usage: npm run apply:resend -- --application <id> --reason "<evidence>"
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { and, eq, isNull, or } from 'drizzle-orm';
import { createDb, schema, transitionApplication, type Db } from '@career-ops/db';

export async function resendApplication(db: Db, applicationId: string, reason: string): Promise<void> {
  const [app] = await db.select().from(schema.applications).where(eq(schema.applications.id, applicationId));
  if (!app) throw new Error(`no application ${applicationId}`);
  if (app.status !== 'SUBMISSION_UNCONFIRMED') throw new Error(`application is ${app.status}; only SUBMISSION_UNCONFIRMED can be resent`);
  if (!reason.trim()) throw new Error('a --reason with the evidence that it was not sent is required');
  await db.transaction(async (tx) => {
    const a = schema.submissionAttempts;
    await tx
      .update(a)
      .set({ result: 'not_sent', evidence: { verifiedNotSent: reason } })
      .where(and(eq(a.applicationId, applicationId), or(isNull(a.result), eq(a.result, 'unconfirmed'), eq(a.result, 'blocked'))));
    await transitionApplication(tx, {
      applicationId, from: 'SUBMISSION_UNCONFIRMED', to: 'DOCS_READY', actor: 'human:resend',
      reasonDetail: `verified not sent: ${reason}`, summary: `Verified not sent (${reason}); redoing the application`,
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const arg = (k: string) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] ?? '' : '';
  };
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  try {
    await resendApplication(createDb(url), arg('--application'), arg('--reason'));
    console.log('sent back for a fresh fill and submit');
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
