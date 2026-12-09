// Independent QA gate for a generated resume. Runs AFTER tailoring, BEFORE the documents are
// persisted and the application advances. On the local (Ollama) path a failure blocks DOCS_READY so
// a broken resume never continues into the application workflow; the stage retries (regenerating).
//
// Fact checking (dates, employers, titles, numbers, skills) is already enforced by the fact guard
// during tailoring — this gate adds the document-shape checks: page count, required sections, and
// job-keyword coverage. It reads the rendered HTML (ATS-visible text) rather than re-parsing the PDF.

export interface ResumeQaInput {
  /** Rendered resume HTML (what renderResumeHtml produced). */
  html: string;
  /** PDF page count from the renderer. */
  pages: number;
  /** Max allowed pages (default 2). */
  maxPages?: number;
  /** Did the fact guard pass? (false = tailored items fell back to CV text) */
  factGuardOk: boolean;
  /** Section titles that must appear (default: Summary / Skills / Experience / Education). */
  requiredSections?: string[];
  /** Job-posting keywords to check coverage of (from the evaluation). Empty = skip the check. */
  keywords?: string[];
  /** Minimum fraction of keywords that must appear (default 0.4). */
  keywordMinCoverage?: number;
}

export interface ResumeQaReport {
  ok: boolean;
  failures: string[];
  warnings: string[];
  pages: number;
  keywordCoverage: number;
  missingSections: string[];
}

const DEFAULT_SECTIONS = ['Professional Summary', 'Technical Skills', 'Professional Experience', 'Education'];

/** Visible text of the HTML (tags + entities stripped), lowercased. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function validateResume(input: ResumeQaInput): ResumeQaReport {
  const maxPages = input.maxPages ?? 2;
  const required = input.requiredSections ?? DEFAULT_SECTIONS;
  const minCoverage = input.keywordMinCoverage ?? 0.4;
  const text = visibleText(input.html);
  const failures: string[] = [];
  const warnings: string[] = [];

  // Page count (also catches text overflow: a 1-page design that spills becomes >maxPages).
  if (input.pages < 1) failures.push('resume rendered 0 pages');
  else if (input.pages > maxPages) failures.push(`resume is ${input.pages} pages (max ${maxPages})`);

  // Required sections present.
  const missingSections = required.filter((s) => !text.includes(s.toLowerCase()));
  if (missingSections.length) failures.push(`missing sections: ${missingSections.join(', ')}`);

  // Fact guard (already computed upstream) — a hard gate on the local path.
  if (!input.factGuardOk) failures.push('fact guard flagged unsupported claims');

  // Keyword coverage (soft-ish: a warning, becomes a failure only when coverage is very low).
  const kws = (input.keywords ?? []).map((k) => k.toLowerCase().trim()).filter(Boolean);
  let keywordCoverage = 1;
  if (kws.length) {
    const hit = kws.filter((k) => text.includes(k)).length;
    keywordCoverage = hit / kws.length;
    if (keywordCoverage < minCoverage) failures.push(`low keyword coverage: ${(keywordCoverage * 100).toFixed(0)}% (min ${(minCoverage * 100).toFixed(0)}%)`);
    else if (keywordCoverage < 0.6) warnings.push(`keyword coverage ${(keywordCoverage * 100).toFixed(0)}%`);
  }

  return { ok: failures.length === 0, failures, warnings, pages: input.pages, keywordCoverage, missingSections };
}
