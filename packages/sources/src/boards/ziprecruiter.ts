import { abs, clean, firstDefined, fromJsonLd, parseHtml, txt, type BoardPlatformSpec, type JobDetail, type ResultCard } from './platform.ts';
import { decodeZipRecruiterApply } from './links.ts';
import type { PlannedQuery } from '../queries.ts';

/** ZipRecruiter (signed in). SELECTORS ARE GUESSES until the first live test. */
export const ZIPRECRUITER_SELECTORS = {
  cardRoot: ['article.job_result_two_pane', 'div.job_result_two_pane_v2', '[data-testid="job-card"]', 'article[id^="job-card-"]', 'article.job_result'],
  cardLink: ['a[href*="/c/"][href*="/Job/"]', 'a[href*="/jobs/"]', 'a.job_link', 'a[href*="lvk="]'],
  cardTitle: ['[data-testid="job-card-title"]', 'h2.job_title', 'h2', 'a.job_link'],
  cardCompany: ['[data-testid="job-card-company"]', 'a.company_name', '.job_org'],
  cardLocation: ['[data-testid="job-card-location"]', '.job_loc', 'p.location'],
  title: ['h1[data-testid="job-title"]', 'h1.job_title', 'h1'],
  company: ['[data-testid="company-name"]', 'a.hiring_company_text', '.hiring_company_text', '.job_org'],
  location: ['[data-testid="job-location"]', '.job_loc', '.location'],
  description: ['[data-testid="job-description"]', 'div.job_description', 'div.jobDescriptionSection', '.job_details'],
  posted: ['[data-testid="posted-date"]', '.posted_time', 'time'],
  salary: ['[data-testid="salary"]', '.compensation', '.salary'],
  oneClick: ['[data-testid="one-click-apply"]', 'button.one_click_apply', 'button[aria-label*="1-Click"]', 'button[aria-label*="Quick Apply"]'],
  applyAnchors: ['a[data-testid="apply-button"]', 'a.apply_button', 'a[href*="/apply"]', 'a[aria-label*="Apply"]'],
} as const;

const S = ZIPRECRUITER_SELECTORS;

export function zipHost(country: 'ca' | 'us'): string {
  return country === 'ca' ? 'www.ziprecruiter.ca' : 'www.ziprecruiter.com';
}

export function ziprecruiterSearchUrl(q: PlannedQuery): string {
  const p = new URLSearchParams({ search: q.term, location: q.location ?? (q.country === 'ca' ? 'Canada' : 'United States'), days: '5' });
  if (!q.location) p.set('refine_by_location_type', 'only_remote');
  return `https://${zipHost(q.country)}/jobs-search?${p.toString()}`;
}

/** Stable id from a ZipRecruiter job URL: the last path segment / lvk / jid param. */
export function zipJobId(href: string | undefined | null): string | undefined {
  if (!href) return undefined;
  try {
    const u = new URL(href, 'https://www.ziprecruiter.com');
    const q = u.searchParams.get('lvk') ?? u.searchParams.get('jid') ?? u.searchParams.get('job_id');
    if (q) return q;
    const segs = u.pathname.split('/').filter(Boolean);
    const i = segs.indexOf('Job');
    if (i > 0 && segs[i + 1]) return `${segs[i - 1]}/${segs[i + 1]}`.toLowerCase();
    const last = segs[segs.length - 1];
    return last && last.length >= 6 ? last : undefined;
  } catch {
    return undefined;
  }
}

export function parseZipRecruiterResults(html: string, baseUrl: string): ResultCard[] {
  const root = parseHtml(html);
  const out = new Map<string, ResultCard>();
  for (const sel of S.cardRoot) {
    for (const el of root.querySelectorAll(sel)) {
      const a = S.cardLink.map((s) => el.querySelector(s)).find(Boolean);
      const url = abs(a?.getAttribute('href') ?? undefined, baseUrl);
      const id = el.getAttribute('data-job-id') ?? zipJobId(url);
      if (!id || !url || out.has(id)) continue;
      out.set(id, { id, url, title: txt(el, [...S.cardTitle]), company: txt(el, [...S.cardCompany]), location: txt(el, [...S.cardLocation]) });
    }
  }
  return [...out.values()];
}

export function parseZipRecruiterDetail(html: string, url: string): JobDetail {
  const root = parseHtml(html);
  const dom: Partial<JobDetail> = {
    title: txt(root, [...S.title]),
    company: txt(root, [...S.company]),
    location: txt(root, [...S.location]),
    descriptionHtml: S.description.map((s) => root.querySelector(s)?.innerHTML).find((h) => h && h.trim()),
    postedText: txt(root, [...S.posted]),
    salaryText: txt(root, [...S.salary]),
  };
  const head = `${dom.location ?? ''} ${dom.title ?? ''}`;
  if (/\bremote\b/i.test(head)) dom.workplaceText = 'Remote';
  else if (/\bhybrid\b/i.test(head)) dom.workplaceText = 'Hybrid';

  let apply: JobDetail['apply'] = { type: 'unknown' };
  if (S.oneClick.some((s) => root.querySelector(s))) apply = { type: 'easy', label: '1-Click Apply' };
  else {
    for (const sel of S.applyAnchors) {
      for (const a of root.querySelectorAll(sel)) {
        const ext = decodeZipRecruiterApply(abs(a.getAttribute('href') ?? undefined, url), url);
        if (ext) return { ...firstDefined<JobDetail>(dom, fromJsonLd(root)), apply: { type: 'external', href: ext, label: clean(a.text) || undefined } };
      }
    }
    const b = S.applyAnchors.map((s) => root.querySelector(s)).find(Boolean);
    if (b) apply = { type: 'external', label: clean(b.text) }; // tracked redirect; not decodable and never followed
  }
  return { ...firstDefined<JobDetail>(dom, fromJsonLd(root)), apply };
}

export const ziprecruiterPlatform: BoardPlatformSpec = {
  kind: 'ziprecruiter',
  label: 'ZipRecruiter',
  loginUrl: 'https://www.ziprecruiter.com/authn/login',
  loggedInCookies: ['zglobalid_auth', 'ziprecruiter_session'],
  loggedInSelectors: ['a[href*="/logout"]', '[data-testid="user-menu"]', 'a[href*="/candidate/account"]'],
  cookieDomains: ['ziprecruiter.com', 'ziprecruiter.ca'],
  searchUrl: ziprecruiterSearchUrl,
  parseResults: parseZipRecruiterResults,
  parseDetail: parseZipRecruiterDetail,
};
