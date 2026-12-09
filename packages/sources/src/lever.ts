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

export interface LeverConfig {
  slug: string;
  company: string;
  region: 'us' | 'eu';
}

interface LeverList {
  text?: string;
  content?: string;
}

export interface LeverPosting {
  id: string;
  text: string;
  hostedUrl: string;
  applyUrl?: string;
  createdAt?: number;
  country?: string;
  workplaceType?: string;
  categories?: { location?: string; allLocations?: string[]; commitment?: string; team?: string; department?: string };
  description?: string;
  descriptionPlain?: string;
  lists?: LeverList[];
  additional?: string;
  additionalPlain?: string;
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string };
}

export function readConfig(config: Record<string, unknown>): LeverConfig {
  const slug = typeof config.slug === 'string' ? config.slug : '';
  if (!slug) throw new Error('lever source config requires a slug');
  const company = typeof config.company === 'string' && config.company ? config.company : slug;
  return { slug, company, region: config.region === 'eu' ? 'eu' : 'us' };
}

export function leverApiHost(region: 'us' | 'eu'): string {
  return region === 'eu' ? 'api.eu.lever.co' : 'api.lever.co';
}

export const leverSource: JobSource = {
  kind: 'lever',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const cfg = readConfig(ctx.config);
    const url = `https://${leverApiHost(cfg.region)}/v0/postings/${encodeURIComponent(cfg.slug)}?mode=json`;
    const body = await getJson<LeverPosting[]>(ctx.http, url, `lever ${cfg.slug}`, { validate: Array.isArray });
    for (const p of body) yield { sourceJobId: String(p.id), url: p.hostedUrl, inline: p };
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('lever refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const cfg = readConfig(ctx.config);
    const p = raw.payload as LeverPosting;
    const at = ctx.now().toISOString();
    const source = `lever:${cfg.slug}`;
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const derived = (path: string, method: ProvenanceEntry['method'] = 'derived'): ProvenanceEntry => ({ source: 'derived', method, path, at });

    const cats = p.categories ?? {};
    const locations = dedupe(cats.allLocations?.length ? cats.allLocations : cats.location ? [cats.location] : []);

    // Plain text: body + each list (heading + bullets) + closing blurb.
    const parts: string[] = [];
    parts.push(p.descriptionPlain?.trim() || (p.description ? htmlToText(p.description) : ''));
    for (const l of p.lists ?? []) {
      const body = l.content ? htmlToText(l.content) : '';
      if (l.text || body) parts.push([l.text, body].filter(Boolean).join('\n'));
    }
    const closing = p.additionalPlain?.trim() || (p.additional ? htmlToText(p.additional) : '');
    if (closing) parts.push(closing);
    const descriptionText = parts.filter(Boolean).join('\n\n').trim();

    const htmlParts = [p.description, ...(p.lists ?? []).map((l) => `<h3>${l.text ?? ''}</h3><ul>${l.content ?? ''}</ul>`), p.additional].filter(Boolean);
    const descriptionHtml = htmlParts.length ? htmlParts.join('\n') : undefined;

    let country = inferCountry(locations);
    let countryProv = derived('categories.allLocations', 'derived');
    if (!country && locations.length <= 1 && typeof p.country === 'string' && /^[A-Za-z]{2}$/.test(p.country)) {
      country = p.country.toUpperCase();
      countryProv = api('country');
    }

    const wp = workplaceFromText(p.workplaceType);
    const remotePolicy = wp ?? inferRemotePolicy([...locations, p.text]);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('id'),
      title: api('text'),
      company: derived('config.company'),
      url: api('hostedUrl'),
      locations: api(cats.allLocations?.length ? 'categories.allLocations' : 'categories.location'),
      remotePolicy: wp ? api('workplaceType') : derived('categories.location+text', 'regex'),
      seniority: derived('text', 'regex'),
      employmentType: api('categories.commitment'),
    };
    if (country) provenance.country = countryProv;
    if (p.applyUrl) provenance.applicationUrl = api('applyUrl');
    if (descriptionText) provenance.descriptionText = { source, method: 'api_field', path: 'descriptionPlain+lists+additionalPlain', at };
    if (descriptionHtml) provenance.descriptionHtml = api('description+lists+additional');
    const createdIso = toIso(p.createdAt);
    if (createdIso) provenance.postedAt = api('createdAt');

    let salaryMin: number | undefined;
    let salaryMax: number | undefined;
    let currency: string | undefined;
    const sr = p.salaryRange;
    if (sr && (sr.min !== undefined || sr.max !== undefined) && (!sr.interval || /year|annual/i.test(sr.interval))) {
      salaryMin = typeof sr.min === 'number' ? sr.min : undefined;
      salaryMax = typeof sr.max === 'number' ? sr.max : undefined;
      currency = typeof sr.currency === 'string' && sr.currency.length === 3 ? sr.currency.toUpperCase() : undefined;
      provenance.salaryMin = api('salaryRange.min');
      provenance.salaryMax = api('salaryRange.max');
      if (currency) provenance.currency = api('salaryRange.currency');
    }

    return {
      sourceKind: 'lever',
      sourceJobId: String(p.id),
      company: cfg.company,
      title: p.text.trim(),
      descriptionText,
      descriptionHtml,
      url: p.hostedUrl,
      applicationUrl: p.applyUrl ?? p.hostedUrl,
      locations,
      country,
      remotePolicy,
      employmentType: employmentFromText(cats.commitment),
      seniority: inferSeniority(p.text),
      salaryMin,
      salaryMax,
      currency,
      technologies: [],
      postedAt: createdIso,
      discoveryMethod: 'api',
      provenance,
    };
  },
};
