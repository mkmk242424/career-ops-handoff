// Draft an answer to an OPEN_QUESTION form field: grounded in cv.md + evaluation, fact-guarded, one re-ask
// with the flagged claims, else answer = null with a reason. Drafts are always reviewed by the human.
import { stringify as yamlStringify, parse as yamlParse } from 'yaml';
import { factGuard, type FormField } from '@career-ops/core';
import { classifyField } from '@career-ops/apply';
import type { Job } from '@career-ops/db';
import {
  AnswerDraft,
  buildAnswerPrompt,
  buildAnswerReaskUser,
  buildAnswerUser,
  parseLengthHint,
  type LengthHint,
} from '../prompts/answer.ts';
import type { StageContext } from '../stage.ts';
import type { DraftedAnswer, FactGuardReport } from './contract.ts';
import { callLlm, formatFindings, stripEmpty, wordCount, type CandidateSources, type EvalDigest } from './shared.ts';

export class NotAnOpenQuestionError extends Error {
  constructor(fieldId: string, fieldClass: string) {
    super(`draftAnswer: field "${fieldId}" is classified ${fieldClass}, not OPEN_QUESTION; only the human may answer it`);
    this.name = 'NotAnOpenQuestionError';
  }
}

function profileNotes(profileYaml: string): string {
  try {
    const p = (yamlParse(profileYaml) ?? {}) as Record<string, any>;
    return yamlStringify(stripEmpty({ target_roles: p.target_roles, narrative: p.narrative })).trim();
  } catch {
    return '';
  }
}

function sanitizeCitations(citations: string[], cvLines: number): string[] {
  const out: string[] = [];
  for (const c of citations) {
    const m = /^cv\.md:L(\d+)$/.exec(c.trim());
    if (m) {
      if (Number(m[1]) >= 1 && Number(m[1]) <= cvLines) out.push(c.trim());
      continue;
    }
    if (/^(profile:[\w.\[\]]+|digest|evaluation:blockF\.stories\[\d+\]|evaluation:blockB[\w.\[\]]*)$/.test(c.trim())) out.push(c.trim());
  }
  return [...new Set(out)];
}

function check(answer: string, hint: LengthHint, src: CandidateSources, job: Job): { problems: string[]; report: FactGuardReport } {
  const report = factGuard(answer, src.corpus, { company: job.company, jobTitle: job.title, jdText: job.descriptionText ?? '' });
  const problems: string[] = [];
  if (!report.ok) problems.push(formatFindings(report.unsupported));
  const words = wordCount(answer);
  if (words > hint.maxWords) problems.push(`- too long: ${words} words (maximum ${hint.maxWords})`);
  if (hint.minWords && words < hint.minWords) problems.push(`- too short: ${words} words (minimum ${hint.minWords})`);
  if (hint.maxChars && answer.length > hint.maxChars) problems.push(`- too long: ${answer.length} characters (maximum ${hint.maxChars})`);
  return { problems, report };
}

export async function draftAnswer(
  ctx: StageContext,
  job: Job,
  field: FormField,
  opts: { applicationId: string },
  src: CandidateSources,
  ev: EvalDigest,
): Promise<DraftedAnswer> {
  const cls = classifyField(field);
  if (cls.fieldClass !== 'OPEN_QUESTION') throw new NotAnOpenQuestionError(field.id, cls.fieldClass);

  const hint = parseLengthHint(field);
  const prompt = buildAnswerPrompt(src.cv, profileNotes(src.profileYaml), src.digest.slice(0, 10000));
  const baseUser = buildAnswerUser(job, field, hint, ev);
  const cvLines = src.cv.split('\n').length;

  const ask = async (user: string): Promise<{ draft: AnswerDraft; callId: string }> => {
    const r = await callLlm(ctx, job, opts.applicationId, { prompt, user, schema: AnswerDraft, maxTokens: 2500 });
    return { draft: r.value, callId: r.callId };
  };
  const emptyReport = (): FactGuardReport => ({ ok: true, unsupported: [], checkedAt: new Date().toISOString() });

  let { draft, callId } = await ask(baseUser);
  if (draft.answer === null || !draft.answer.trim()) {
    return {
      fieldId: field.id,
      answer: null,
      citations: [],
      factGuard: emptyReport(),
      llmCallId: callId,
      reason: draft.cannotAnswerReason?.trim() || 'the model found no evidence in the CV or profile to answer this question honestly',
    };
  }

  let answer = draft.answer.trim();
  let res = check(answer, hint, src, job);
  if (res.problems.length) {
    const again = await ask(buildAnswerReaskUser(baseUser, answer, res.problems.join('\n')));
    draft = again.draft;
    callId = again.callId;
    if (draft.answer === null || !draft.answer.trim()) {
      return {
        fieldId: field.id,
        answer: null,
        citations: [],
        factGuard: res.report,
        llmCallId: callId,
        reason: `first draft failed the fact guard (${res.problems.join(' ').slice(0, 300)}); re-ask: ${draft.cannotAnswerReason?.trim() || 'no supportable answer'}`,
      };
    }
    answer = draft.answer.trim();
    res = check(answer, hint, src, job);
    if (res.problems.length) {
      return {
        fieldId: field.id,
        answer: null,
        citations: [],
        factGuard: res.report,
        llmCallId: callId,
        reason: `draft failed verification after one re-ask: ${res.problems.join(' ').slice(0, 400)}`,
      };
    }
  }

  const citations = sanitizeCitations(draft.citations, cvLines);
  return {
    fieldId: field.id,
    answer,
    citations,
    factGuard: res.report,
    llmCallId: callId,
    reason: citations.length ? `grounded in ${citations.join(', ')}; fact-guarded; needs human review` : 'fact-guarded against cv.md / profile; needs human review',
  };
}
