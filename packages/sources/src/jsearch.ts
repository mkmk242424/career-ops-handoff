import {
  inferCountry,
  inferRemotePolicy,
  inferSeniority,
  type CanonicalJob,
  type JobSource,
  type ProvenanceEntry,
  type RawJob,
  type RawJobRef,
  type SourceContext,
} from '@career-ops/core';
import { dedupe, employmentFromText, envOf, getJson, missingKeyDetail, redactedBlocks, takeRequest, toIso } from './common.ts';
import { htmlToText } from './greenhouse.ts';
import { attachLinkedInRef } from './linkedin-ref.ts';
import { planDailyQueries, queryText, readPlannedQueries, readQueriesPerDay } from './queries.ts';
import { applyResolution, fetchAggregatorPayload, unwrapPayload, type ApplyCandidate } from './resolve-apply.ts';

/** RapidAPI JSearch: Google for Jobs (LinkedIn, Indeed, ZipRecruiter, Glassdoor, company sites). One page = one request of quota. */
export const JSEARCH_HOST = 'jsearch.p.rapidapi.com';

export interface JSearchApplyOption {
  publisher?: string;
  apply_link?: string;
  is_direct?: boolean;
}

export interface JSearchJob {
  job_id: string;
  employer_name?: string;
  job_title?: string;
  job_description?: string;
  job_apply_link?: string;
  job_apply_is_direct?: boolean;
  apply_options?: JSearchApplyOption[];
  job_city?: string | null;
  job_state?: string | null;
  job_country?: string | null;
  job_is_remote?: boolean;
  job_posted_at_datetime_utc?: string | null;
  job_employment_type?: string | null;
  job_min_salary?: number | null;
  job_max_salary?: number | null;
  job_salary_currency?: string | null;
  job_salary_period?: string | null;
  job_google_link?: string | null;
  job_publisher?: string | null;
}

export function jsearchRequestUrl(query: string, country: 'ca' | 'us'): string {
  // `/search` was retired (404 "Endpoint does not exist", 2026-10-07); `/search-v2` returns { data: { jobs, cursor } }.
  return `https://${JSEARCH_HOST}/search-v2?query=${encodeURIComponent(query)}&page=1&num_pages=1&country=${country}&date_posted=3days`;
}

/** Jobs array from either response shape: v1 `{ data: [...] }` or v2 `{ data: { jobs: [...] } }`. */
export function jsearchJobs(body: { data?: unknown }): JSearchJob[] | null {
  const d = body.data;
  if (Array.isArray(d)) return d as JSearchJob[];
  if (d && typeof d === 'object' && Array.isArray((d as { jobs?: unknown }).jobs)) return (d as { jobs: JSearchJob[] }).jobs;
  return null;
}

export function jsearchCandidates(j: JSearchJob): ApplyCandidate[] {
  const out: ApplyCandidate[] = [];
  for (const o of j.apply_options ?? []) if (o.apply_link) out.push({ url: o.apply_link, publisher: o.publisher, isDirect: o.is_direct });
  if (j.job_apply_link) out.push({ url: j.job_apply_link, publisher: j.job_publisher ?? undefined, isDirect: j.job_apply_is_direct });
  return out;
}

/** Yearly figures only (hourly/weekly periods are not converted: a wrong guess is worse than none). */
function yearlySalary(j: JSearchJob): { min?: number; max?: number; currency?: string } | undefined {
  const period = (j.job_salary_period ?? '').toUpperCase();
  const mult = period === 'YEAR' ? 1 : period === 'MONTH' ? 12 : 0;
  if (!mult) return undefined;
  const min = j.job_min_salary ? Math.round(j.job_min_salary * mult) : undefined;
  const max = j.job_max_salary ? Math.round(j.job_max_salary * mult) : undefined;
  if (min === undefined && max === undefined) return undefined;
  return { min, max, currency: j.job_salary_currency?.length === 3 ? j.job_salary_currency.toUpperCase() : undefined };
}

export const jsearchSource: JobSource = {
  kind: 'jsearch',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const env = envOf(ctx.config);
    if (missingKeyDetail('jsearch', env)) return; // no key: quiet no-op
    const queries = planDailyQueries(readPlannedQueries(ctx.config), ctx.now(), readQueriesPerDay(ctx.config));
    const seen = new Set<string>();
    for (const q of queries) {
      if (!takeRequest(ctx.config)) return; // quota spent for today
      const url = jsearchRequestUrl(queryText(q), q.country);
      const body = await redactedBlocks(() =>
        getJson<{ data?: JSearchJob[] | { jobs?: JSearchJob[] } }>(ctx.http, url, `jsearch "${q.term}"`, {
          headers: { 'X-RapidAPI-Key': env.JSEARCH_API_KEY!, 'X-RapidAPI-Host': JSEARCH_HOST },
          validate: (b) => !!b && typeof b === 'object' && jsearchJobs(b as { data?: unknown }) !== null,
        }),
      );
      for (const j of jsearchJobs(body)!) {
        if (!j.job_id || !j.job_title || !j.employer_name || seen.has(j.job_id)) continue;
        seen.add(j.job_id);
        const url = jsearchCandidates(j)[0]?.url ?? j.job_google_link;
        if (!url) continue; // nothing to link to or apply through
        yield { sourceJobId: j.job_id, url, inline: j };
      }
    }
  },

  async fetch(ref: RawJobRef, ctx: SourceContext): Promise<RawJob> {
    return fetchAggregatorPayload(ref, ctx, jsearchCandidates(ref.inline as JSearchJob));
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const { listing: j, resolved } = unwrapPayload<JSearchJob>(raw.payload);
    const at = ctx.now().toISOString();
    const source = 'jsearch:main';
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const place = [j.job_city, j.job_state].filter((x): x is string => !!x).join(', ');
    const locations = dedupe([place && j.job_country ? `${place}, ${j.job_country}` : place || j.job_country || '']);
    const country = j.job_country && /^[A-Za-z]{2}$/.test(j.job_country) ? j.job_country.toUpperCase() : inferCountry(locations);
    const descriptionText = htmlToText(j.job_description ?? '');
    const title = j.job_title!.trim();
    const cands = jsearchCandidates(j);
    const sal = yearlySalary(j);
    const postedIso = toIso(j.job_posted_at_datetime_utc);
    const remote = j.job_is_remote ? 'remote' : inferRemotePolicy([...locations, title]);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('job_id'),
      title: api('job_title'),
      company: api('employer_name'),
      url: api('apply_options[0].apply_link'),
      locations: api('job_city,job_state,job_country'),
      remotePolicy: j.job_is_remote ? api('job_is_remote') : derived('locations+title', 'regex'),
      seniority: derived('title', 'regex'),
      employmentType: api('job_employment_type'),
      listedVia: { source, method: 'derived', path: `JSearch (Google for Jobs) via ${j.job_publisher ?? 'unknown publisher'}`, at },
    };
    if (country) provenance.country = j.job_country ? api('job_country') : derived('locations', 'regex');
    if (descriptionText) provenance.descriptionText = api('job_description');
    if (postedIso) provenance.postedAt = api('job_posted_at_datetime_utc');
    if (sal) {
      provenance.salaryMin = api('job_min_salary');
      provenance.salaryMax = api('job_max_salary');
      if (sal.currency) provenance.currency = api('job_salary_currency');
    }

    const link = (cands[0]?.url ?? j.job_google_link)!;
    const job: CanonicalJob = {
      sourceKind: 'jsearch',
      sourceJobId: j.job_id,
      company: (j.employer_name ?? '').trim(),
      title,
      descriptionText,
      url: link,
      applicationUrl: link,
      locations,
      country,
      remotePolicy: remote,
      employmentType: employmentFromText(j.job_employment_type?.replace(/FULLTIME/i, 'full time').replace(/PARTTIME/i, 'part time').replace(/CONTRACTOR/i, 'contract')),
      seniority: inferSeniority(title),
      salaryMin: sal?.min,
      salaryMax: sal?.max,
      currency: sal?.currency,
      technologies: [],
      postedAt: postedIso,
      discoveryMethod: 'api',
      provenance,
    };
    return attachLinkedInRef(applyResolution(job, resolved, source, at), cands, at);
  },

  async healthCheck(ctx: SourceContext) {
    const missing = missingKeyDetail('jsearch', envOf(ctx.config));
    return missing ? { ok: true, detail: missing } : { ok: true, detail: 'API key present' };
  },
};
