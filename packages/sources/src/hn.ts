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
import { dedupe, employmentFromText, getJson, toIso } from './common.ts';
import { decodeEntities, htmlToText } from './greenhouse.ts';

export const HN_TOS_NOTE = 'Data via Hacker News "Who is hiring?" (Algolia HN Search API) — link to the HN thread';
const MAX_PAGES = 3;

export interface HnComment {
  objectID: string;
  author?: string;
  comment_text?: string | null;
  created_at?: string;
  parent_id?: number | string | null;
  story_id?: number | string | null;
  storyTitle?: string;
}

interface AlgoliaPage<T> {
  hits?: T[];
  nbPages?: number;
}

export interface HnHeader {
  company?: string;
  title?: string;
  locations: string[];
  remote?: 'remote' | 'hybrid' | 'onsite';
  employment?: string;
  salary?: string;
}

const ROLE_WORDS =
  /\b(engineer|engineers|developer|developers|scientist|designer|manager|lead|architect|analyst|researcher|devops|sre|founder|cto|ceo|sales|recruiter|director|head of|product|intern|programmer|specialist|consultant|officer|vp|swe|mle|staff|principal|senior|junior)\b/i;
const EMPLOYMENT = /\b(full[- ]?time|part[- ]?time|contract|internship|intern|freelance|permanent)\b/i;
const SALARY = /[$€£]\s?\d|\b\d{2,3}\s?k\b|\bsalary\b|\bequity\b|\bOTE\b/i;
const VISA = /^\s*(visa|relocation|h1b|no visa|will relocate|visa\/relocation)\b/i;

/** Plain text of an HN comment: `<p>` starts a new paragraph; links keep their href text. */
export function commentToText(html: string): string {
  return htmlToText(html.replace(/<p>/gi, '\n').replace(/<pre><code>/gi, '\n'));
}

/** Best-effort parse of the conventional "Company | Role | Location | REMOTE | salary" first line. */
export function parseHeader(firstLine: string): HnHeader {
  const line = firstLine.replace(/\s*\(\s*https?:[^)]*\)/g, '').trim();
  const parts = line
    .split(/\s+\|\s+|\s*\|\s*/)
    .map((p) => p.trim())
    .filter((p) => p && !/^https?:\/\//i.test(p));
  const out: HnHeader = { locations: [] };
  if (parts.length < 2) {
    const m = /^(.{2,60}?)\s+(?:is|are)\s+hiring\b/i.exec(line);
    if (m) out.company = m[1]!.trim();
    const rp = inferRemotePolicy([line]);
    if (rp !== 'unknown' && /\b(remote|onsite|on-site|hybrid)\b/i.test(line)) out.remote = rp;
    return out;
  }
  out.company = parts[0]!.replace(/\s*\(.*?\)\s*$/, '').trim() || parts[0];
  for (const part of parts.slice(1)) {
    const flag = /\b(remote|onsite|on-site|hybrid|in[- ]office)\b/i.exec(part);
    if (flag) {
      const f = flag[1]!.toLowerCase();
      const policy = f === 'remote' ? 'remote' : f === 'hybrid' ? 'hybrid' : 'onsite';
      // "REMOTE (US)" / "Remote - Canada": the whole part is also a location; a bare "REMOTE" is not.
      if (!out.remote || policy === 'remote') out.remote = policy;
      const rest = part.replace(/\b(remote|onsite|on-site|hybrid|in[- ]office)\b/gi, '').replace(/[()\-–:,/]/g, ' ').trim();
      if (rest) out.locations.push(part);
      continue;
    }
    if (VISA.test(part)) continue;
    if (SALARY.test(part) && !out.salary) {
      out.salary = part;
      continue;
    }
    if (EMPLOYMENT.test(part) && part.length < 40 && !ROLE_WORDS.test(part.replace(EMPLOYMENT, ''))) {
      out.employment ??= part;
      continue;
    }
    if (!out.title && ROLE_WORDS.test(part)) {
      out.title = part;
      continue;
    }
    out.locations.push(part);
  }
  out.locations = dedupe(out.locations);
  return out;
}

const HN_HOST = /(^|\.)ycombinator\.com$/i;

export function firstExternalLink(html: string): string | undefined {
  for (const m of html.matchAll(/href="([^"]+)"/gi)) {
    const href = decodeEntities(m[1]!);
    try {
      const u = new URL(href);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !HN_HOST.test(u.hostname)) return u.href;
    } catch {
      // not an absolute URL
    }
  }
  return undefined;
}

export const hnSource: JobSource = {
  kind: 'hn_whoishiring',
  strategy: 'api',

  async *discover(ctx: SourceContext): AsyncIterable<RawJobRef> {
    const stories = await getJson<AlgoliaPage<{ objectID: string; title?: string }>>(
      ctx.http,
      'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&query=who%20is%20hiring',
      'hn story search',
      { validate: (b) => !!b && Array.isArray((b as AlgoliaPage<unknown>).hits) },
    );
    const story = stories.hits!.find((h) => /^ask hn:\s*who is hiring\?/i.test(h.title ?? ''));
    if (!story) throw new Error('hn: no "Who is hiring?" story found');
    const storyId = String(story.objectID);
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `https://hn.algolia.com/api/v1/search?tags=comment,story_${storyId}&hitsPerPage=1000${page ? `&page=${page}` : ''}`;
      const body = await getJson<AlgoliaPage<HnComment>>(ctx.http, url, `hn comments page ${page}`, {
        validate: (b) => !!b && Array.isArray((b as AlgoliaPage<unknown>).hits),
      });
      for (const c of body.hits!) {
        if (String(c.parent_id) !== storyId) continue; // top-level comments only; replies are not postings
        if (!c.comment_text || seen.has(c.objectID)) continue; // deleted/dead comments have no text
        seen.add(c.objectID);
        // Replies-as-postings, "Ask HN" chatter and free-form comments without a "Company | Role | ..." header
        // have neither a company nor a role: skip them rather than create an empty "See posting" job.
        const header = parseHeader(commentToText(c.comment_text).split('\n').find((l) => l.trim()) ?? '');
        if (!header.company && !header.title) continue;
        yield { sourceJobId: String(c.objectID), url: `https://news.ycombinator.com/item?id=${c.objectID}`, inline: { ...c, storyTitle: story.title } };
      }
      if (page + 1 >= (body.nbPages ?? 1)) break;
    }
  },

  async fetch(ref: RawJobRef): Promise<RawJob> {
    if (ref.inline === undefined) throw new Error('hn refs always carry inline payloads');
    return { ref, payload: ref.inline, fetchedAt: new Date().toISOString() };
  },

  extract(raw: RawJob, ctx): CanonicalJob {
    const c = raw.payload as HnComment;
    const at = ctx.now().toISOString();
    const source = 'hn:whoishiring';
    const api = (path: string): ProvenanceEntry => ({ source, method: 'api_field', path, at });
    const rx = (path: string): ProvenanceEntry => ({ source, method: 'regex', path, at });

    const html = c.comment_text ?? '';
    const text = commentToText(html);
    const firstLine = text.split('\n').find((l) => l.trim()) ?? '';
    const h = parseHeader(firstLine);
    const company = h.company || c.author || 'Unknown company';
    const title = h.title || 'See posting';
    const locations = h.locations;
    const country = inferCountry(locations);
    const remotePolicy = h.remote ?? inferRemotePolicy([firstLine]);
    const externalUrl = firstExternalLink(html);
    const postedIso = toIso(c.created_at);
    const itemUrl = `https://news.ycombinator.com/item?id=${c.objectID}`;

    const provenance: Record<string, ProvenanceEntry> = {
      sourceJobId: api('objectID'),
      title: h.title ? rx('comment_text first line') : { source: 'derived', method: 'derived', path: 'fallback: "See posting"', at },
      company: h.company ? rx('comment_text first line') : api('author'),
      url: { source, method: 'derived', path: 'news.ycombinator.com/item?id=objectID', at },
      locations: rx('comment_text first line'),
      remotePolicy: rx('comment_text first line'),
      seniority: { source: 'derived', method: 'regex', path: 'title', at },
      descriptionText: { source, method: 'html_parse', path: 'comment_text', at },
      descriptionHtml: api('comment_text'),
      attribution: { source, method: 'derived', path: HN_TOS_NOTE, at },
    };
    if (country) provenance.country = { source: 'derived', method: 'regex', path: 'comment_text first line', at };
    if (externalUrl) provenance.applicationUrl = rx('comment_text first external link');
    if (postedIso) provenance.postedAt = api('created_at');
    if (h.employment) provenance.employmentType = rx('comment_text first line');

    return {
      sourceKind: 'hn_whoishiring',
      sourceJobId: String(c.objectID),
      company,
      title,
      descriptionText: text,
      descriptionHtml: html || undefined,
      url: itemUrl,
      applicationUrl: externalUrl,
      locations,
      country,
      remotePolicy,
      employmentType: employmentFromText(h.employment),
      seniority: inferSeniority(title),
      technologies: [],
      postedAt: postedIso,
      discoveryMethod: 'api',
      provenance,
    };
  },
};
