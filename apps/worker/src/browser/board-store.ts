// DB-backed budget store for the in-platform apply adapters (LinkedIn Easy Apply / Indeed Apply / ZipRecruiter 1-Click).
// Each board's job_sources row (linkedin:main, ...) holds its sign-in flag (session_ok, set by npm run connect), guard
// counters (config.guard), the per-day submission counter (config.applyCounter) and a challenge pause (blocked_until).
// The daily cap comes from Settings. Writes use jsonb_set so concurrent config edits stay intact.
import { asc, desc, eq, sql } from 'drizzle-orm';
import { configureBoardApply, type BoardKind, type BoardStore } from '@career-ops/apply';
import { PLATFORM_LABEL, readGuardState } from '@career-ops/sources';
import { createHumanTask, getSettings, schema, type Db } from '@career-ops/db';

const { jobSources } = schema;

async function sourceRow(db: Db, kind: BoardKind) {
  const [r] = await db.select().from(jobSources).where(eq(jobSources.kind, kind)).orderBy(desc(jobSources.enabled), asc(jobSources.id)).limit(1);
  return r ?? null;
}

export function createDbBoardStore(db: Db): BoardStore {
  return {
    async read(kind, seed) {
      const r = await sourceRow(db, kind);
      const st = r ? { config: r.config, blockedUntil: r.blockedUntil ?? null } : { config: seed, blockedUntil: null };
      // The daily in-platform apply cap is a dashboard setting (submissions.boardAppliesPerDay), not per-row config.
      const cap = (await getSettings(db)).submissions.boardAppliesPerDay;
      const limits = { ...((st.config.limits as Record<string, unknown> | undefined) ?? {}), applyPerDay: cap };
      return { ...st, config: { ...st.config, limits } };
    },

    async bump(kind, d) {
      const r = await sourceRow(db, kind);
      if (!r) return;
      if (d.loads || d.views) {
        const g = readGuardState(r.config, d.day);
        g.loads += d.loads ?? 0;
        g.views += d.views ?? 0;
        await db.update(jobSources).set({ config: sql`jsonb_set(${jobSources.config}, '{guard}', ${JSON.stringify(g)}::jsonb)` }).where(eq(jobSources.id, r.id));
      }
      if (d.applies) {
        const c = r.config.applyCounter as { day?: unknown; count?: unknown } | undefined;
        const prior = c && c.day === d.day && typeof c.count === 'number' ? c.count : 0;
        const next = { day: d.day, count: prior + d.applies };
        await db.update(jobSources).set({ config: sql`jsonb_set(${jobSources.config}, '{applyCounter}', ${JSON.stringify(next)}::jsonb)` }).where(eq(jobSources.id, r.id));
      }
    },

    async challenge(kind, c, until) {
      const r = await sourceRow(db, kind);
      if (!r) return;
      const label = PLATFORM_LABEL[kind];
      const last = { at: new Date().toISOString(), kind: c.kind, detail: c.detail, url: c.url };
      const g = { ...readGuardState(r.config, (r.config.guard as { day?: string } | undefined)?.day ?? ''), lastChallenge: last };
      await db
        .update(jobSources)
        .set({ blockedUntil: until, lastError: `${c.kind}: ${c.detail}`, config: sql`jsonb_set(${jobSources.config}, '{guard}', ${JSON.stringify(g)}::jsonb)` })
        .where(eq(jobSources.id, r.id));
      await createHumanTask(db, {
        type: 'SOURCE_BLOCKED',
        title: `${label} needs you to sign in / verify`,
        reason: `${c.kind}: ${c.detail}. Applying on ${label} (and searching it) is paused until ${until.toISOString()}. Sign in / complete the verification yourself, then run: npm run connect -- ${kind}`,
        links: [{ label: 'Sources', href: '/sources' }],
        dedupeKey: `board-challenge:${r.id}`,
      });
    },
  };
}

let boundTo: Db | null = null;

/** Point the in-platform apply adapters at the DB (idempotent). Called wherever a stage holds a Db before using them. */
export function bindBoardBudget(db: Db): void {
  if (boundTo === db) return;
  boundTo = db;
  configureBoardApply({ store: createDbBoardStore(db), requireSession: true });
}
