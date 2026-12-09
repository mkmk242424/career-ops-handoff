// HTML rendering (config/cv-template.html) and PDF output (Playwright Chromium).
//
// Approach: config/cv-template.html is a hand-styled clone of the user's Word resume with {{PLACEHOLDERS}}
// (documented in the comment at the top of the file). We keep ALL of its CSS/layout and only fill the
// placeholders: every HTML comment is stripped, text values are HTML-escaped, section blocks (skills,
// experience, education, ...) are generated with the markup snippets the template documents, and optional
// sections (projects, certifications, highlights) are removed entirely when empty.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeTextForATS } from '@career-ops/core';
import type { CvBullet, CvRole, CvSkillRow, ParsedCv } from './cvParse.ts';

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface RenderContent {
  cv: ParsedCv; // header, education, certifications
  name: string;
  /** Tailored headline; the CV headline when absent. */
  headline?: string;
  summary: string;
  skills: CvSkillRow[];
  roles: Array<{ role: CvRole; bullets: Array<Pick<CvBullet, 'id'> & { text: string }> }>;
  projects: Array<{ role: CvRole; bullets: Array<Pick<CvBullet, 'id'> & { text: string }> }>;
  highlights: Array<{ id: string; text: string }>;
  certifications: Array<{ id: string; text: string }>;
}

const SECTION_TITLES: Record<string, string> = {
  SECTION_SUMMARY: 'Professional Summary',
  SECTION_SKILLS: 'Technical Skills',
  SECTION_EXPERIENCE: 'Professional Experience',
  SECTION_PROJECTS: 'Projects',
  SECTION_EDUCATION: 'Education',
  SECTION_CERTIFICATIONS: 'Certifications',
  SECTION_HIGHLIGHTS: 'Key AI Highlights',
};

function jobBlock(r: CvRole, bullets: Array<{ text: string }>): string {
  const lis = bullets.map((b) => `<li>${esc(b.text)}</li>`).join('');
  return [
    '<div class="job">',
    `<div class="row"><span class="org">${esc(r.org)}</span><span class="meta">${esc(r.location)}</span></div>`,
    `<div class="row"><span class="role">${esc(r.title)}</span><span class="meta">${esc(r.dates)}</span></div>`,
    lis ? `<ul>${lis}</ul>` : '',
    '</div>',
  ].join('\n');
}

/**
 * The resume template. The default is the hand-styled clone at config/cv-template.html; a `name`
 * selects a reference-derived template at config/templates/<name>.html (same {{PLACEHOLDERS}} contract).
 */
export function loadTemplate(rootDir: string, name?: string): string {
  const p = name ? join(rootDir, 'config', 'templates', `${name}.html`) : join(rootDir, 'config', 'cv-template.html');
  if (!existsSync(p)) throw new Error(`${name ? `template "${name}"` : 'config/cv-template.html'} not found under ${rootDir}`);
  return readFileSync(p, 'utf-8').replace(/\r\n/g, '\n');
}

export function renderResumeHtml(template: string, c: RenderContent): string {
  const cv = c.cv;
  const skills = c.skills.map((s) => `<div class="skill-row"><span class="skill-label">${esc(s.label)}:</span> ${esc(s.items.join(', '))}</div>`).join('\n');
  const experience = c.roles.map((r) => jobBlock(r.role, r.bullets)).join('\n');
  const projects = c.projects.map((r) => jobBlock(r.role, r.bullets)).join('\n');
  const education = cv.education
    .map((e) =>
      [
        '<div class="job">',
        `<div class="row"><span class="org">${esc(e.school)}</span><span class="meta">${esc(e.location)}</span></div>`,
        `<div class="row"><span class="role">${esc(e.degree)}</span><span class="meta">${esc(e.dates)}</span></div>`,
        '</div>',
      ].join('\n'),
    )
    .join('\n');
  const plainList = (items: Array<{ text: string }>): string => (items.length ? `<ul class="plain">${items.map((i) => `<li>${esc(i.text)}</li>`).join('')}</ul>` : '');

  const raw: Record<string, string> = {
    SKILLS: skills,
    EXPERIENCE: experience,
    PROJECTS: projects,
    EDUCATION: education,
    CERTIFICATIONS: plainList(c.certifications),
    HIGHLIGHTS: plainList(c.highlights),
  };
  const text: Record<string, string> = {
    LANG: 'en',
    NAME: c.name,
    HEADLINE: c.headline || cv.headline,
    PHONE: cv.phone,
    EMAIL: cv.email,
    LOCATION: cv.location,
    LINKEDIN_URL: cv.linkedin,
    LINKEDIN_DISPLAY: 'LinkedIn Profile',
    SUMMARY_TEXT: c.summary,
    ...SECTION_TITLES,
  };

  let html = template.replace(/<!--[\s\S]*?-->/g, '');
  // optional sections: drop the title and the placeholder when there is no content
  for (const key of ['PROJECTS', 'CERTIFICATIONS', 'HIGHLIGHTS']) {
    if (!raw[key]) {
      html = html.replace(new RegExp(`<div class="section-title">\\s*\\{\\{SECTION_${key}\\}\\}\\s*</div>\\s*\\{\\{${key}\\}\\}`, 'g'), '');
    }
  }
  // no LinkedIn: drop the separator + anchor
  if (!cv.linkedin) html = html.replace(/<span class="sep">[^<]*<\/span>\s*<a href="\{\{LINKEDIN_URL\}\}">[^<]*<\/a>/g, '');

  html = html.replace(/\{\{([A-Z_]+)\}\}/g, (_m, key: string) => {
    if (key in raw) return raw[key]!;
    if (key in text) return esc(text[key]!);
    return '';
  });
  return normalizeTextForATS(html).html;
}

// ── PDF ──────────────────────────────────────────────────────────────────────────────────────────────

export interface PdfResult {
  pdf: Buffer;
  pages: number;
}

/** Renders an HTML document to a PDF. Injectable so tests can fake page counts. */
export interface PdfRenderer {
  render(html: string): Promise<PdfResult>;
  close(): Promise<void>;
}

/** Page geometry for the PDF. Defaults match the original letter / 0.6in output exactly. */
export interface PageSpec {
  format?: 'letter' | 'a4';
  margin?: { top: string; right: string; bottom: string; left: string };
}

const DEFAULT_MARGIN = { top: '0.6in', right: '0.6in', bottom: '0.6in', left: '0.6in' };

/** Page count from the PDF structure (same approach as generate-pdf.mjs). */
export function countPdfPages(pdf: Buffer): number {
  return (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

export function createPlaywrightRenderer(pageSpec: PageSpec = {}): PdfRenderer {
  const format = pageSpec.format ?? 'letter';
  const margin = pageSpec.margin ?? DEFAULT_MARGIN;
  let browserPromise: Promise<any> | null = null;
  const getBrowser = async (): Promise<any> => {
    if (!browserPromise) {
      browserPromise = import('playwright').then((pw) => pw.chromium.launch({ headless: true }));
    }
    return browserPromise;
  };
  return {
    async render(html: string): Promise<PdfResult> {
      const browser = await getBrowser();
      const page = await browser.newPage();
      try {
        await page.setContent(html, { waitUntil: 'networkidle' });
        await page.evaluate('document.fonts.ready');
        const pdf: Buffer = await page.pdf({
          format,
          printBackground: true,
          margin,
          preferCSSPageSize: false,
        });
        return { pdf, pages: countPdfPages(pdf) };
      } finally {
        await page.close();
      }
    },
    async close(): Promise<void> {
      if (!browserPromise) return;
      const b = await browserPromise;
      browserPromise = null;
      await b.close();
    },
  };
}

/** Cover-letter HTML (self-contained, same typography family as the resume template). */
export function renderCoverLetterHtml(args: { name: string; contactLine: string; company: string; date: string; paragraphs: string[] }): string {
  const paras = args.paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n');
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${esc(args.name)} - Cover Letter</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: Arial, Helvetica, "Liberation Sans", sans-serif; font-size: 10.5pt; line-height: 1.4; color: #1A1A1A; background: #fff; }
  .page { padding: 0 0.275in; }
  .name { font-size: 18pt; font-weight: 700; color: #1F4E79; }
  .contact { font-size: 9.5pt; color: #444444; padding-bottom: 3pt; border-bottom: 0.75pt solid #2E75B6; margin-bottom: 14pt; }
  .meta { margin-bottom: 10pt; color: #444444; }
  p { margin-bottom: 9pt; }
</style></head><body><div class="page">
<div class="name">${esc(args.name)}</div>
<div class="contact">${esc(args.contactLine)}</div>
<div class="meta">${esc(args.date)}<br>Hiring Team, ${esc(args.company)}</div>
<p>Dear Hiring Team,</p>
${paras}
<p>Sincerely,<br>${esc(args.name)}</p>
</div></body></html>`;
  return normalizeTextForATS(html).html;
}
