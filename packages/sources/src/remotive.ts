import {
  inferCountry,
  inferSeniority,
  type CanonicalJob,
  type JobSource,
  type ProvenanceEntry,
  type RawJob,
  type RawJobRef,
  type SourceContext,
} from '@career-ops/core';
import { dedupe, employmentFromText, getJson, toIso } from './common.ts';
import { htmlToText } from './greenhouse.ts';

/** Remotive's API terms allow at most 4 requests per day; one scan costs one request per query. */
export const REMOTIVE_MIN_REQUEST_GAP_MS = 6 * 60 * 60 * 1000;
export const REMOTIVE_TOS_NOTE = 'Data via Remotive — link back required';
export const REMOTIVE_ATTRIBUTION = 'Data via Remotive — link back required (https://remotive.com)';

export interface RemotiveConfig {
  queries: string[];
}

export interface RemotiveJob {
  id: number | string;
  url: string;
  title: string;
  company_name: string;
  category?: string;
  tags?: string[];
  job_type?: string;
  publication_date?: string;
  candidate_required_location?: string;
  salary?: string;
  description?: string;
}

export function readConfig(config: Record<string, unknown>): RemotiveConfig {
  const q = Array.isArray(config.queries) ? config.queries.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  if (q.length === 0) throw new Error('remotive source config requires at least one query');
  return { queries: dedupe(q) };
}

/**
 * Minimum gap between two scans of a Remotive source so the whole-day budget (4 requests) holds:
 * each scan issues one request per query, so gap = 6h x queries (never below 6h).
 */
export function remotiveMinIntervalMs(queryCount: number): number {
  return REMOTIVE_MIN_REQUEST_GAP_MS * Math.max(1, queryCount);
}

/** Best-effort yearly salary from strings like "$120k - $150k", "USD 90,000-110,000". Hourly/other periods -> undefined. */
export function parseYearlySalary(s: string | undefined): { min?: number; max?: number; currency?: string } | undefined {
  if (!s) return undefined;
  if (/hour|\/\s*h\b|\bhr\b|day|week|month|\bmo\b/i.test(s)) return undefined;
  const nums: number[] = [];
  for (const m of s.matchAll(/(\d[\d,.]*)\s*(k)?/gi)) {
    let v = parseFloat(m[1]!.replace(/,/g, ''));
    if (!Number.isFinite(v)) continue;
    if (m[2]) v *= 1000;
    if (v >= 10_000 && v <= 5_000_000) nums.push(Math.round(v));
  }
  if (nums.length === 0) return undefined;
  const currency = /\$|usd/i.test(s) ? (/cad|c\$/i.test(s) ? 'CAD' : 'USD') : /€|eur/i.test(s) ? 'EUR' : /£|gbp/i.test(s) ? 'GBP' : undefined;
  return { min: Math.min(...nums), max: Math.max(...nums), currency };
}

export const remotiveSource: JobSource = {
  kind: 'remotive',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const cfg = readConfig(ctx.config);
    const seen = new Set<string>();
    for (const q of cfg.queries) {
      // The documented public API (robots.txt disallows /api/ for generic crawlers; this is the sanctioned endpoint).
      const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(q)}`;
      const body = await getJson<{ jobs?: RemotiveJob[] }>(ctx.http, url, `remotive "${q}"`, {
        validate: (b) => !!b && typeof b === 'object' && Array.isArray((b as { jobs?: unknown }).jobs),
      });
      for (const j of body.jobs!) {
        const id = String(j.id);
        if (seen.has(id)) continue;
        seen.add(id);
        yield { sourceJobId: id, url: j.url, inline: j };
      }
    }
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('remotive refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    readConfig(ctx.config);
    const j = raw.payload as RemotiveJob;
    const at = ctx.now().toISOString();
    const source = 'remotive:main';
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const locations = dedupe((j.candidate_required_location ?? '').split(/[,;/]|\bor\b/i));
    const country = inferCountry(locations);
    const descriptionHtml = j.description || undefined;
    const descriptionText = descriptionHtml ? htmlToText(descriptionHtml) : '';
    const postedIso = toIso(j.publication_date);
    const sal = parseYearlySalary(j.salary);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('id'),
      title: api('title'),
      company: api('company_name'),
      url: api('url'),
      locations: api('candidate_required_location'),
      remotePolicy: derived('remotive is a remote-only board'),
      seniority: derived('title', 'regex'),
      employmentType: api('job_type'),
      attribution: { source, method: 'derived', path: REMOTIVE_ATTRIBUTION, at },
    };
    if (country) provenance.country = derived('candidate_required_location', 'regex');
    if (descriptionHtml) {
      provenance.descriptionHtml = api('description');
      provenance.descriptionText = { source, method: 'html_parse', path: 'description', at };
    }
    if (postedIso) provenance.postedAt = api('publication_date');
    if (sal) {
      provenance.salaryMin = derived('salary', 'regex');
      provenance.salaryMax = derived('salary', 'regex');
      if (sal.currency) provenance.currency = derived('salary', 'regex');
    }

    return {
      sourceKind: 'remotive',
      sourceJobId: String(j.id),
      company: j.company_name.trim(),
      title: j.title.trim(),
      descriptionText,
      descriptionHtml,
      url: j.url,
      applicationUrl: j.url,
      locations,
      country,
      remotePolicy: 'remote',
      employmentType: employmentFromText(j.job_type),
      seniority: inferSeniority(j.title),
      salaryMin: sal?.min,
      salaryMax: sal?.max,
      currency: sal?.currency,
      technologies: dedupe((j.tags ?? []).map((t) => t.trim())).slice(0, 20),
      postedAt: postedIso,
      discoveryMethod: 'api',
      provenance,
    };
  },
};
