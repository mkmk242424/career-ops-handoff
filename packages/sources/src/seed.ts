import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { defaultSettings, detectAts, loadPortals, loadProfile } from '@career-ops/core';
import { getSettings, schema, type Db } from '@career-ops/db';
import { sql } from 'drizzle-orm';
import { getSource } from './registry.ts';
import { ADZUNA_TOS_NOTE } from './adzuna.ts';
import { HN_TOS_NOTE } from './hn.ts';
import { JOOBLE_TOS_NOTE } from './jooble.ts';
import { DEFAULT_QUOTAS } from './common.ts';
import { DEFAULT_QUERIES_PER_DAY, buildQueryList } from './queries.ts';
import { BOARD_TOS_NOTE, DEFAULT_LIMITS, PLATFORM_LABEL, type BoardPlatform } from './boards/index.ts';
import { REMOTIVE_TOS_NOTE, remotiveMinIntervalMs } from './remotive.ts';
import { WWR_TOS_NOTE } from './weworkremotely.ts';

const NOT_IMPLEMENTED = 'adapter not yet implemented';

export interface SeedResult {
  total: number;
  enabled: number;
  disabled: number;
}

/** Upsert job_sources from portals.yml. Idempotent; refreshes name/config/kind, and enabled/tos_note
 *  only as portals dictates (a user toggling a source off in the dashboard is preserved unless the
 *  adapter status changed: we never re-enable what portals disables, and never enable without adapter). */
export async function seedSourcesFromPortals(db: Db, rootDir: string): Promise<SeedResult> {
  const portals = loadPortals(rootDir);
  const rows: (typeof schema.jobSources.$inferInsert)[] = [];
  const seen = new Set<string>();
  for (const c of portals.trackedCompanies) {
    const ats = detectAts(c.careersUrl, c.api);
    if (ats.kind === 'other' || !ats.slug) continue;
    const id = `${ats.kind}:${ats.slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const implemented = !!getSource(ats.kind);
    rows.push({
      id,
      kind: ats.kind,
      name: c.name,
      config: { slug: ats.slug, company: c.name },
      enabled: implemented && c.enabled,
      tosNote: implemented ? null : NOT_IMPLEMENTED,
    });
  }
  for (const row of rows) {
    await db
      .insert(schema.jobSources)
      .values(row)
      .onConflictDoUpdate({
        target: schema.jobSources.id,
        // `enabled` is owned by the dashboard after first seed and is NOT overwritten, with one exception: a row
        // still carrying the old "adapter not yet implemented" marker was disabled by the seeder itself (never by
        // the user), so it is enabled now that its adapter exists (and portals.yml has it enabled).
        set: {
          kind: row.kind,
          name: row.name,
          config: row.config,
          tosNote: row.tosNote ?? null,
          enabled: sql`case when ${schema.jobSources.tosNote} = ${NOT_IMPLEMENTED} then ${row.enabled ?? false} else ${schema.jobSources.enabled} end`,
        },
      });
  }

  // Aggregator boards: created once; afterwards only their search queries are refreshed from the profile
  // (the dashboard / user owns the rest of their config and the enabled flag).
  // Searches cover the configured markets except the last-resort ones (company boards still surface those roles).
  const { markets } = await getSettings(db);
  const searched = markets.countries.filter((c) => !(markets.fallbackCountries ?? []).includes(c));
  const aggregators = aggregatorRows(portals.titleFilter.positive, primaryRoles(rootDir), searchTerms(rootDir), searched);
  for (const row of aggregators) {
    const cfg = row.config as Record<string, unknown>;
    const refresh = Array.isArray(cfg.queries) ? { queries: cfg.queries } : null;
    const q = db.insert(schema.jobSources).values(row);
    if (refresh) {
      await q.onConflictDoUpdate({ target: schema.jobSources.id, set: { config: sql`${schema.jobSources.config} || ${JSON.stringify(refresh)}::jsonb` } });
    } else {
      await q.onConflictDoNothing();
    }
  }
  const all = [...rows, ...aggregators];
  return { total: all.length, enabled: all.filter((r) => r.enabled).length, disabled: all.filter((r) => !r.enabled).length };
}

/** Search terms for Remotive: the first few positive title keywords (>= 3 chars; "AI"/"ML" are too noisy to search). */
export function remotiveQueries(positive: readonly string[]): string[] {
  const q = positive.map((t) => t.trim()).filter((t) => t.length >= 3).slice(0, 5);
  return q.length ? q : ['ai engineer'];
}

/** config/profile.yml target_roles.primary (empty when the profile is missing or has none). */
export function primaryRoles(rootDir: string): string[] {
  try {
    const primary = (loadProfile(rootDir).target_roles as { primary?: unknown } | undefined)?.primary;
    return Array.isArray(primary) ? primary.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch {
    return [];
  }
}

/** config/profile.yml target_roles.search_terms: the exact search phrases to run (overrides derived terms). */
export function searchTerms(rootDir: string): string[] {
  try {
    const terms = (loadProfile(rootDir).target_roles as { search_terms?: unknown } | undefined)?.search_terms;
    return Array.isArray(terms) ? terms.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch {
    return [];
  }
}

export function aggregatorRows(
  positive: readonly string[],
  primary: readonly string[] = [],
  terms: readonly string[] = [],
  countries: readonly string[] = defaultSettings().markets.countries,
): (typeof schema.jobSources.$inferInsert)[] {
  const queries = remotiveQueries(terms.length > 0 ? terms : positive);
  // Keyed search aggregators share one planned query list (roles x markets); each rotates a daily window through it.
  // Explicit search_terms are used verbatim; otherwise primary roles + terms derived from the title keywords.
  const planned =
    terms.length > 0
      ? buildQueryList({ primaryRoles: terms, positiveTitles: [], countries })
      : buildQueryList({ primaryRoles: primary.length > 0 || positive.length > 0 ? primary : ['AI Engineer'], positiveTitles: positive, countries });
  const boardRows: (typeof schema.jobSources.$inferInsert)[] = (['linkedin', 'indeed', 'ziprecruiter'] as BoardPlatform[]).map((p) => ({
    id: `${p}:main`,
    kind: p,
    name: `${PLATFORM_LABEL[p]} (logged in)`,
    // Disabled until `npm run connect -- <platform>` records session_ok (which also enables it). limits are editable here.
    config: { queries: planned, limits: { ...DEFAULT_LIMITS[p] }, session_ok: false, minIntervalMs: 4 * 60 * 60 * 1000 },
    enabled: false,
    tosNote: BOARD_TOS_NOTE,
  }));
  return [
    ...boardRows,
    {
      id: 'remotive:main',
      kind: 'remotive',
      name: 'Remotive',
      // ToS: <= 4 requests/day in total. One scan = one request per query, so scans are spaced 6h x queries apart
      // (enforced by the discovery stage from `minIntervalMs` and job_sources.last_success_at).
      config: { queries, minIntervalMs: remotiveMinIntervalMs(queries.length) },
      enabled: true,
      tosNote: REMOTIVE_TOS_NOTE,
    },
    {
      id: 'weworkremotely:programming',
      kind: 'weworkremotely',
      name: 'We Work Remotely (programming)',
      config: { categories: ['remote-programming-jobs'], minIntervalMs: 60 * 60 * 1000 },
      enabled: true,
      tosNote: WWR_TOS_NOTE,
    },
    {
      id: 'jsearch:main',
      kind: 'jsearch',
      name: 'JSearch (Google for Jobs)',
      // Needs JSEARCH_API_KEY; a no-op without it. Free tier ~200 requests/month -> <= 6/day.
      config: { queries: planned, queriesPerDay: DEFAULT_QUERIES_PER_DAY, ...DEFAULT_QUOTAS.jsearch },
      enabled: true,
      tosNote: 'Data via JSearch / Google for Jobs (RapidAPI)',
    },
    {
      id: 'adzuna:main',
      kind: 'adzuna',
      name: 'Adzuna',
      config: { queries: planned, queriesPerDay: DEFAULT_QUERIES_PER_DAY, ...DEFAULT_QUOTAS.adzuna },
      enabled: true,
      tosNote: ADZUNA_TOS_NOTE,
    },
    {
      id: 'jooble:main',
      kind: 'jooble',
      name: 'Jooble',
      config: { queries: planned, queriesPerDay: DEFAULT_QUERIES_PER_DAY, ...DEFAULT_QUOTAS.jooble },
      enabled: true,
      tosNote: JOOBLE_TOS_NOTE,
    },
    {
      id: 'hn:whoishiring',
      kind: 'hn_whoishiring',
      name: 'Hacker News: Who is hiring?',
      config: { minIntervalMs: 60 * 60 * 1000 },
      enabled: true,
      tosNote: HN_TOS_NOTE,
    },
  ];
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const { createDb } = await import('@career-ops/db');
  const db = createDb(url);
  const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  try {
    const r = await seedSourcesFromPortals(db, rootDir);
    console.log(JSON.stringify(r));
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
