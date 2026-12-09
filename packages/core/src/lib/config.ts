import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ── portals.yml ─────────────────────────────────────────────────────────────

const RawPortals = z.looseObject({
  title_filter: z
    .looseObject({
      positive: z.array(z.string()).default([]),
      negative: z.array(z.string()).default([]),
      seniority_boost: z.array(z.string()).default([]),
      required: z.array(z.string()).default([]),
    })
    .default({ positive: [], negative: [], seniority_boost: [], required: [] }),
  tracked_companies: z
    .array(
      z.looseObject({
        name: z.string().min(1),
        careers_url: z.string().default(''),
        api: z.string().optional(),
        scan_method: z.string().optional(),
        scan_query: z.string().optional(),
        notes: z.string().optional(),
        enabled: z.boolean().default(true),
      }),
    )
    .default([]),
  search_queries: z
    .array(
      z.looseObject({
        name: z.string(),
        query: z.string(),
        enabled: z.boolean().default(true),
      }),
    )
    .default([]),
});

export interface TrackedCompany {
  name: string;
  careersUrl: string;
  api?: string;
  scanMethod?: string;
  scanQuery?: string;
  notes?: string;
  enabled: boolean;
}

export interface SearchQuery {
  name: string;
  query: string;
  enabled: boolean;
}

export interface Portals {
  titleFilter: { positive: string[]; negative: string[]; seniorityBoost: string[]; required: string[] };
  trackedCompanies: TrackedCompany[];
  searchQueries: SearchQuery[];
  /** Which file was read (relative to rootDir). */
  source: 'portals.yml' | 'templates/portals.example.yml';
}

export function parsePortals(yamlText: string, source: Portals['source'] = 'portals.yml'): Portals {
  const raw = RawPortals.parse(parseYaml(yamlText) ?? {});
  return {
    titleFilter: {
      positive: raw.title_filter.positive,
      negative: raw.title_filter.negative,
      seniorityBoost: raw.title_filter.seniority_boost,
      required: raw.title_filter.required,
    },
    trackedCompanies: raw.tracked_companies.map((c) => ({
      name: c.name,
      careersUrl: c.careers_url,
      api: c.api,
      scanMethod: c.scan_method,
      scanQuery: c.scan_query,
      notes: c.notes,
      enabled: c.enabled,
    })),
    searchQueries: raw.search_queries.map((q) => ({ name: q.name, query: q.query, enabled: q.enabled })),
    source,
  };
}

/** Read portals.yml (user layer), falling back to templates/portals.example.yml. */
export function loadPortals(rootDir: string): Portals {
  const user = join(rootDir, 'portals.yml');
  if (existsSync(user)) return parsePortals(readFileSync(user, 'utf-8'), 'portals.yml');
  const example = join(rootDir, 'templates', 'portals.example.yml');
  if (!existsSync(example)) throw new Error(`portals.yml not found under ${rootDir}`);
  return parsePortals(readFileSync(example, 'utf-8'), 'templates/portals.example.yml');
}

// ── ATS detection ───────────────────────────────────────────────────────────

export type AtsKind = 'greenhouse' | 'lever' | 'ashby' | 'workable' | 'other';
export interface AtsInfo {
  kind: AtsKind;
  slug?: string;
}

function tryUrl(s: string | undefined): URL | undefined {
  if (!s) return undefined;
  try {
    return new URL(s.trim());
  } catch {
    return undefined;
  }
}

function firstSegment(u: URL): string | undefined {
  const seg = u.pathname.split('/').filter(Boolean)[0];
  return seg ? decodeURIComponent(seg) : undefined;
}

function detectOne(u: URL): AtsInfo | undefined {
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);
  // job-boards.greenhouse.io/<slug>, job-boards.eu.greenhouse.io/<slug>, boards.greenhouse.io/<slug>
  if (host === 'boards-api.greenhouse.io') {
    // /v1/boards/<slug>/jobs
    const i = segs.indexOf('boards');
    const slug = i >= 0 ? segs[i + 1] : undefined;
    return { kind: 'greenhouse', slug };
  }
  if (host === 'boards.greenhouse.io' || /^job-boards(\.[a-z]+)?\.greenhouse\.io$/.test(host)) {
    // embed form: boards.greenhouse.io/embed/job_board?for=<slug>
    if (segs[0] === 'embed') return { kind: 'greenhouse', slug: u.searchParams.get('for') ?? undefined };
    return { kind: 'greenhouse', slug: firstSegment(u) };
  }
  if (host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') return { kind: 'lever', slug: firstSegment(u) };
  if (host === 'api.lever.co') {
    // /v0/postings/<slug>
    const i = segs.indexOf('postings');
    return { kind: 'lever', slug: i >= 0 ? segs[i + 1] : undefined };
  }
  if (host === 'jobs.ashbyhq.com') return { kind: 'ashby', slug: firstSegment(u) };
  if (host === 'api.ashbyhq.com') {
    // /posting-api/job-board/<slug>
    const i = segs.indexOf('job-board');
    return { kind: 'ashby', slug: i >= 0 ? segs[i + 1] : undefined };
  }
  if (host === 'apply.workable.com') return { kind: 'workable', slug: firstSegment(u) };
  return undefined;
}

/** Classify an ATS from a company's careers URL and/or API URL (the API URL wins on ties). */
export function detectAts(careersUrl: string | undefined, api?: string): AtsInfo {
  for (const s of [api, careersUrl]) {
    const u = tryUrl(s);
    if (!u) continue;
    const found = detectOne(u);
    if (found) return found;
  }
  return { kind: 'other' };
}

// ── profile.yml ─────────────────────────────────────────────────────────────

/** Permissive: the profile is user-authored YAML; only require that it is a mapping. */
export const Profile = z.looseObject({
  candidate: z.looseObject({}).optional(),
  target_roles: z.looseObject({}).optional(),
  narrative: z.looseObject({}).optional(),
  compensation: z.looseObject({}).optional(),
  location: z.looseObject({}).optional(),
});
export type Profile = z.infer<typeof Profile> & Record<string, unknown>;

export function parseProfile(yamlText: string): Profile {
  return Profile.parse(parseYaml(yamlText) ?? {}) as Profile;
}

/** Read config/profile.yml (user layer), falling back to config/profile.example.yml. */
export function loadProfile(rootDir: string): Profile {
  const user = join(rootDir, 'config', 'profile.yml');
  const file = existsSync(user) ? user : join(rootDir, 'config', 'profile.example.yml');
  if (!existsSync(file)) throw new Error(`config/profile.yml not found under ${rootDir}`);
  return parseProfile(readFileSync(file, 'utf-8'));
}

/**
 * Dotted paths whose value is empty (null / undefined / blank string / empty array or object)
 * or the placeholder 'TBD' (case-insensitive). Array items use `[i]`.
 */
export function profileGaps(profile: unknown): string[] {
  const gaps: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value === null || value === undefined) {
      if (path) gaps.push(path);
      return;
    }
    if (typeof value === 'string') {
      const v = value.trim();
      if (v === '' || v.toLowerCase() === 'tbd') gaps.push(path);
      return;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        if (path) gaps.push(path);
        return;
      }
      value.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) {
        if (path) gaps.push(path);
        return;
      }
      for (const [k, v] of entries) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(profile, '');
  return gaps;
}
