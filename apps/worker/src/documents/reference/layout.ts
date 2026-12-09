// A reference resume's visual layout, captured as structured data, plus a function that turns it
// into a reusable HTML template. The template uses the SAME {{PLACEHOLDERS}} contract as
// config/cv-template.html, so renderResumeHtml() fills it with no changes. Content stays separate
// from design: one LayoutSpec → one template, reused across every application.
import { z } from 'zod';
import type { PageSpec } from '../render.ts';

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** Section keys in the order they appear on the page. */
export const SECTION_KEYS = ['summary', 'skills', 'experience', 'projects', 'education', 'certifications', 'highlights'] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

export const LayoutSpec = z.object({
  pageSize: z.enum(['letter', 'a4']).default('letter'),
  marginsInches: z
    .object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() })
    .default({ top: 0.6, right: 0.6, bottom: 0.6, left: 0.6 }),
  /** Side padding inside the page, on top of the PDF margin (matches the source doc's text width). */
  pagePaddingInches: z.number().default(0.275),
  fontFamily: z.string().default('Arial, Helvetica, "Liberation Sans", sans-serif'),
  baseFontPt: z.number().default(10),
  nameFontPt: z.number().default(24),
  sectionTitlePt: z.number().default(11),
  headingColor: Hex.default('#1F4E79'),
  accentColor: Hex.default('#2E75B6'),
  textColor: Hex.default('#1A1A1A'),
  metaColor: Hex.default('#444444'),
  headerAlign: z.enum(['left', 'center']).default('center'),
  sectionOrder: z.array(z.enum(SECTION_KEYS)).default([...SECTION_KEYS]),
  bulletStyle: z.enum(['disc', 'dash', 'square']).default('disc'),
  lineHeight: z.number().default(1.25),
  dividerUnderSectionTitle: z.boolean().default(true),
});
export type LayoutSpec = z.infer<typeof LayoutSpec>;

const BULLET_GLYPH: Record<LayoutSpec['bulletStyle'], string> = { disc: '\\2022', dash: '\\2013', square: '\\25AA' };

/** PDF page geometry for createPlaywrightRenderer(). */
export function layoutToPageSpec(spec: LayoutSpec): PageSpec {
  const m = spec.marginsInches;
  return { format: spec.pageSize, margin: { top: `${m.top}in`, right: `${m.right}in`, bottom: `${m.bottom}in`, left: `${m.left}in` } };
}

const SECTION_PLACEHOLDER: Record<SectionKey, { title: string; body: string; optional: boolean }> = {
  summary: { title: 'SECTION_SUMMARY', body: '<div class="summary">{{SUMMARY_TEXT}}</div>', optional: false },
  skills: { title: 'SECTION_SKILLS', body: '{{SKILLS}}', optional: false },
  experience: { title: 'SECTION_EXPERIENCE', body: '{{EXPERIENCE}}', optional: false },
  projects: { title: 'SECTION_PROJECTS', body: '{{PROJECTS}}', optional: true },
  education: { title: 'SECTION_EDUCATION', body: '{{EDUCATION}}', optional: false },
  certifications: { title: 'SECTION_CERTIFICATIONS', body: '{{CERTIFICATIONS}}', optional: true },
  highlights: { title: 'SECTION_HIGHLIGHTS', body: '{{HIGHLIGHTS}}', optional: true },
};

/**
 * Build a resume HTML template from a layout spec. Optional sections (projects / certifications /
 * highlights) are emitted as `<div class="section-title">{{SECTION_X}}</div>{{X}}` with only
 * whitespace between, exactly the shape renderResumeHtml's optional-section regex removes when empty.
 */
export function renderTemplateFromLayout(spec: LayoutSpec): string {
  const sections = spec.sectionOrder
    .map((key) => {
      const s = SECTION_PLACEHOLDER[key];
      return `<div class="section-title">{{${s.title}}}</div>\n${s.body}`;
    })
    .join('\n');

  const css = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: ${spec.fontFamily}; font-size: ${spec.baseFontPt}pt; line-height: ${spec.lineHeight}; color: ${spec.textColor}; background: #fff; }
  .page { padding: 0 ${spec.pagePaddingInches}in; }
  .header { text-align: ${spec.headerAlign}; margin-bottom: 10pt; page-break-inside: avoid; }
  .name { font-size: ${spec.nameFontPt}pt; font-weight: 700; color: ${spec.headingColor}; }
  .headline { font-size: ${Math.round(spec.baseFontPt * 1.1)}pt; color: ${spec.accentColor}; margin-top: 2pt; }
  .contact { font-size: ${Math.max(8, spec.baseFontPt - 1)}pt; color: ${spec.metaColor}; margin-top: 3pt; }
  .contact a { color: ${spec.accentColor}; text-decoration: none; }
  .section-title { font-size: ${spec.sectionTitlePt}pt; font-weight: 700; text-transform: uppercase; color: ${spec.headingColor}; margin: 11pt 0 4pt; ${spec.dividerUnderSectionTitle ? `border-bottom: 1pt solid ${spec.accentColor}; padding-bottom: 2pt;` : ''} }
  .summary { margin-bottom: 2pt; }
  .skill-row { margin: 1pt 0; }
  .skill-label { font-weight: 700; color: ${spec.headingColor}; }
  .job { margin: 5pt 0; page-break-inside: avoid; }
  .row { display: flex; justify-content: space-between; }
  .org { font-weight: 700; }
  .role { font-style: italic; color: ${spec.accentColor}; }
  .meta { color: ${spec.metaColor}; white-space: nowrap; padding-left: 10pt; }
  ul { list-style: none; margin: 2pt 0 2pt 14pt; }
  ul.plain { margin-left: 14pt; }
  li { position: relative; margin: 1pt 0; padding-left: 10pt; page-break-inside: avoid; }
  li::before { content: "${BULLET_GLYPH[spec.bulletStyle]}"; position: absolute; left: 0; color: ${spec.accentColor}; }`;

  return `<!DOCTYPE html>
<html lang="{{LANG}}"><head><meta charset="UTF-8"><title>{{NAME}} - Resume</title>
<style>${css}
</style></head><body><div class="page">
<div class="header">
  <div class="name">{{NAME}}</div>
  <div class="headline">{{HEADLINE}}</div>
  <div class="contact">{{PHONE}}<span class="sep">  |  </span>{{EMAIL}}<span class="sep">  |  </span>{{LOCATION}}<span class="sep">  |  </span><a href="{{LINKEDIN_URL}}">{{LINKEDIN_DISPLAY}}</a></div>
</div>
${sections}
</div></body></html>
`;
}
