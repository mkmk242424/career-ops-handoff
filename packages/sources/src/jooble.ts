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
import { dedupe, employmentFromText, envOf, missingKeyDetail, redactedBlocks, takeRequest, toIso } from './common.ts';
import { htmlToText } from './greenhouse.ts';
import { planDailyQueries, readPlannedQueries, readQueriesPerDay } from './queries.ts';
import { parseYearlySalary } from './remotive.ts';
import { applyResolution, fetchAggregatorPayload, unwrapPayload } from './resolve-apply.ts';

export const JOOBLE_HOST = 'jooble.org';
export const JOOBLE_TOS_NOTE = 'Data via Jooble';

export interface JoobleJob {
  id?: number | string;
  title?: string;
  company?: string;
  location?: string;
  snippet?: string;
  salary?: string;
  source?: string;
  type?: string;
  link?: string;
  updated?: string;
  /** Added by discover(): the market the search ran in. */
  _country?: 'ca' | 'us';
}

/** The API key is a path segment, so this URL is a secret: never log it (see redactSecrets). */
export function joobleRequestUrl(key: string): string {
  return `https://${JOOBLE_HOST}/api/${encodeURIComponent(key)}`;
}

/** Some rows lack an id; the link is then the identity. */
export function joobleId(j: JoobleJob): string {
  if (j.id !== undefined && j.id !== null && String(j.id) !== '') return String(j.id);
  return j.link ?? '';
}

export const joobleSource: JobSource = {
  kind: 'jooble',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const env = envOf(ctx.config);
    if (missingKeyDetail('jooble', env)) return;
    if (!ctx.http.request) throw new Error('jooble requires an HttpClient with request() (POST)');
    const queries = planDailyQueries(readPlannedQueries(ctx.config), ctx.now(), readQueriesPerDay(ctx.config));
    const seen = new Set<string>();
    for (const q of queries) {
      if (!takeRequest(ctx.config)) return;
      const keywords = q.remote && !q.location ? `${q.term} remote` : q.term;
      const location = q.location ?? (q.country === 'ca' ? 'Canada' : 'United States');
      const url = joobleRequestUrl(env.JOOBLE_API_KEY!);
      const res = await redactedBlocks(() => ctx.http.request!(url, { method: 'POST', body: JSON.stringify({ keywords, location, page: '1' }) }));
      if (res.status < 200 || res.status >= 300) throw new Error(`jooble "${q.term}": HTTP ${res.status}`);
      const body = await res.json<{ jobs?: JoobleJob[] }>();
      if (!body || !Array.isArray(body.jobs)) throw new Error(`jooble "${q.term}": unexpected response shape`);
      for (const j of body.jobs) {
        const id = joobleId(j);
        if (!id || !j.link || !j.title || !j.company || seen.has(id)) continue;
        seen.add(id);
        yield { sourceJobId: id, url: j.link, inline: { ...j, _country: q.country } satisfies JoobleJob };
      }
    }
  },

  async fetch(ref: RawJobRef, ctx: SourceContext): Promise<RawJob> {
    const j = ref.inline as JoobleJob;
    return fetchAggregatorPayload(ref, ctx, j.link ? [{ url: j.link, publisher: j.source ?? 'jooble' }] : []);
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const { listing: j, resolved } = unwrapPayload<JoobleJob>(raw.payload);
    const at = ctx.now().toISOString();
    const source = 'jooble:main';
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const title = htmlToText(j.title ?? '').trim();
    const locations = dedupe([j.location ?? '']);
    const country = inferCountry(locations) ?? (j._country ? j._country.toUpperCase() : undefined);
    const descriptionText = htmlToText(j.snippet ?? '');
    const postedIso = toIso(j.updated);
    const sal = parseYearlySalary(j.salary);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('id'),
      title: api('title'),
      company: api('company'),
      url: api('link'),
      locations: api('location'),
      remotePolicy: derived('locations+title', 'regex'),
      seniority: derived('title', 'regex'),
      employmentType: api('type'),
      attribution: { source, method: 'derived', path: `${JOOBLE_TOS_NOTE}${j.source ? ` (${j.source})` : ''}`, at },
    };
    if (country) provenance.country = derived('location', 'regex');
    if (descriptionText) provenance.descriptionText = api('snippet');
    if (postedIso) provenance.postedAt = api('updated');
    if (sal) {
      provenance.salaryMin = derived('salary', 'regex');
      provenance.salaryMax = derived('salary', 'regex');
      if (sal.currency) provenance.currency = derived('salary', 'regex');
    }

    const job: CanonicalJob = {
      sourceKind: 'jooble',
      sourceJobId: joobleId(j),
      company: j.company!.trim(),
      title,
      descriptionText,
      url: j.link!,
      applicationUrl: j.link,
      locations,
      country,
      remotePolicy: inferRemotePolicy([...locations, title, j.snippet ?? '']),
      employmentType: employmentFromText(j.type),
      seniority: inferSeniority(title),
      salaryMin: sal?.min,
      salaryMax: sal?.max,
      currency: sal?.currency,
      technologies: [],
      postedAt: postedIso,
      discoveryMethod: 'api',
      provenance,
    };
    return applyResolution(job, resolved, source, at);
  },

  async healthCheck(ctx: SourceContext) {
    const missing = missingKeyDetail('jooble', envOf(ctx.config));
    return missing ? { ok: true, detail: missing } : { ok: true, detail: 'API key present' };
  },
};
