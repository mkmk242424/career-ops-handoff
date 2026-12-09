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

export interface GreenhouseConfig {
  slug: string;
  company: string;
}

interface GreenhouseJob {
  id: number | string;
  title: string;
  absolute_url: string;
  updated_at?: string;
  first_published?: string;
  content?: string;
  location?: { name?: string } | null;
  company_name?: string;
}

export function readConfig(config: Record<string, unknown>): GreenhouseConfig {
  const slug = typeof config.slug === 'string' ? config.slug : '';
  if (!slug) throw new Error('greenhouse source config requires a slug');
  const company = typeof config.company === 'string' && config.company ? config.company : slug;
  return { slug, company };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...',
  rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', bull: '*', copy: '(c)',
};

/** Decode one level of HTML entities. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML -> readable plain text (block tags become newlines, whitespace collapsed). */
export function htmlToText(html: string): string {
  const noBlocks = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<\s*li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(noBlocks)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitLocations(name: string | undefined | null): string[] {
  if (!name) return [];
  return name
    .split(/;|\s\|\s/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function toIso(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

export const greenhouseSource: JobSource = {
  kind: 'greenhouse',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const cfg = readConfig(ctx.config);
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(cfg.slug)}/jobs?content=true`;
    const res = await ctx.http.get(url, { respectRobots: false });
    if (res.status < 200 || res.status >= 300) throw new Error(`greenhouse ${cfg.slug}: HTTP ${res.status}`);
    const body = await res.json<{ jobs?: GreenhouseJob[] }>();
    if (!body || !Array.isArray(body.jobs)) throw new Error(`greenhouse ${cfg.slug}: unexpected response shape`);
    for (const job of body.jobs) {
      yield { sourceJobId: String(job.id), url: job.absolute_url, inline: job };
    }
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('greenhouse refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const cfg = readConfig(ctx.config);
    const job = raw.payload as GreenhouseJob;
    const at = ctx.now().toISOString();
    const source = `greenhouse:${cfg.slug}`;
    const prov = (path: string, method: ProvenanceEntry['method'] = 'api_field'): ProvenanceEntry => ({ source, method, path, at });

    const descriptionHtml = job.content ? decodeEntities(job.content) : undefined;
    const descriptionText = descriptionHtml ? htmlToText(descriptionHtml) : '';
    const locations = splitLocations(job.location?.name);
    const postedRaw = job.updated_at ?? job.first_published;

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: prov('id'),
      title: prov('title'),
      company: { source, method: 'derived', path: 'config.company', at },
      url: prov('absolute_url'),
      applicationUrl: prov('absolute_url'),
      locations: prov('location.name'),
      country: { source: 'derived', method: 'derived', path: 'location.name', at },
      remotePolicy: { source: 'derived', method: 'regex', path: 'location.name+title', at },
      seniority: { source: 'derived', method: 'regex', path: 'title', at },
    };
    if (descriptionHtml) {
      provenance.descriptionHtml = prov('content');
      provenance.descriptionText = { source, method: 'html_parse', path: 'content', at };
    }
    if (postedRaw) provenance.postedAt = prov(job.updated_at ? 'updated_at' : 'first_published');

    return {
      sourceKind: 'greenhouse',
      sourceJobId: String(job.id),
      company: cfg.company,
      title: job.title.trim(),
      descriptionText,
      descriptionHtml,
      url: job.absolute_url,
      applicationUrl: job.absolute_url,
      locations,
      country: inferCountry(locations),
      remotePolicy: inferRemotePolicy([...locations, job.title]),
      employmentType: 'unknown',
      seniority: inferSeniority(job.title),
      technologies: [],
      postedAt: toIso(postedRaw),
      discoveryMethod: 'api',
      provenance,
    };
  },
};
