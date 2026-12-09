import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { canTransitionJob, type JobStatus } from '@career-ops/core';
import { schema, transitionJob } from '@career-ops/db';
import type { TickStage } from '../stage.ts';

const { jobs, jobSources, agentEvents } = schema;

/** Pipeline statuses where a job is still "live" and may be withdrawn by the employer. */
const ACTIVE: JobStatus[] = (['DISCOVERED', 'NORMALIZED', 'VERIFIED', 'TRIAGED', 'EVALUATED', 'SHORTLISTED'] as const).filter((s) =>
  canTransitionJob(s, 'EXPIRED'),
);

/**
 * Expiry rule (API/feed sources only): a job is EXPIRED, reason NOT_SEEN_IN_FEED, when it is missing
 * from TWO consecutive successful scans of its source. Formally, with S1 = start of the latest
 * successful scan and S0 = start of the one before it, a job in an active status whose last_seen_at < S0
 * was absent from both S0's and S1's listing (every listed job gets last_seen_at >= its scan's start).
 *
 * Safety: if the latest scan listed zero jobs we do nothing (an empty/glitched feed must not mass-expire
 * the board). Idempotent and stateless: it derives S0/S1 from SOURCE_SCANNED events, so running it every
 * tick (or after a crash) is harmless. Within a run only sources scanned in that run are considered.
 */
export function createExpireStage(): TickStage {
  return {
    name: 'expire',
    enabled: (s) => s.stages.discovery,
    async tick(ctx) {
      let expired = 0;
      const sources = await ctx.db.select({ id: jobSources.id }).from(jobSources).where(eq(jobSources.enabled, true));
      for (const { id } of sources) {
        if (ctx.signal.aborted) break;
        const scans = await ctx.db
          .select({ runId: agentEvents.runId, evidence: agentEvents.evidence })
          .from(agentEvents)
          .where(
            and(
              eq(agentEvents.action, 'SOURCE_SCANNED'),
              eq(agentEvents.result, 'ok'),
              sql`${agentEvents.evidence} ->> 'sourceId' = ${id}`,
            ),
          )
          .orderBy(desc(agentEvents.id))
          .limit(2);
        if (scans.length < 2) continue;
        const [latest, previous] = scans as [(typeof scans)[number], (typeof scans)[number]];
        if (ctx.runId && latest.runId !== ctx.runId) continue; // not scanned this run
        if (Number(latest.evidence.total ?? 0) === 0) continue;
        const prevStart = new Date(String(previous.evidence.scanStartedAt));
        if (Number.isNaN(prevStart.getTime())) continue;

        const stale = await ctx.db
          .select({ id: jobs.id, status: jobs.status, title: jobs.title })
          .from(jobs)
          .where(and(eq(jobs.sourceId, id), inArray(jobs.status, ACTIVE), lt(jobs.lastSeenAt, prevStart)));
        for (const j of stale) {
          try {
            await transitionJob(ctx.db, {
              jobId: j.id,
              from: j.status,
              to: 'EXPIRED',
              actor: 'stage:expire',
              runId: ctx.runId,
              reasonCode: 'NOT_SEEN_IN_FEED',
              reasonDetail: `missing from the last two scans of ${id}`,
              summary: `Expired: ${j.title} no longer listed`,
              action: 'JOB_EXPIRED',
            });
            expired++;
          } catch (err) {
            if (!(err instanceof Error) || err.name !== 'ConcurrentTransitionError') throw err;
          }
        }
      }
      return { counters: { jobs_expired: expired } };
    },
  };
}

export const expireStage: TickStage = createExpireStage();
