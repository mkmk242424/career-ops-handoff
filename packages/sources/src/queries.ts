/**
 * Query planner for the keyed aggregator sources (JSearch / Adzuna / Jooble). Pure.
 *
 * buildQueryList(): target roles (primary first) + portals.yml title_filter.positive, crossed with the configured
 * markets (Canada: Toronto/GTA + Canada remote; US: remote). The full list is stored in the source's config at seed
 * time. planDailyQueries() then slices a small deterministic window out of it per UTC day, rotating so the whole
 * list is covered within ceil(N / perDay) days (a week for N <= 42 at the default 6/day).
 */

export interface PlannedQuery {
  /** Role search terms, e.g. "Senior AI Software Engineer". */
  term: string;
  country: 'ca' | 'us';
  /** Place to search in; undefined for remote-only markets. */
  location?: string;
  remote: boolean;
}

export const DEFAULT_QUERIES_PER_DAY = 6;
const MAX_DERIVED_TERMS = 12;

export interface QueryPlanInput {
  /** config/profile.yml target_roles.primary, most important first. */
  primaryRoles: readonly string[];
  /** portals.yml title_filter.positive keywords (may be short like "LLM" or "AI"). */
  positiveTitles: readonly string[];
  /** AgentSettings.markets.countries (ISO alpha-2). */
  countries: readonly string[];
}

const ROLE_WORDS = /\b(engineer|developer|scientist|architect|manager|researcher|analyst|lead|specialist|consultant)\b/i;

/** Turn a title keyword into a searchable role phrase; non-ASCII (German etc.) and tiny tokens are dropped. */
export function termFromKeyword(kw: string): string | undefined {
  const t = kw.trim().replace(/\s+/g, ' ');
  if (!t || /[^\x20-\x7e]/.test(t)) return undefined;
  if (ROLE_WORDS.test(t) || t.split(' ').length >= 2) return t;
  if (t.length < 2) return undefined;
  return `${t} engineer`;
}

/** Search terms: primary roles first (verbatim), then derived keyword terms (deduped case-insensitively). */
export function buildTerms(primaryRoles: readonly string[], positiveTitles: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (t: string | undefined) => {
    const v = t?.trim();
    if (!v || seen.has(v.toLowerCase())) return;
    seen.add(v.toLowerCase());
    out.push(v);
  };
  for (const r of primaryRoles) push(r);
  let derived = 0;
  for (const kw of positiveTitles) {
    if (derived >= MAX_DERIVED_TERMS) break;
    const t = termFromKeyword(kw);
    if (!t || seen.has(t.toLowerCase())) continue;
    push(t);
    derived++;
  }
  return out;
}

export function buildQueryList(input: QueryPlanInput): PlannedQuery[] {
  const terms = buildTerms(input.primaryRoles, input.positiveTitles);
  const countries = new Set(input.countries.map((c) => c.toUpperCase()));
  const out: PlannedQuery[] = [];
  // term-major so the highest-priority roles are adjacent in the list and covered first within any window.
  for (const term of terms) {
    if (countries.has('CA')) {
      out.push({ term, country: 'ca', location: 'Toronto, Ontario', remote: false });
      out.push({ term, country: 'ca', remote: true });
    }
    if (countries.has('US')) out.push({ term, country: 'us', remote: true });
  }
  return out;
}

/** UTC day number since the epoch; the rotation key. */
export function dayNumber(now: Date): number {
  return Math.floor(now.getTime() / 86_400_000);
}

/**
 * The slice of `all` to run on `now`'s UTC day: `perDay` consecutive entries starting at (day * perDay) mod N, wrapping.
 * Deterministic for a given (list, day); consecutive days never overlap while N >= perDay.
 */
export function planDailyQueries<T>(all: readonly T[], now: Date, perDay: number = DEFAULT_QUERIES_PER_DAY): T[] {
  const n = all.length;
  if (n === 0 || perDay <= 0) return [];
  const count = Math.min(perDay, n);
  const start = (dayNumber(now) * count) % n;
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(all[(start + i) % n]!);
  return out;
}

/** Free-text query for engines that take one string (JSearch): "<term> in Toronto, Canada" / "<term> remote". */
export function queryText(q: PlannedQuery): string {
  if (q.location) return `${q.term} in ${q.location}${q.country === 'ca' ? ', Canada' : ''}`;
  return `${q.term} remote${q.country === 'ca' ? ' Canada' : ''}`;
}

/** Read a stored PlannedQuery[] from a source config (tolerates hand-edited rows); falls back to a default list. */
export function readPlannedQueries(config: Record<string, unknown>): PlannedQuery[] {
  const raw = Array.isArray(config.queries) ? config.queries : [];
  const out: PlannedQuery[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.term !== 'string' || !o.term.trim()) continue;
    const country = o.country === 'us' ? 'us' : 'ca';
    out.push({ term: o.term.trim(), country, location: typeof o.location === 'string' && o.location ? o.location : undefined, remote: o.remote === true || !o.location });
  }
  return out;
}

export function readQueriesPerDay(config: Record<string, unknown>): number {
  const v = Number(config.queriesPerDay);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_QUERIES_PER_DAY;
}
