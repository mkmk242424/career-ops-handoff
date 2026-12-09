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
import { planDailyQueries, readPlannedQueries, readQueriesPerDay } from './queries.ts';
import { applyResolution, fetchAggregatorPayload, unwrapPayload } from './resolve-apply.ts';

export const ADZUNA_HOST = 'api.adzuna.com';
export const ADZUNA_TOS_NOTE = 'Data via Adzuna';

export interface AdzunaJob {
  id: number | string;
  title?: string;
  /** Truncated by the API; the resolver swaps in the ATS's full JD when it can. */
  description?: string;
  redirect_url?: string;
  created?: string;
  company?: { display_name?: string };
  location?: { display_name?: string; area?: string[] };
  salary_min?: number;
  salary_max?: number;
  salary_is_predicted?: string | number;
  contract_time?: string;
  contract_type?: string;
  /** Added by discover(): the market the search ran in (the listing itself does not say). */
  _country?: 'ca' | 'us';
}

export function adzunaRequestUrl(country: 'ca' | 'us', what: string, where: string | undefined, appId: string, appKey: string): string {
  const p = new URLSearchParams({ app_id: appId, app_key: appKey, what, results_per_page: '50', max_days_old: '3', 'content-type': 'application/json' });
  if (where) p.set('where', where);
  return `https://${ADZUNA_HOST}/v1/api/jobs/${country}/search/1?${p.toString()}`;
}

export const adzunaSource: JobSource = {
  kind: 'adzuna',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const env = envOf(ctx.config);
    if (missingKeyDetail('adzuna', env)) return;
    const queries = planDailyQueries(readPlannedQueries(ctx.config), ctx.now(), readQueriesPerDay(ctx.config));
    const seen = new Set<string>();
    for (const q of queries) {
      if (!takeRequest(ctx.config)) return;
      const what = q.remote && !q.location ? `${q.term} remote` : q.term;
      const url = adzunaRequestUrl(q.country, what, q.location, env.ADZUNA_APP_ID!, env.ADZUNA_APP_KEY!);
      const body = await redactedBlocks(() =>
        getJson<{ results?: AdzunaJob[] }>(ctx.http, url, `adzuna "${q.term}"`, {
          validate: (b) => !!b && typeof b === 'object' && Array.isArray((b as { results?: unknown }).results),
        }),
      );
      for (const j of body.results!) {
        const id = String(j.id ?? '');
        if (!id || !j.redirect_url || !j.title || !j.company?.display_name || seen.has(id)) continue;
        seen.add(id);
        yield { sourceJobId: id, url: j.redirect_url, inline: { ...j, _country: q.country } satisfies AdzunaJob };
      }
    }
  },

  async fetch(ref: RawJobRef, ctx: SourceContext): Promise<RawJob> {
    const j = ref.inline as AdzunaJob;
    return fetchAggregatorPayload(ref, ctx, j.redirect_url ? [{ url: j.redirect_url, publisher: 'adzuna' }] : []);
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const { listing: j, resolved } = unwrapPayload<AdzunaJob>(raw.payload);
    const at = ctx.now().toISOString();
    const source = 'adzuna:main';
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const title = htmlToText(j.title ?? '').trim();
    const locations = dedupe([j.location?.display_name ?? '']);
    const country = inferCountry(locations) ?? (j._country ? j._country.toUpperCase() : undefined);
    const descriptionText = htmlToText(j.description ?? '');
    const postedIso = toIso(j.created);
    const predicted = String(j.salary_is_predicted ?? '0') === '1';
    const hasSalary = !predicted && (j.salary_min || j.salary_max);
    const currency = country === 'CA' ? 'CAD' : country === 'US' ? 'USD' : undefined;
    const employment = employmentFromText(j.contract_type) !== 'unknown' ? employmentFromText(j.contract_type) : employmentFromText(j.contract_time);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('id'),
      title: api('title'),
      company: api('company.display_name'),
      url: api('redirect_url'),
      locations: api('location.display_name'),
      remotePolicy: derived('locations+title', 'regex'),
      seniority: derived('title', 'regex'),
      employmentType: api('contract_type,contract_time'),
      attribution: { source, method: 'derived', path: ADZUNA_TOS_NOTE, at },
    };
    if (country) provenance.country = derived('location.display_name', 'regex');
    if (descriptionText) provenance.descriptionText = api('description');
    if (postedIso) provenance.postedAt = api('created');
    if (hasSalary) {
      provenance.salaryMin = api('salary_min');
      provenance.salaryMax = api('salary_max');
      if (currency) provenance.currency = derived('market country', 'derived');
    }

    const job: CanonicalJob = {
      sourceKind: 'adzuna',
      sourceJobId: String(j.id),
      company: j.company!.display_name!.trim(),
      title,
      descriptionText,
      url: j.redirect_url!,
      applicationUrl: j.redirect_url,
      locations,
      country,
      remotePolicy: inferRemotePolicy([...locations, title, j.description ?? '']),
      employmentType: employment,
      seniority: inferSeniority(title),
      salaryMin: hasSalary && j.salary_min ? Math.round(j.salary_min) : undefined,
      salaryMax: hasSalary && j.salary_max ? Math.round(j.salary_max) : undefined,
      currency: hasSalary ? currency : undefined,
      technologies: [],
      postedAt: postedIso,
      discoveryMethod: 'api',
      provenance,
    };
    return applyResolution(job, resolved, source, at);
  },

  async healthCheck(ctx: SourceContext) {
    const missing = missingKeyDetail('adzuna', envOf(ctx.config));
    return missing ? { ok: true, detail: missing } : { ok: true, detail: 'API keys present' };
  },
};
