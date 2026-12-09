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
import { dedupe, employmentFromText, getJson, toIso, workplaceFromText } from './common.ts';
import { htmlToText } from './greenhouse.ts';

export interface AshbyConfig {
  slug: string;
  company: string;
}

interface AshbyComponent {
  compensationType?: string;
  interval?: string;
  currencyCode?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
}

export interface AshbyJob {
  id: string;
  title: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string } | string>;
  isRemote?: boolean | null;
  isListed?: boolean;
  workplaceType?: string | null;
  employmentType?: string | null;
  descriptionHtml?: string;
  descriptionPlain?: string;
  jobUrl: string;
  applyUrl?: string;
  publishedAt?: string;
  address?: { postalAddress?: { addressLocality?: string; addressRegion?: string; addressCountry?: string } };
  compensation?: { summaryComponents?: AshbyComponent[] };
}

export function readConfig(config: Record<string, unknown>): AshbyConfig {
  const slug = typeof config.slug === 'string' ? config.slug : '';
  if (!slug) throw new Error('ashby source config requires a slug');
  const company = typeof config.company === 'string' && config.company ? config.company : slug;
  return { slug, company };
}

/** Yearly base-salary component, if the posting publishes one (hourly/equity/bonus components are ignored). */
export function yearlySalary(job: AshbyJob): { min?: number; max?: number; currency?: string } | undefined {
  for (const c of job.compensation?.summaryComponents ?? []) {
    if (c.compensationType !== 'Salary' || !/year/i.test(c.interval ?? '')) continue;
    const min = typeof c.minValue === 'number' ? c.minValue : undefined;
    const max = typeof c.maxValue === 'number' ? c.maxValue : undefined;
    if (min === undefined && max === undefined) continue;
    const currency = typeof c.currencyCode === 'string' && c.currencyCode.length === 3 ? c.currencyCode.toUpperCase() : undefined;
    return { min, max, currency };
  }
  return undefined;
}

export const ashbySource: JobSource = {
  kind: 'ashby',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const cfg = readConfig(ctx.config);
    const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(cfg.slug)}?includeCompensation=true`;
    const body = await getJson<{ jobs?: AshbyJob[] }>(ctx.http, url, `ashby ${cfg.slug}`, {
      validate: (b) => !!b && typeof b === 'object' && Array.isArray((b as { jobs?: unknown }).jobs),
    });
    for (const j of body.jobs!) {
      if (j.isListed === false) continue; // unlisted postings are not public openings
      yield { sourceJobId: String(j.id), url: j.jobUrl, inline: j };
    }
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('ashby refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const cfg = readConfig(ctx.config);
    const j = raw.payload as AshbyJob;
    const at = ctx.now().toISOString();
    const source = `ashby:${cfg.slug}`;
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const secondary = (j.secondaryLocations ?? []).map((s) => (typeof s === 'string' ? s : (s.location ?? '')));
    const locations = dedupe([j.location ?? '', ...secondary]);

    let country = inferCountry(locations);
    let countryProv = derived('location+secondaryLocations');
    if (!country && locations.length <= 1) {
      const a = j.address?.postalAddress;
      const addr = [a?.addressLocality, a?.addressRegion, a?.addressCountry].filter(Boolean).join(', ');
      if (addr) {
        country = inferCountry([addr]);
        countryProv = api('address.postalAddress');
      }
    }

    const wp = workplaceFromText(j.workplaceType);
    const remotePolicy = wp ?? (j.isRemote ? 'remote' : inferRemotePolicy([...locations, j.title]));

    const descriptionText = j.descriptionPlain?.trim() || (j.descriptionHtml ? htmlToText(j.descriptionHtml) : '');
    const publishedIso = toIso(j.publishedAt);
    const sal = yearlySalary(j);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('id'),
      title: api('title'),
      company: derived('config.company'),
      url: api('jobUrl'),
      locations: api('location+secondaryLocations'),
      remotePolicy: wp ? api('workplaceType') : j.isRemote ? api('isRemote') : derived('location+title', 'regex'),
      seniority: derived('title', 'regex'),
      employmentType: api('employmentType'),
    };
    if (country) provenance.country = countryProv;
    if (j.applyUrl) provenance.applicationUrl = api('applyUrl');
    if (descriptionText) {
      provenance.descriptionText = j.descriptionPlain ? api('descriptionPlain') : { source, method: 'html_parse', path: 'descriptionHtml', at };
    }
    if (j.descriptionHtml) provenance.descriptionHtml = api('descriptionHtml');
    if (publishedIso) provenance.postedAt = api('publishedAt');
    if (sal) {
      if (sal.min !== undefined) provenance.salaryMin = api('compensation.summaryComponents.minValue');
      if (sal.max !== undefined) provenance.salaryMax = api('compensation.summaryComponents.maxValue');
      if (sal.currency) provenance.currency = api('compensation.summaryComponents.currencyCode');
    }

    return {
      sourceKind: 'ashby',
      sourceJobId: String(j.id),
      company: cfg.company,
      title: j.title.trim(),
      descriptionText,
      descriptionHtml: j.descriptionHtml || undefined,
      url: j.jobUrl,
      applicationUrl: j.applyUrl ?? j.jobUrl,
      locations,
      country,
      remotePolicy,
      employmentType: employmentFromText(j.employmentType),
      seniority: inferSeniority(j.title),
      salaryMin: sal?.min,
      salaryMax: sal?.max,
      currency: sal?.currency,
      technologies: [],
      postedAt: publishedIso,
      discoveryMethod: 'api',
      provenance,
    };
  },
};
