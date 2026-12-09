import { sql } from 'drizzle-orm';
import type { EventInput } from '@career-ops/core';
import type { Db } from './client.ts';
import { agentEvents } from './schema.ts';

/**
 * Append an audit event and NOTIFY listeners on channel `agent_events` (payload = row id).
 * With `idempotencyKey`, re-emitting the same (action, key) is a no-op and returns null.
 * Inside a transaction the NOTIFY is delivered on commit.
 */
export async function emitEvent(db: Db, input: EventInput): Promise<number | null> {
  const rows = await db
    .insert(agentEvents)
    .values({
      runId: input.runId ?? null,
      jobId: input.jobId ?? null,
      applicationId: input.applicationId ?? null,
      actor: input.actor,
      action: input.action,
      result: input.result,
      summary: input.summary,
      evidence: input.evidence ?? {},
      idempotencyKey: input.idempotencyKey ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: agentEvents.id });
  const id = rows[0]?.id ?? null;
  if (id !== null) await db.execute(sql`SELECT pg_notify('agent_events', ${String(id)})`);
  return id;
}
