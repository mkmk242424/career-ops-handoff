import { abs, clean, firstDefined, fromJsonLd, parseHtml, queryTerm, txt, type BoardPlatformSpec, type JobDetail, type ResultCard } from './platform.ts';
import { decodeLinkedInApply } from './links.ts';

/**
 * LinkedIn (signed in). ALL SELECTORS ARE GUESSES until the first live test; they are listed in one place so they can
 * be fixed quickly. Where possible we fall back to structural signals (href patterns, data attributes, JSON-LD).
 */
export const LINKEDIN_SELECTORS = {
  // results
  cardRoot: ['li[data-occludable-job-id]', 'div[data-job-id]', 'div.job-card-container', 'li.jobs-search-results__list-item', 'div.base-card', 'div.job-search-card'],
  cardLink: ['a.job-card-list__title', 'a.job-card-container__link', 'a[href*="/jobs/view/"]'],
  cardTitle: ['a.job-card-list__title', '.job-card-list__title', 'a.job-card-container__link', 'h3.base-search-card__title'],
  cardCompany: ['.artdeco-entity-lockup__subtitle', '.job-card-container__primary-description', 'h4.base-search-card__subtitle'],
  cardLocation: ['.job-card-container__metadata-wrapper li', '.job-card-container__metadata-item', '.artdeco-entity-lockup__caption', '.job-search-card__location'],
  // detail
  title: ['.job-details-jobs-unified-top-card__job-title h1', '.job-details-jobs-unified-top-card__job-title', 'h1.t-24', 'h1'],
  company: ['.job-details-jobs-unified-top-card__company-name a', '.job-details-jobs-unified-top-card__company-name', '.topcard__org-name-link'],
  primary: ['.job-details-jobs-unified-top-card__primary-description-container', '.job-details-jobs-unified-top-card__tertiary-description-container', '.topcard__flavor-row'],
  posted: ['time', '.posted-time-ago__text'],
  description: ['#job-details', '.jobs-description__content', '.jobs-box__html-content', '.show-more-less-html__markup', '.description__text'],
  applyButton: ['button.jobs-apply-button', 'a.jobs-apply-button', 'button[aria-label*="Apply"]', 'a[aria-label*="Apply"]'],
  applyAnchors: ['a[href*="externalApply"]', 'a[href*="/safety/go"]', 'a.jobs-apply-button[href]', 'a[data-tracking-control-name*="apply"][href]'],
  insights: ['.job-details-fit-level-preferences button', '.job-details-jobs-unified-top-card__job-insight'],
  // 2026 "search-results" UI (obfuscated classes; verified live 2026-10-07): stable componentkey / data-testid hooks.
  newCardRoot: '[componentkey^="job-card-component-ref-"]',
  newDescription: ['[componentkey^="JobDetails_AboutTheJob_"] [data-testid="expandable-text-box"]', '[data-testid="expandable-text-box"]'],
} as const;

const S = LINKEDIN_SELECTORS;

export function linkedinJobId(s: string | undefined | null): string | undefined {
  if (!s) return undefined;
  return /\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/.exec(s)?.[1] ?? /currentJobId=(\d{6,})/.exec(s)?.[1] ?? /urn:li:(?:fs_normalized_)?jobPosting:(\d{6,})/.exec(s)?.[1];
}

export function linkedinSearchUrl(q: ReturnType<typeof queryTerm>): string {
  // f_AL=true: Easy Apply jobs only. External-apply LinkedIn jobs land on employer ATS forms that mostly end in a human
  // check (emailed code, CAPTCHA), while Easy Apply is filled and sent inside LinkedIn; the daily view cap goes to those.
  const p = new URLSearchParams({ keywords: q.term, location: q.place, f_TPR: 'r259200', f_AL: 'true', sortBy: 'DD' });
  if (q.remote) p.set('f_WT', '2');
  return `https://www.linkedin.com/jobs/search/?${p.toString()}`;
}

export function parseLinkedInResults(html: string, baseUrl: string): ResultCard[] {
  const root = parseHtml(html);
  const out = new Map<string, ResultCard>();
  const roots = S.cardRoot.flatMap((s) => root.querySelectorAll(s));
  for (const el of roots) {
    const id = linkedinJobId(el.getAttribute('data-occludable-job-id') ?? el.getAttribute('data-job-id') ?? undefined) ?? el.getAttribute('data-occludable-job-id') ?? el.getAttribute('data-job-id') ?? linkedinJobId(el.getAttribute('data-entity-urn')) ?? linkedinJobId(el.querySelector('a[href*="/jobs/view/"]')?.getAttribute('href'));
    if (!id || !/^\d+$/.test(id) || out.has(id)) continue;
    out.set(id, {
      id,
      url: `https://www.linkedin.com/jobs/view/${id}/`,
      title: txt(el, [...S.cardTitle]),
      company: txt(el, [...S.cardCompany]),
      location: txt(el, [...S.cardLocation]),
    });
  }
  // 2026 UI: <div componentkey="job-card-component-ref-<id>"> with <p> title (first span), <p> company, <p> location.
  for (const el of root.querySelectorAll(S.newCardRoot)) {
    const id = /job-card-component-ref-(\d{6,})/.exec(el.getAttribute('componentkey') ?? '')?.[1];
    if (!id || out.has(id)) continue;
    const ps = el.querySelectorAll('p');
    const title = clean(ps[0]?.querySelector('span')?.text ?? ps[0]?.text ?? '').replace(/\s*\(Verified job\)\s*$/i, '').replace(/^Selected,\s*/i, '');
    out.set(id, { id, url: `https://www.linkedin.com/jobs/view/${id}/`, title: title || undefined, company: clean(ps[1]?.text ?? '') || undefined, location: clean(ps[2]?.text ?? '') || undefined });
  }
  // Structural fallback: any job link on the page.
  for (const a of root.querySelectorAll('a[href*="/jobs/view/"]')) {
    const id = linkedinJobId(abs(a.getAttribute('href'), baseUrl));
    if (!id || out.has(id)) continue;
    out.set(id, { id, url: `https://www.linkedin.com/jobs/view/${id}/`, title: clean(a.text) || undefined });
  }
  return [...out.values()];
}

export function parseLinkedInDetail(html: string, url: string): JobDetail {
  const root = parseHtml(html);
  const primary = txt(root, [...S.primary]);
  // "Toronto, Ontario, Canada · 3 days ago · 42 applicants"
  const parts = (primary ?? '').split(/[·•]/).map(clean).filter(Boolean);
  const dom: Partial<JobDetail> = {
    title: txt(root, [...S.title]),
    company: txt(root, [...S.company]),
    location: parts[0],
    postedText: parts.find((p) => /ago|just now|today|yesterday|reposted/i.test(p)),
    postedAt: root.querySelector(S.posted[0])?.getAttribute('datetime') ?? undefined,
    descriptionHtml: S.description.map((s) => root.querySelector(s)?.innerHTML).find((h) => h && h.trim()),
  };
  const insights = [...S.insights.flatMap((s) => root.querySelectorAll(s))].map((e) => clean(e.text)).join(' | ');
  if (/\bremote\b/i.test(insights)) dom.workplaceText = 'Remote';
  else if (/\bhybrid\b/i.test(insights)) dom.workplaceText = 'Hybrid';
  else if (/\bon-?site\b/i.test(insights)) dom.workplaceText = 'On-site';
  if (/full-?time|part-?time|contract|internship|temporary/i.test(insights)) dom.employmentText = insights;
  const sal = /\$\s?[\d,.]+[Kk]?(?:\/yr|\/hr)?\s*(?:-|–|to)\s*\$\s?[\d,.]+[Kk]?(?:\/yr|\/hr)?/.exec(insights);
  if (sal) dom.salaryText = sal[0];

  // Apply: external link in the DOM (decode, never click) / button label.
  let apply: JobDetail['apply'] = { type: 'unknown' };
  for (const sel of S.applyAnchors) {
    for (const a of root.querySelectorAll(sel)) {
      const href = abs(a.getAttribute('href'), url);
      const ext = decodeLinkedInApply(href, url);
      if (ext) {
        apply = { type: 'external', href: ext, label: clean(a.text) || undefined };
        break;
      }
    }
    if (apply.type !== 'unknown') break;
  }
  if (apply.type === 'unknown') {
    for (const sel of S.applyButton) {
      const b = root.querySelector(sel);
      if (!b) continue;
      const label = clean(`${b.getAttribute('aria-label') ?? ''} ${b.text}`);
      if (/easy apply/i.test(label)) apply = { type: 'easy', label };
      else if (/apply/i.test(label)) apply = { type: 'external', label }; // external, href not exposed in the DOM
      break;
    }
  }
  // 2026 UI fallbacks: <title> "Title | Company | LinkedIn", description by data-testid, the "Location · Reposted 3 days ago · …"
  // line, and the workplace / employment-type chips as exact-text spans.
  const titleParts = clean(root.querySelector('title')?.text ?? '').split(' | ');
  if (titleParts.length >= 3 && titleParts.at(-1) === 'LinkedIn') {
    dom.title ??= titleParts.slice(0, -2).join(' | ');
    dom.company ??= titleParts.at(-2);
  }
  dom.descriptionHtml ??= S.newDescription.map((s) => root.querySelector(s)?.innerHTML).find((h) => h && h.trim());
  if (!dom.location || !dom.postedText) {
    const SEP = /[·•]/;
    const line = root.querySelectorAll('p').map((p) => clean(p.text)).find((t) => SEP.test(t) && /\bago\b|just now|today|yesterday/i.test(t));
    const bits = (line ?? '').split(SEP).map(clean).filter(Boolean);
    dom.location ??= bits[0];
    dom.postedText ??= bits.find((b) => /ago|just now|today|yesterday|reposted/i.test(b));
  }
  const chips = root.querySelectorAll('span').map((e) => clean(e.text));
  dom.workplaceText ??= chips.find((t) => /^(remote|hybrid|on-?site)$/i.test(t));
  dom.employmentText ??= chips.find((t) => /^(full-?time|part-?time|contract|internship|temporary)$/i.test(t));
  const merged = firstDefined<JobDetail>(dom, fromJsonLd(root));
  return { ...merged, apply };
}

export const linkedinPlatform: BoardPlatformSpec = {
  kind: 'linkedin',
  label: 'LinkedIn',
  loginUrl: 'https://www.linkedin.com/login',
  loggedInCookies: ['li_at'],
  loggedInSelectors: ['#global-nav', 'nav.global-nav', '.global-nav__me', 'a[href*="/feed/"]'],
  cookieDomains: ['linkedin.com'],
  searchUrl: (q) => linkedinSearchUrl(queryTerm(q)),
  parseResults: parseLinkedInResults,
  parseDetail: parseLinkedInDetail,
};
