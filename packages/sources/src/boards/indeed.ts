import { abs, clean, firstDefined, fromJsonLd, parseHtml, txt, type BoardPlatformSpec, type JobDetail, type ResultCard } from './platform.ts';
import { decodeIndeedApply } from './links.ts';
import type { PlannedQuery } from '../queries.ts';

/** Indeed (signed in). SELECTORS ARE GUESSES until the first live test. */
export const INDEED_SELECTORS = {
  cardRoot: ['div.job_seen_beacon', 'td.resultContent', 'li div.cardOutline', 'div[data-testid="slider_item"]'],
  cardLink: ['a.jcs-JobTitle', 'h2.jobTitle a', 'a[data-jk]'],
  cardTitle: ['h2.jobTitle span[title]', 'h2.jobTitle', 'a.jcs-JobTitle'],
  cardCompany: ['[data-testid="company-name"]', 'span.companyName'],
  cardLocation: ['[data-testid="text-location"]', 'div.companyLocation'],
  title: ['h1[data-testid="jobsearch-JobInfoHeader-title"]', 'h1.jobsearch-JobInfoHeader-title', 'h1'],
  company: ['[data-testid="inlineHeader-companyName"]', '[data-company-name="true"]', 'div[data-testid="jobsearch-CompanyInfoContainer"] a'],
  location: ['[data-testid="inlineHeader-companyLocation"]', '[data-testid="job-location"]', 'div[data-testid="jobsearch-JobInfoHeader-companyLocation"]'],
  description: ['#jobDescriptionText', 'div.jobsearch-JobComponent-description'],
  salary: ['#salaryInfoAndJobType span', '[data-testid="jobsearch-OtherJobDetailsContainer"] [aria-label*="Pay"]', '[data-testid="attribute_snippet_testid"]'],
  jobType: ['#salaryInfoAndJobType', '[aria-label="Job type"]'],
  posted: ['span.date', '[data-testid="myJobsStateDate"]', '[data-testid="jobsearch-JobMetadataFooter"]'],
  indeedApply: ['#indeedApplyButton', 'button.indeed-apply-button', '[data-indeed-apply-joburl]', 'button[aria-label*="Easily apply"]'],
  applyBox: ['#applyButtonLinkContainer', '#applyButtonLinkContainer a', 'a[href*="applystart"]', 'a[href*="applyUrl"]', 'button[href]', 'a[aria-label*="company site"]', 'button[aria-label*="company site"]'],
} as const;

const S = INDEED_SELECTORS;

export function indeedHost(country: 'ca' | 'us'): string {
  return country === 'ca' ? 'ca.indeed.com' : 'www.indeed.com';
}

export function indeedSearchUrl(q: PlannedQuery): string {
  const p = new URLSearchParams({ q: q.term, l: q.location ?? (q.country === 'ca' ? 'Canada' : 'United States'), fromage: '3', sort: 'date' });
  // Remote attribute filter (Indeed's own "Remote" facet).
  if (!q.location) p.set('sc', '0kf:attr(DSQF7);');
  return `https://${indeedHost(q.country)}/jobs?${p.toString()}`;
}

export function indeedJobId(s: string | undefined | null): string | undefined {
  if (!s) return undefined;
  return /[?&](?:jk|vjk)=([0-9a-f]{8,})/i.exec(s)?.[1];
}

export function parseIndeedResults(html: string, baseUrl: string): ResultCard[] {
  const root = parseHtml(html);
  let origin = 'https://www.indeed.com';
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    /* keep default */
  }
  const out = new Map<string, ResultCard>();
  const add = (id: string | undefined, el: ReturnType<typeof parseHtml>) => {
    if (!id || out.has(id)) return;
    out.set(id, { id, url: `${origin}/viewjob?jk=${id}`, title: txt(el, [...S.cardTitle]), company: txt(el, [...S.cardCompany]), location: txt(el, [...S.cardLocation]) });
  };
  for (const sel of S.cardRoot) {
    for (const el of root.querySelectorAll(sel)) {
      const link = S.cardLink.map((s) => el.querySelector(s)).find(Boolean);
      add(link?.getAttribute('data-jk') ?? indeedJobId(link?.getAttribute('href')) ?? el.getAttribute('data-jk') ?? undefined, el);
    }
  }
  for (const a of root.querySelectorAll('a[data-jk]')) add(a.getAttribute('data-jk') ?? undefined, a.parentNode as ReturnType<typeof parseHtml>);
  return [...out.values()];
}

export function parseIndeedDetail(html: string, url: string): JobDetail {
  const root = parseHtml(html);
  const dom: Partial<JobDetail> = {
    title: txt(root, [...S.title]),
    company: txt(root, [...S.company]),
    location: txt(root, [...S.location]),
    descriptionHtml: S.description.map((s) => root.querySelector(s)?.innerHTML).find((h) => h && h.trim()),
    postedText: txt(root, [...S.posted]),
  };
  const salaryBlock = txt(root, [...S.salary]);
  if (salaryBlock && /\$/.test(salaryBlock)) dom.salaryText = salaryBlock;
  const jt = txt(root, [...S.jobType]);
  if (jt) dom.employmentText = jt;
  const text = clean(root.text);
  const loc = `${dom.location ?? ''} ${dom.title ?? ''}`;
  if (/\bremote\b/i.test(loc)) dom.workplaceText = 'Remote';
  else if (/\bhybrid\b/i.test(loc)) dom.workplaceText = 'Hybrid';
  void text;

  let apply: JobDetail['apply'] = { type: 'unknown' };
  if (S.indeedApply.some((s) => root.querySelector(s))) apply = { type: 'easy', label: 'Indeed Apply' };
  for (const sel of S.applyBox) {
    for (const a of root.querySelectorAll(sel)) {
      const href = a.getAttribute('href') ?? a.querySelector('a')?.getAttribute('href') ?? undefined;
      const ext = decodeIndeedApply(abs(href, url), url);
      if (ext) return { ...firstDefined<JobDetail>(dom, fromJsonLd(root)), apply: { type: 'external', href: ext, label: clean(a.text) || undefined } };
    }
  }
  if (apply.type === 'unknown') {
    const b = S.applyBox.map((s) => root.querySelector(s)).find(Boolean);
    const label = clean(`${b?.getAttribute('aria-label') ?? ''} ${b?.text ?? ''}`);
    if (/company site|opens in a new tab/i.test(label)) apply = { type: 'external', label }; // href is a /rc/clk tracking redirect (not decodable)
    else if (/apply/i.test(label)) apply = { type: 'external', label };
  }
  return { ...firstDefined<JobDetail>(dom, fromJsonLd(root)), apply };
}

export const indeedPlatform: BoardPlatformSpec = {
  kind: 'indeed',
  label: 'Indeed',
  loginUrl: 'https://secure.indeed.com/auth',
  loggedInCookies: ['PPID', 'CTK_AUTH', 'SOCK'],
  loggedInSelectors: ['[data-gnav-element-name="AccountMenu"]', 'a[href*="/account/logout"]', '[data-gnav-element-name="Profile"]'],
  cookieDomains: ['indeed.com'],
  searchUrl: indeedSearchUrl,
  parseResults: parseIndeedResults,
  parseDetail: parseIndeedDetail,
};
