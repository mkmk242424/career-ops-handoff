// Task cleanup (tick): close "apply manually" tasks left open for more than two weeks, so the "Needs you" list only
// holds things that are still worth doing.
import { sql } from 'drizzle-orm';
import type { StageContext, TickStage } from '../stage.ts';

const STALE_DAYS = 14;

export const taskCleanupStage: TickStage = {
  name: 'task-cleanup',
  enabled: () => true,
  async tick(ctx: StageContext): Promise<{ counters?: Record<string, number> }> {
    const res = await ctx.db.execute(sql`
      update human_tasks t set status = 'skipped', resolved_at = now(), resolved_by = 'stage:task-cleanup',
        resolution = ${JSON.stringify({ reason: `open for more than ${STALE_DAYS} days` })}::jsonb
      where t.status = 'open' and t.type = 'APPLY_MANUALLY' and t.created_at < now() - make_interval(days => ${STALE_DAYS})
    `);
    const n = (res as { rowCount?: number }).rowCount ?? 0;
    return { counters: { closed: n } };
  },
};
