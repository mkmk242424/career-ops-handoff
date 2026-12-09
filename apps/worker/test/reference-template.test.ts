// Reference-resume layout replication: a LayoutSpec → a reusable template honoring the
// {{PLACEHOLDERS}} contract, filled by the existing renderResumeHtml; plus the vision analyzer
// (mocked transport — no model call).
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OllamaTransport } from '@career-ops/llm';
import { parseCv } from '../src/documents/cvParse.ts';
import { renderResumeHtml } from '../src/documents/render.ts';
import { LayoutSpec, renderTemplateFromLayout, layoutToPageSpec } from '../src/documents/reference/layout.ts';
import { analyzeReference } from '../src/documents/reference/analyze.ts';

const CV = `# CV -- Jane Doe

**Title:** Software Engineer
**Location:** Markham, ON, Canada
**Phone:** +1 (416) 555-0100
**Email:** jane@example.com

## Professional Summary

Software Engineer building applications with Python and SQL.

## Technical Skills

- **Languages:** Python, SQL

## Professional Experience

### Northwind Bank -- Toronto, ON
**Software Engineer**
June 2026 – Present

- Built internal tools with Python and SQL.

## Education

### Lakeshore University -- Oshawa, ON
**Bachelor of Science, Computer Science**
Sep 2019 – Aug 2023
`;

function content() {
  const cv = parseCv(CV);
  return {
    cv,
    name: cv.name,
    summary: 'Software Engineer building applications with Python and SQL.',
    skills: cv.skills,
    roles: cv.roles.map((role) => ({ role, bullets: role.bullets.map((b) => ({ id: b.id, text: b.text })) })),
    projects: [],
    highlights: [],
    certifications: [],
  };
}

describe('reference layout → template', () => {
  it('renders a template with the full placeholder contract, filled by renderResumeHtml', () => {
    const spec = LayoutSpec.parse({});
    const template = renderTemplateFromLayout(spec);
    for (const ph of ['{{NAME}}', '{{HEADLINE}}', '{{SUMMARY_TEXT}}', '{{SKILLS}}', '{{EXPERIENCE}}', '{{EDUCATION}}', '{{SECTION_PROJECTS}}', '{{PROJECTS}}', '{{SECTION_HIGHLIGHTS}}', '{{HIGHLIGHTS}}']) {
      expect(template).toContain(ph);
    }
    const html = renderResumeHtml(template, content());
    expect(html).not.toContain('{{');
    expect(html).not.toContain('<!--');
    expect(html).toContain('Jane Doe');
    expect(html).toContain('Professional Summary');
    expect(html).toContain('Professional Experience');
    // empty optional sections are removed
    expect(html).not.toContain('Projects');
    expect(html).not.toContain('Key AI Highlights');
    // single-column body with the chosen heading colour
    expect(html).toContain('#1F4E79');
  });

  it('honors section order and bullet style', () => {
    const spec = LayoutSpec.parse({ sectionOrder: ['skills', 'summary', 'experience', 'education'], bulletStyle: 'dash', headingColor: '#102030' });
    const template = renderTemplateFromLayout(spec);
    expect(template.indexOf('{{SECTION_SKILLS}}')).toBeLessThan(template.indexOf('{{SECTION_SUMMARY}}'));
    expect(template).toContain('\\2013'); // dash glyph
    expect(template).toContain('#102030');
  });

  it('maps page geometry to the renderer PageSpec', () => {
    const spec = LayoutSpec.parse({ pageSize: 'a4', marginsInches: { top: 0.5, right: 0.75, bottom: 0.5, left: 0.75 } });
    expect(layoutToPageSpec(spec)).toEqual({ format: 'a4', margin: { top: '0.5in', right: '0.75in', bottom: '0.5in', left: '0.75in' } });
  });
});

describe('vision analyzer (mocked transport)', () => {
  it('parses a LayoutSpec from the vision model output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ref-'));
    const img = join(root, 'page1.png');
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47])); // bytes are irrelevant; transport is faked
    const transport: OllamaTransport = async (req) => {
      // the analyzer must send the image through
      expect(req.messages[1]!.images?.length).toBe(1);
      const spec = { pageSize: 'letter', headerAlign: 'center', bulletStyle: 'disc', sectionOrder: ['summary', 'skills', 'experience', 'education'] };
      return { message: { role: 'assistant', content: JSON.stringify(spec) }, done: true, done_reason: 'stop' };
    };
    const res = await analyzeReference({ imagePaths: [img], visionModel: 'qwen2.5vl:7b', ollama: { transport } });
    expect(res.ok).toBe(true);
    expect(res.spec?.headerAlign).toBe('center');
    expect(res.spec?.sectionOrder).toEqual(['summary', 'skills', 'experience', 'education']);
  });

  it('reports a failure when the model call fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ref-'));
    const img = join(root, 'page1.png');
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const transport: OllamaTransport = async () => {
      throw new Error('boom');
    };
    const res = await analyzeReference({ imagePaths: [img], ollama: { transport } });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('vision analysis failed');
  });
});
