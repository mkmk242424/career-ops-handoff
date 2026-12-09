// Cover letter: <= 250 words, fact-guarded, one re-ask; when it still fails there is NO cover letter
// (never an unverified one).
import { factGuard, type FactGuardFinding, type FactGuardReport } from '@career-ops/core';
import type { Job } from '@career-ops/db';
import { COVER_MAX_WORDS, buildCoverPrompt, buildCoverReaskUser, buildCoverUser, CoverLetterPlan } from '../prompts/cover.ts';
import { parseCv } from './cvParse.ts';
import { renderCoverLetterHtml, type PdfRenderer } from './render.ts';
import { callLlm, formatFindings, wordCount, type CandidateSources, type EvalDigest } from './shared.ts';
import type { StageContext } from '../stage.ts';

export interface CoverLetterResult {
  paragraphs: string[];
  html: string;
  pdf: Buffer;
  pages: number;
  words: number;
  reasked: boolean;
  llmCallIds: string[];
  factGuard: FactGuardReport;
}

export interface CoverFailure {
  letter: null;
  reasked: boolean;
  llmCallIds: string[];
  findings: FactGuardFinding[];
  reason: string;
}

function check(paragraphs: string[], src: CandidateSources, job: Job): { problems: string[]; report: FactGuardReport; words: number } {
  const body = paragraphs.join('\n\n');
  const words = wordCount(body);
  // job posting text may allow the employer's own names (entities only); known tech tools still need the CV.
  const report = factGuard(body, src.corpus, { company: job.company, jobTitle: job.title, jdText: job.descriptionText ?? '' });
  const problems: string[] = [];
  if (!report.ok) problems.push(formatFindings(report.unsupported));
  if (words > COVER_MAX_WORDS) problems.push(`- too long: ${words} words (maximum ${COVER_MAX_WORDS})`);
  return { problems, report, words };
}

export async function generateCoverLetter(
  ctx: StageContext,
  job: Job,
  applicationId: string | undefined,
  src: CandidateSources,
  ev: EvalDigest,
  renderer: PdfRenderer,
  now: Date,
): Promise<CoverLetterResult | CoverFailure> {
  const cv = parseCv(src.cv);
  const prompt = buildCoverPrompt(cv);
  const baseUser = buildCoverUser(job, ev);
  const llmCallIds: string[] = [];

  const first = await callLlm(ctx, job, applicationId, { prompt, user: baseUser, schema: CoverLetterPlan, maxTokens: 3000 });
  llmCallIds.push(first.callId);
  let paragraphs = first.value.paragraphs.map((p) => p.trim());
  let res = check(paragraphs, src, job);
  let reasked = false;

  if (res.problems.length) {
    reasked = true;
    const again = await callLlm(ctx, job, applicationId, {
      prompt,
      user: buildCoverReaskUser(baseUser, paragraphs.join('\n\n'), res.problems.join('\n')),
      schema: CoverLetterPlan,
      maxTokens: 3000,
    });
    llmCallIds.push(again.callId);
    paragraphs = again.value.paragraphs.map((p) => p.trim());
    res = check(paragraphs, src, job);
  }
  if (res.problems.length) {
    return { letter: null, reasked, llmCallIds, findings: res.report.unsupported, reason: `cover letter failed verification after re-ask: ${res.problems.join(' ').slice(0, 400)}` };
  }

  const contact = [cv.phone, cv.email, cv.location].filter(Boolean).join('  |  ');
  const date = now.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const html = renderCoverLetterHtml({ name: src.candidateName, contactLine: contact, company: job.company, date, paragraphs });
  const out = await renderer.render(html);
  return { paragraphs, html, pdf: out.pdf, pages: out.pages, words: res.words, reasked, llmCallIds, factGuard: res.report };
}
