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
import { dedupe, toIso } from './common.ts';
import { decodeEntities, htmlToText } from './greenhouse.ts';

export const WWR_TOS_NOTE = 'Data via We Work Remotely — link back required';
export const WWR_DEFAULT_CATEGORIES = ['remote-programming-jobs'];

export interface WwrConfig {
  categories: string[];
}

export interface WwrItem {
  title: string;
  link: string;
  guid?: string;
  pubDate?: string;
  region?: string;
  category?: string;
  description?: string;
  feed?: string;
}

export function readConfig(config: Record<string, unknown>): WwrConfig {
  const c = Array.isArray(config.categories) ? config.categories.filter((x): x is string => typeof x === 'string' && /^[a-z0-9-]+$/i.test(x)) : [];
  return { categories: c.length ? dedupe(c) : [...WWR_DEFAULT_CATEGORIES] };
}

function tagText(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  if (!m) return undefined;
  const inner = m[1]!.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
  return cdata ? cdata[1]!.trim() : decodeEntities(inner).trim();
}

/** Minimal dependency-free RSS 2.0 item extraction (CDATA-aware, one level of entity decoding). */
export function parseRss(xml: string): WwrItem[] {
  const out: WwrItem[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1]!;
    const title = tagText(block, 'title');
    const link = tagText(block, 'link');
    if (!title || !link) continue;
    out.push({
      title,
      link,
      guid: tagText(block, 'guid'),
      pubDate: tagText(block, 'pubDate'),
      region: tagText(block, 'region'),
      category: tagText(block, 'category'),
      description: tagText(block, 'description'),
    });
  }
  return out;
}

/** "Company: Role title" -> parts. Titles without a separator keep the whole string as the role. */
export function splitTitle(raw: string): { company?: string; title: string } {
  const i = raw.indexOf(': ');
  if (i <= 0 || i > 80) return { title: raw.trim() };
  return { company: raw.slice(0, i).trim(), title: raw.slice(i + 2).trim() || raw.trim() };
}

/**
 * Company from the posting URL slug when the title has no "Company:" prefix. WWR slugs are
 * `<company>-<title>`, so when the slug ends with the slugified title the remainder is the company.
 * Returns undefined when that cannot be established (the item is then skipped, not guessed).
 */
export function companyFromLink(link: string, title: string): string | undefined {
  let slug: string | undefined;
  try {
    slug = new URL(link).pathname.split('/').filter(Boolean).pop()?.toLowerCase();
  } catch {
    return undefined;
  }
  const t = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || !t || !slug.endsWith(`-${t}`)) return undefined;
  const words = slug.slice(0, -(t.length + 1)).split('-').filter(Boolean);
  return words.length > 0 ? words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') : undefined;
}

export const weworkremotelySource: JobSource = {
  kind: 'weworkremotely',
  strategy: 'feed',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const cfg = readConfig(ctx.config);
    const seen = new Set<string>();
    for (const cat of cfg.categories) {
      const url = `https://weworkremotely.com/categories/${cat}.rss`;
      const res = await ctx.http.get(url, { respectRobots: true });
      if (res.status < 200 || res.status >= 300) throw new Error(`weworkremotely ${cat}: HTTP ${res.status}`);
      const xml = await res.text();
      if (!/<rss\b/i.test(xml)) throw new Error(`weworkremotely ${cat}: response is not an RSS feed`);
      for (const item of parseRss(xml)) {
        const id = item.guid || item.link;
        if (seen.has(id)) continue;
        seen.add(id);
        const { company, title } = splitTitle(item.title);
        if (!company && !companyFromLink(item.link, title)) continue; // no verifiable employer: do not create "Unknown company" jobs
        yield { sourceJobId: id, url: item.link, inline: { ...item, feed: cat } };
      }
    }
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('weworkremotely refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const item = raw.payload as WwrItem;
    const at = ctx.now().toISOString();
    const source = 'weworkremotely:programming';
    const feed = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const rx = (path: string): ProvenanceEntry => ({ source, method: 'regex', path, at });

    const split = splitTitle(item.title);
    const title = split.title;
    const fromSlug = split.company ? undefined : companyFromLink(item.link, title);
    const company = split.company ?? fromSlug;
    const locations = dedupe((item.region ?? '').split(/,|;/));
    const country = inferCountry(locations);
    const descriptionHtml = item.description || undefined;
    const descriptionText = descriptionHtml ? htmlToText(descriptionHtml) : '';
    const postedIso = toIso(item.pubDate);

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: feed(item.guid ? 'guid' : 'link'),
      title: rx('title (after "Company: ")'),
      company: fromSlug ? rx('link slug (before the title slug)') : company ? rx('title (before ": ")') : { source: 'derived', method: 'derived', path: 'fallback: unknown company', at },
      url: feed('link'),
      locations: feed('region'),
      remotePolicy: { source: 'derived', method: 'derived', path: 'weworkremotely is a remote-only board', at },
      seniority: { source: 'derived', method: 'regex', path: 'title', at },
      attribution: { source, method: 'derived', path: WWR_TOS_NOTE, at },
    };
    if (country) provenance.country = { source: 'derived', method: 'regex', path: 'region', at };
    if (descriptionHtml) {
      provenance.descriptionHtml = feed('description');
      provenance.descriptionText = { source, method: 'html_parse', path: 'description', at };
    }
    if (postedIso) provenance.postedAt = feed('pubDate');

    return {
      sourceKind: 'weworkremotely',
      sourceJobId: item.guid || item.link,
      company: company || 'Unknown company',
      title,
      descriptionText,
      descriptionHtml,
      url: item.link,
      applicationUrl: item.link,
      locations,
      country,
      remotePolicy: 'remote',
      employmentType: 'unknown',
      seniority: inferSeniority(title),
      technologies: [],
      postedAt: postedIso,
      discoveryMethod: 'feed',
      provenance,
    };
  },
};
