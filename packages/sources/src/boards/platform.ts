import { parse, type HTMLElement } from 'node-html-parser';
import type { PlannedQuery } from '../queries.ts';
import type { BoardPlatform } from './guard.ts';

export interface ResultCard {
  id: string;
  /** Absolute job-detail URL on the platform. */
  url: string;
  title?: string;
  company?: string;
  location?: string;
}

export type ApplyKind = 'external' | 'easy' | 'unknown';

export interface JobDetail {
  title?: string;
  company?: string;
  location?: string;
  postedAt?: string;
  /** Relative text ("3 days ago"), converted to a date at extract time. */
  postedText?: string;
  descriptionHtml?: string;
  descriptionText?: string;
  employmentText?: string;
  salaryText?: string;
  workplaceText?: string;
  apply: { type: ApplyKind; href?: string; label?: string };
}

export interface BoardPlatformSpec {
  kind: BoardPlatform;
  label: string;
  /** Where `npm run connect` opens the browser. */
  loginUrl: string;
  /** Cookie names whose presence on the platform domain means "signed in" (guesses, see docs). */
  loggedInCookies: string[];
  /** Selectors that exist only when signed in (second signal). */
  loggedInSelectors: string[];
  cookieDomains: string[];
  searchUrl(q: PlannedQuery): string;
  parseResults(html: string, baseUrl: string): ResultCard[];
  parseDetail(html: string, url: string): JobDetail;
}

export const clean = (s: string | undefined | null): string => (s ?? '').replace(/\s+/g, ' ').trim();

export function txt(root: HTMLElement, selectors: string[]): string | undefined {
  for (const s of selectors) {
    const el = root.querySelector(s);
    const t = clean(el?.text);
    if (t) return t;
  }
  return undefined;
}

export function attr(root: HTMLElement, selectors: string[], name: string): string | undefined {
  for (const s of selectors) {
    const v = root.querySelector(s)?.getAttribute(name);
    if (v) return v;
  }
  return undefined;
}

export function abs(href: string | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    return new URL(href, base).href;
  } catch {
    return undefined;
  }
}

/** schema.org JobPosting from ld+json blocks (public/guest renderings carry it; used as a fallback). */
export function jsonLdJob(root: HTMLElement): Record<string, unknown> | undefined {
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const v = JSON.parse(s.text) as unknown;
      const list = Array.isArray(v) ? v : [v];
      for (const o of list) {
        if (o && typeof o === 'object' && (o as { '@type'?: unknown })['@type'] === 'JobPosting') return o as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed block */
    }
  }
  return undefined;
}

export function fromJsonLd(root: HTMLElement): Partial<JobDetail> {
  const j = jsonLdJob(root);
  if (!j) return {};
  const org = j.hiringOrganization as { name?: string } | undefined;
  const loc = j.jobLocation as { address?: { addressLocality?: string; addressRegion?: string; addressCountry?: string | { name?: string } } } | undefined;
  const a = Array.isArray(loc) ? (loc[0] as typeof loc)?.address : loc?.address;
  const country = typeof a?.addressCountry === 'string' ? a.addressCountry : a?.addressCountry?.name;
  const location = [a?.addressLocality, a?.addressRegion, country].filter(Boolean).join(', ');
  const out: Partial<JobDetail> = {};
  if (typeof j.title === 'string') out.title = clean(j.title);
  if (org?.name) out.company = clean(org.name);
  if (location) out.location = location;
  if (typeof j.datePosted === 'string') out.postedAt = j.datePosted;
  if (typeof j.description === 'string') out.descriptionHtml = j.description;
  if (typeof j.employmentType === 'string') out.employmentText = j.employmentType;
  if (j.jobLocationType === 'TELECOMMUTE') out.workplaceText = 'Remote';
  return out;
}

export function parseHtml(html: string): HTMLElement {
  return parse(html);
}

/** Merge: first defined value wins (DOM selectors first, JSON-LD after). */
export function firstDefined<T extends object>(...parts: Partial<T>[]): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const p of parts) for (const [k, v] of Object.entries(p)) if (out[k] === undefined && v !== undefined && v !== '') out[k] = v;
  return out as Partial<T>;
}

export function queryTerm(q: PlannedQuery): { term: string; place: string; remote: boolean } {
  if (q.location) return { term: q.term, place: q.location, remote: q.remote && !q.location };
  return { term: q.term, place: q.country === 'ca' ? 'Canada' : 'United States', remote: true };
}
