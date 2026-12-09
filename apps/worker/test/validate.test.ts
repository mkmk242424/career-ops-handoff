import { describe, expect, it } from 'vitest';
import { validateResume } from '../src/documents/validate.ts';

const goodHtml = `<div class="section-title">Professional Summary</div><div>AI engineer with RAG and Python experience.</div>
<div class="section-title">Technical Skills</div><div>Python, SQL</div>
<div class="section-title">Professional Experience</div><ul><li>Built RAG pipelines</li></ul>
<div class="section-title">Education</div><div>BSc Computer Science</div>`;

describe('resume QA gate', () => {
  it('passes a well-formed 2-page resume with good keyword coverage', () => {
    const r = validateResume({ html: goodHtml, pages: 2, factGuardOk: true, keywords: ['RAG', 'Python'] });
    expect(r.ok).toBe(true);
    expect(r.failures).toEqual([]);
    expect(r.keywordCoverage).toBe(1);
  });

  it('fails when the resume is too long', () => {
    const r = validateResume({ html: goodHtml, pages: 3, factGuardOk: true });
    expect(r.ok).toBe(false);
    expect(r.failures.join()).toContain('3 pages');
  });

  it('fails on a missing required section', () => {
    const html = goodHtml.replace('Education', 'Schooling');
    const r = validateResume({ html, pages: 2, factGuardOk: true });
    expect(r.ok).toBe(false);
    expect(r.missingSections).toContain('Education');
  });

  it('fails when the fact guard flagged unsupported claims', () => {
    const r = validateResume({ html: goodHtml, pages: 2, factGuardOk: false });
    expect(r.ok).toBe(false);
    expect(r.failures.join()).toContain('fact guard');
  });

  it('fails on very low keyword coverage but only warns on moderate', () => {
    const low = validateResume({ html: goodHtml, pages: 2, factGuardOk: true, keywords: ['Kubernetes', 'Terraform', 'Go', 'Rust', 'Scala'] });
    expect(low.ok).toBe(false);
    expect(low.failures.join()).toContain('keyword coverage');

    // 2 of 4 present → 50% coverage: passes (≥40%) but warns (<60%).
    const moderate = validateResume({ html: goodHtml, pages: 2, factGuardOk: true, keywords: ['RAG', 'Python', 'Kubernetes', 'Terraform'] });
    expect(moderate.ok).toBe(true);
    expect(moderate.keywordCoverage).toBe(0.5);
    expect(moderate.warnings.length).toBeGreaterThan(0);
  });

  it('skips the keyword check when no keywords are given (e.g. pasted links)', () => {
    const r = validateResume({ html: goodHtml, pages: 1, factGuardOk: true });
    expect(r.ok).toBe(true);
    expect(r.keywordCoverage).toBe(1);
  });
});
