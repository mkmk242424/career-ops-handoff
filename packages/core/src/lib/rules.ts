import type { ReasonCode } from '../job.ts';
import type { AgentSettings } from '../settings.ts';
import { inferCountries } from './normalize.ts';
import { matchTitleFilter, type TitleFilter } from './titleFilter.ts';

/** Structural subset of a job row (DB `jobs` row or CanonicalJob) used by deterministic rules. */
export interface RuleJob {
  title: string;
  country?: string | null;
  /** Raw location strings; used when `country` is unknown (e.g. postings spanning several countries). */
  locations?: readonly string[] | null;
  /** Posting text; used to tell whether a fallback-market role accepts candidates in Canada. */
  descriptionText?: string | null;
  remotePolicy?: string | null;
  employmentType?: string | null;
  salaryMin?: number | null;
  salaryMax?: number | null;
  postedAt?: Date | string | null;
  firstSeenAt?: Date | string | null;
}

export interface RuleOptions {
  settings: Pick<AgentSettings, 'markets'> & Partial<Pick<AgentSettings, 'maxJobAgeDays'>>;
  now?: Date;
  titleFilter: TitleFilter;
  /** Case-insensitive phrases that must not appear in the title. */
  dealBreakers?: readonly string[];
  /** Annual floor in USD-equivalent units of the job's own salary figures; absent → rule skipped. */
  minSalaryUsd?: number;
}

export interface RuleHit {
  code: ReasonCode;
  detail: string;
}

export interface RuleResult {
  pass: boolean;
  hits: RuleHit[];
  /** Non-blocking observations (e.g. data was missing, so a rule was skipped). */
  notes: string[];
}

const REJECTED_EMPLOYMENT = new Set(['internship', 'temporary', 'part_time']);

/**
 * Pure deterministic pre-filter. Missing data NEVER rejects: unknown country / employment type /
 * salary pass with a note. Pass = no hits.
 */
export function applyRules(job: RuleJob, opts: RuleOptions): RuleResult {
  const hits: RuleHit[] = [];
  const notes: string[] = [];
  const { markets } = opts.settings;

  // 1. Title filter
  const tf = matchTitleFilter(job.title, opts.titleFilter);
  if (!tf.pass && tf.code) {
    hits.push({
      code: tf.code,
      detail: tf.code === 'TITLE_NEGATIVE' ? `title "${job.title}" matches negative keyword(s): ${tf.matched.join(', ')}` : `title "${job.title}" matches no positive keyword`,
    });
  }

  // 2. Market. Countries in remoteOnlyCountries count only for remote roles (non-remote there = mismatch).
  const country = job.country?.trim().toUpperCase() || undefined;
  const remote = job.remotePolicy === 'remote';
  const allowed = markets.countries.map((c) => c.toUpperCase());
  const remoteOnly = (markets.remoteOnlyCountries ?? []).map((c) => c.toUpperCase());
  const allowedHere = remote ? allowed : allowed.filter((c) => !remoteOnly.includes(c));
  if (country) {
    if (!allowedHere.includes(country) && !(remote && markets.allowRemoteGlobal)) {
      const why = allowed.includes(country) ? ' (only remote roles qualify there)' : remote ? ' (remote, but global remote not allowed)' : '';
      hits.push({ code: 'MARKET_MISMATCH', detail: `country ${country} is not in markets [${allowed.join(', ')}]${why}` });
    }
  } else if (remote && markets.allowRemoteGlobal) {
    // remote with no country: acceptable by policy
  } else if (job.locations?.length) {
    // Several locations (or none resolvable as one country): reject only when EVERY location
    // resolved to a country and none of them qualifies. Any unresolved location passes.
    const { countries, unresolved } = inferCountries(job.locations);
    if (unresolved === 0 && countries.size > 0 && ![...countries].some((c) => allowedHere.includes(c))) {
      hits.push({ code: 'MARKET_MISMATCH', detail: `locations ${[...countries].sort().join(', ')} are not in markets [${allowedHere.join(', ')}]` });
    } else {
      notes.push('country unknown: market check skipped');
    }
  } else {
    notes.push('country unknown: market check skipped');
  }

  // 2b. Fallback market (e.g. US remote): only when the posting is open to candidates in Canada.
  if (!hits.some((h) => h.code === 'MARKET_MISMATCH') && isFallbackJob(job, markets) && !openToCanada(job)) {
    hits.push({ code: 'MARKET_MISMATCH', detail: `${fallbackCountriesOf(job, markets).join('/')} role that does not say it accepts candidates in Canada` });
  }

  // 3. Remote policy
  const policy = job.remotePolicy || 'unknown';
  if (!markets.remotePolicies.includes(policy as (typeof markets.remotePolicies)[number])) {
    hits.push({ code: 'REMOTE_POLICY_MISMATCH', detail: `remote policy "${policy}" is not in [${markets.remotePolicies.join(', ')}]` });
  }

  // 4. Employment type
  const et = job.employmentType || 'unknown';
  if (REJECTED_EMPLOYMENT.has(et)) {
    hits.push({ code: 'EMPLOYMENT_TYPE_MISMATCH', detail: `employment type "${et}" is not a full-time/contract role` });
  } else if (et === 'unknown') {
    notes.push('employment type unknown: check skipped');
  }

  // 5. Salary floor (only when a ceiling is known AND a floor is configured)
  if (opts.minSalaryUsd !== undefined) {
    if (job.salaryMax === null || job.salaryMax === undefined) {
      notes.push('salary unknown: floor check skipped');
    } else if (job.salaryMax < opts.minSalaryUsd) {
      hits.push({ code: 'BELOW_SALARY_FLOOR', detail: `max salary ${job.salaryMax} is below the floor ${opts.minSalaryUsd}` });
    }
  }

  // 6. Deal breakers (title only)
  const lowerTitle = job.title.toLowerCase();
  const found = (opts.dealBreakers ?? []).map((p) => p.trim()).filter((p) => p.length > 0 && lowerTitle.includes(p.toLowerCase()));
  if (found.length > 0) hits.push({ code: 'DEAL_BREAKER', detail: `title contains deal-breaker phrase(s): ${found.join(', ')}` });

  // 7. Freshness
  const age = jobAgeDays(job, opts.now ?? new Date());
  const maxAge = opts.settings.maxJobAgeDays ?? 0;
  if (maxAge > 0 && age !== null && age > maxAge) {
    hits.push({ code: 'JOB_TOO_OLD', detail: `posted ${age.toFixed(1)} days ago (limit ${maxAge})` });
  }

  return { pass: hits.length === 0, hits, notes };
}

type Markets = AgentSettings['markets'];

/** The job's fallback-market countries: its country, or (no country) its locations when they all resolve to fallback ones. */
function fallbackCountriesOf(job: Pick<RuleJob, 'country' | 'locations'>, markets: Pick<Markets, 'fallbackCountries'>): string[] {
  const fallback = (markets.fallbackCountries ?? []).map((c) => c.toUpperCase());
  if (fallback.length === 0) return [];
  const country = job.country?.trim().toUpperCase();
  if (country) return fallback.includes(country) ? [country] : [];
  if (!job.locations?.length) return [];
  const { countries, unresolved } = inferCountries(job.locations);
  if (unresolved > 0 || countries.size === 0) return [];
  const all = [...countries];
  return all.every((c) => fallback.includes(c)) ? all.sort() : [];
}

/** True for a role in a last-resort market (settings.markets.fallbackCountries), e.g. a US remote role. */
export function isFallbackJob(job: Pick<RuleJob, 'country' | 'locations'>, markets: Pick<Markets, 'fallbackCountries'>): boolean {
  return fallbackCountriesOf(job, markets).length > 0;
}

const CANADA = /\bcanad(a|ian|ians)\b|\b(ontario|toronto|british columbia|vancouver|quebec|montreal|alberta|calgary)\b/i;
const US_ONLY = /\b(must|need to|required to|should)\s+(be\s+)?(reside|residing|live|living|located|based)\s+(with)?in\s+the\s+(u\.?s\.?a?|united states)\b|\b(u\.?s\.?|united states)[- ]only\b|\bnot (open|available) to (candidates|applicants) (outside|in) canada\b/i;

/** The posting says candidates in Canada can apply (a Canadian location, or Canada named in the text) and does not limit it to the US. */
export function openToCanada(job: Pick<RuleJob, 'locations' | 'descriptionText'>): boolean {
  const text = job.descriptionText ?? '';
  if (US_ONLY.test(text)) return false;
  return (job.locations ?? []).some((l) => CANADA.test(l)) || CANADA.test(text);
}

/** Days since the job was posted, or (no posting date) since it was first seen. null = neither known. */
export function jobAgeDays(job: Pick<RuleJob, 'postedAt' | 'firstSeenAt'>, now: Date = new Date()): number | null {
  const at = job.postedAt ?? job.firstSeenAt ?? null;
  if (!at) return null;
  const t = new Date(at).getTime();
  return Number.isNaN(t) ? null : Math.max(0, (now.getTime() - t) / 86_400_000);
}

/** True when the job is older than settings.maxJobAgeDays (0 = no limit). */
export function isJobTooOld(job: Pick<RuleJob, 'postedAt' | 'firstSeenAt'>, maxJobAgeDays: number, now: Date = new Date()): boolean {
  const age = jobAgeDays(job, now);
  return maxJobAgeDays > 0 && age !== null && age > maxJobAgeDays;
}
