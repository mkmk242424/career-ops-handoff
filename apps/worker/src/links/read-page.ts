// Open one pasted link in its board's signed-in browser profile and read the posting: title, company, location,
// description, and where Apply goes (the board's own form, or the employer's site). Read-only: the only click is the
// board's "Apply on company site" button, to learn its destination; the tab it opens is closed at once.
// A login wall, CAPTCHA or Cloudflare check is reported, never worked around.
import type { Page } from 'playwright';
import {
  clean,
  detectAtsFromUrl,
  detectChallenge,
  fromJsonLd,
  htmlToText,
  parseHtml,
  parseIndeedDetail,
  parseLinkedInDetail,
  parseZipRecruiterDetail,
  type Challenge,
  type JobDetail,
} from '@career-ops/sources';
import type { ClassifiedLink } from './classify.ts';

export interface LinkPage {
  detail: JobDetail;
  /** Where the application happens: the board job page (native apply) or the employer / ATS URL. Null = not found. */
  applyUrl: string | null;
  /** True when the board's own form is used (LinkedIn Easy Apply, Indeed Apply, ZipRecruiter 1-Click). */
  native: boolean;
}

export type LinkRead = { ok: true; page: LinkPage } | { ok: false; challenge: Challenge };

const BOARD_HOST = /(^|\.)(linkedin|indeed|ziprecruiter|glassdoor|google)\./i;

function isExternal(href: string | undefined | null): href is string {
  if (!href) return false;
  try {
    const u = new URL(href);
    return /^https?:$/.test(u.protocol) && !BOARD_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/** Google for Jobs: the panel's "Apply on <site>" links; an ATS link wins over a job-board copy. */
export function googleApplyLinks(html: string): string[] {
  const root = parseHtml(html);
  const hrefs = root
    .querySelectorAll('a[href]')
    .filter((a) => /^\s*apply\b/i.test(a.text) || /apply on/i.test(a.getAttribute('aria-label') ?? ''))
    .map((a) => a.getAttribute('href') ?? '')
    .map((h) => {
      try {
        const u = new URL(h, 'https://www.google.com');
        return u.hostname.endsWith('google.com') && u.searchParams.get('url') ? u.searchParams.get('url')! : u.href;
      } catch {
        return '';
      }
    })
    .filter(isExternal);
  const unique = [...new Set(hrefs)];
  return [...unique.filter((h) => detectAtsFromUrl(h)), ...unique.filter((h) => !detectAtsFromUrl(h))];
}

/** Common containers for the posting itself, so the application form is not read as part of the job description. */
const DESCRIPTION_SELECTORS = [
  '#job-details',
  '.job__description',
  '[data-testid="job-description"]',
  '[data-qa="job-description"]',
  '[class*="job-description"]',
  '[class*="jobDescription"]',
  '.posting-page .content',
];

/** Direct employer page: JSON-LD when it exists, else the usual ATS description container (never the whole page). */
export function directDetail(html: string, _url: string): JobDetail {
  const root = parseHtml(html);
  const ld = fromJsonLd(root);
  const descEl = DESCRIPTION_SELECTORS.map((s) => root.querySelector(s)).find((el) => el !== null);
  const descriptionHtml = ld.descriptionHtml ?? descEl?.innerHTML;
  const descriptionText = ld.descriptionText ?? (descriptionHtml ? htmlToText(descriptionHtml) : undefined);
  const titleTag = clean(root.querySelector('title')?.text);
  // "Job Application for <role> at <company>" / "<role> at <company>"
  const titleAtCompany = /^(?:job application for|apply for|apply to)?\s*(.+?)\s+at\s+(.+)$/i.exec(titleTag);
  const logoAlt = clean(root.querySelector('img[alt$=" Logo"], .logo img[alt]')?.getAttribute('alt'));
  const text = (s: string | undefined): string | undefined => clean(s) || undefined;
  const location = ld.location ?? text(root.querySelector('.job__location, [data-testid="job-location"], [class*="job-location"], [class*="jobLocation"]')?.text);
  const company =
    ld.company ??
    text(root.querySelector('[data-testid="company-name"], .company-name')?.text) ??
    text(titleAtCompany?.[2]?.replace(/\s*\|.*$/, '')) ??
    text(logoAlt.replace(/\s+logo$/i, ''));
  return {
    ...ld,
    title: ld.title ?? text(root.querySelector('h1')?.text) ?? text(titleTag),
    company,
    location,
    descriptionHtml,
    descriptionText,
    apply: { type: 'unknown' },
  };
}

function detailFor(link: ClassifiedLink, html: string, url: string): JobDetail {
  if (link.kind === 'linkedin') return parseLinkedInDetail(html, url);
  if (link.kind === 'indeed') return parseIndeedDetail(html, url);
  if (link.kind === 'ziprecruiter') return parseZipRecruiterDetail(html, url);
  return directDetail(html, url);
}

/** Click the board's external Apply button and read the URL of the tab it opens (closed right away). */
async function externalApplyTarget(page: Page): Promise<string | null> {
  const btn = page
    .getByRole('button', { name: /^apply( on company (site|website))?$/i })
    .or(page.getByRole('link', { name: /^apply( on company (site|website))?$/i }))
    .first();
  if (!(await btn.isVisible().catch(() => false))) return null;
  const popup = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
  await btn.click({ timeout: 8000 }).catch(() => undefined);
  const opened = await popup;
  if (!opened) return isExternal(page.url()) ? page.url() : null;
  await opened.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => undefined);
  const target = opened.url();
  await opened.close().catch(() => undefined);
  return isExternal(target) ? target : null;
}

export async function readLinkPage(page: Page, link: ClassifiedLink): Promise<LinkRead> {
  const res = await page.goto(link.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  const html = await page.content();
  const challenge = detectChallenge({ url: page.url(), status: res?.status() ?? null, html });
  if (challenge) return { ok: false, challenge };

  const detail = detailFor(link, html, page.url());
  if (!detail.descriptionText && detail.descriptionHtml) detail.descriptionText = htmlToText(detail.descriptionHtml);
  if (!detail.descriptionText) detail.descriptionText = (await page.locator('main').first().innerText({ timeout: 3000 }).catch(() => '')).slice(0, 20_000);

  if (link.kind === 'direct') return { ok: true, page: { detail, applyUrl: link.url, native: false } };
  if (link.kind === 'google') return { ok: true, page: { detail, applyUrl: googleApplyLinks(html)[0] ?? null, native: false } };

  // Job boards: native form, or the employer's site behind the board's Apply button
  if (detail.apply.type === 'easy') return { ok: true, page: { detail, applyUrl: link.url, native: true } };
  if (isExternal(detail.apply.href)) return { ok: true, page: { detail, applyUrl: detail.apply.href, native: false } };
  if (detail.apply.type === 'external') {
    const target = await externalApplyTarget(page);
    return { ok: true, page: { detail, applyUrl: target, native: false } };
  }
  // Unknown: try the board's own form (its adapter reports clearly when there is none)
  return { ok: true, page: { detail, applyUrl: link.url, native: true } };
}
