import { parse, type HTMLElement } from 'node-html-parser';
import type { HttpClient } from '@career-ops/core';
import { slugCandidates } from './resolve-apply.ts';

/**
 * Job-alert e-mails (Indeed, ZipRecruiter) as job leads.
 *
 * Both sites put a "verify you are human" check in front of their search pages, so the agent does not browse them.
 * Their alert e-mails, which the candidate subscribes to, list the same postings. Each listing (title, company,
 * location) is looked up on the employer's own job board (Greenhouse / Lever / Ashby public APIs); a board that has
 * the job becomes a normal source and is scanned directly, which brings in the full posting and an apply link.
 * Pure parsing here; I/O only through the polite HttpClient. Nothing is ever fetched from indeed.com / ziprecruiter.
 */

export type AlertSite = 'indeed' | 'ziprecruiter';

export interface AlertListing {
  site: AlertSite;
  title: string;
  company: string;
  location?: string;
  /** The alert's own link (kept for reference only; never fetched). */
  href: string;
}

export const ALERT_SENDERS: Record<AlertSite, RegExp> = {
  indeed: /@(?:[a-z0-9-]+\.)*indeed\.(?:com|ca)\b/i,
  ziprecruiter: /@(?:[a-z0-9-]+\.)*ziprecruiter\.(?:com|ca)\b/i,
};

export function alertSiteOf(from: string): AlertSite | null {
  for (const site of Object.keys(ALERT_SENDERS) as AlertSite[]) if (ALERT_SENDERS[site].test(from)) return site;
  return null;
}

const JOB_LINK: Record<AlertSite, RegExp> = {
  indeed: /indeed\.(?:com|ca)\/(?:rc\/clk|pagead\/clk|viewjob|m\/viewjob|applystart|jobs\/view)|[?&](?:jk|vjk)=[0-9a-f]{8,}/i,
  ziprecruiter: /ziprecruiter\.(?:com|ca)\/(?:ekm|km|k|c|job|jobs|jz|clk)\b|ziprecruiter\.(?:com|ca)\/.*[?&](?:lvk|jid|job_id)=/i,
};

const NOISE = [
  /^(new|easily apply|easy apply|1-click apply|quick apply|urgently hiring|responsive employer|hiring multiple candidates|actively hiring|be an early applicant|apply now|view job|see job|just posted|today|\d+ (day|hour|minute)s? ago|posted .*|active \d+ days? ago)$/i,
  /^[\d.]+\s*(★|stars?|out of 5)?$/i, // ratings
  /^(★|☆)+$/,
  /^\$|\b(per (hour|year|month|annum)|an hour|a year|\/(hr|hour|yr|year))\b/i, // pay
  /^(full[- ]time|part[- ]time|contract|permanent|temporary|internship)\b/i,
  /^[-•·|]+$/,
];
const NAV = /unsubscribe|view (all|more|similar)|see (all|more)|manage (alerts?|settings)|privacy|terms|help cent|sign in|download|app store|google play|edit (this )?alert|^indeed$|^ziprecruiter$|update your/i;

function lines(el: HTMLElement): string[] {
  return el.structuredText
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !NOISE.some((re) => re.test(l)));
}

const looksLikeTitle = (s: string) => s.length >= 4 && s.length <= 140 && /[a-z]/i.test(s) && !NAV.test(s);

/** Listings in one alert e-mail's HTML. Listings without a recognisable title and company are dropped. */
export function parseAlertEmail(site: AlertSite, html: string): AlertListing[] {
  const root = parse(html);
  const out = new Map<string, AlertListing>();
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    if (!JOB_LINK[site].test(decodeURIComponentSafe(href))) continue;
    let own = lines(a);
    if (own.length === 0 || !looksLikeTitle(own[0]!)) continue;
    // The anchor often holds only the title: climb to the smallest block that also holds the company / location
    // and belongs to this one listing (no second job link in it).
    if (own.length < 2) {
      let el: HTMLElement | null = a.parentNode as HTMLElement | null;
      for (let up = 0; el && up < 6; up++, el = el.parentNode as HTMLElement | null) {
        const jobLinks = new Set(el.querySelectorAll('a[href]').map((x) => x.getAttribute('href') ?? '').filter((h) => JOB_LINK[site].test(decodeURIComponentSafe(h))));
        if (jobLinks.size > 1) break;
        const ls = lines(el);
        const at = ls.indexOf(own[0]!);
        if (at >= 0 && ls.length > at + 1) {
          own = ls.slice(at);
          break;
        }
      }
    }
    const [title, company, location] = own;
    if (!title || !company || !looksLikeTitle(company) || company.length > 100) continue;
    const key = `${title.toLowerCase()}|${company.toLowerCase()}`;
    if (!out.has(key)) out.set(key, { site, title, company, location: location && location.length <= 100 ? location : undefined, href });
  }
  return [...out.values()];
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ── employer board lookup ────────────────────────────────────────────────────

export type BoardKind = 'greenhouse' | 'lever' | 'ashby';

export interface BoardMatch {
  kind: BoardKind;
  slug: string;
  /** The matching posting's title on the board. */
  title: string;
}

/** Lowercase, no parentheses / punctuation / level words, so "Sr. AI Engineer (Remote)" ~ "Senior AI Engineer". */
export function normTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\bsr\b\.?/g, 'senior')
    .replace(/\bjr\b\.?/g, 'junior')
    .replace(/[^a-z0-9+#]+/g, ' ')
    .replace(/\b(remote|hybrid|canada|toronto|us|usa|onsite|on site)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function titlesMatch(a: string, b: string): boolean {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 8 && long.includes(short) && short.length / long.length >= 0.6;
}

const BOARD_URL: Record<BoardKind, (slug: string) => string> = {
  greenhouse: (s) => `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(s)}/jobs`,
  lever: (s) => `https://api.lever.co/v0/postings/${encodeURIComponent(s)}?mode=json`,
  ashby: (s) => `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(s)}`,
};

function boardTitles(kind: BoardKind, body: unknown): string[] {
  if (kind === 'lever') return Array.isArray(body) ? body.map((j) => String((j as { text?: unknown }).text ?? '')) : [];
  const jobs = (body as { jobs?: unknown } | null)?.jobs;
  return Array.isArray(jobs) ? jobs.map((j) => String((j as { title?: unknown }).title ?? '')) : [];
}

/**
 * Find the employer's public Greenhouse / Lever / Ashby board that lists this title. Tries the company's likely
 * slugs on each system; at most `maxRequests` requests. Blocks (403/429) propagate so the caller can stop.
 */
export async function findOnEmployerBoard(http: HttpClient, company: string, title: string, maxRequests = 9): Promise<BoardMatch | null> {
  let used = 0;
  for (const slug of slugCandidates(company).slice(0, 3)) {
    for (const kind of ['greenhouse', 'ashby', 'lever'] as BoardKind[]) {
      if (used++ >= maxRequests) return null;
      const res = await http.get(BOARD_URL[kind](slug), { headers: { accept: 'application/json' } });
      if (res.status < 200 || res.status >= 300) continue;
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        continue;
      }
      const hit = boardTitles(kind, body).find((t) => titlesMatch(t, title));
      if (hit) return { kind, slug, title: hit };
    }
  }
  return null;
}
