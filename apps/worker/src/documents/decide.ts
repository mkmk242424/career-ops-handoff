// Decide an answer for a form field the deterministic answers map could not handle. The user never answers
// questions (autoAnswer): the model decides from the answers file, profile and CV; software enforces
// the hard limits: select answers must be real options, free text passes the fact guard (one re-ask, then a
// safe generic answer with no checkable claims), and experience/skill questions are CV-backed or conservative.
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { answerExperienceQuestion, factGuard, type FormField } from '@career-ops/core';
import { pickOption } from '@career-ops/apply';
import type { Job } from '@career-ops/db';
import { buildDecidePrompt, buildDecideUser, DecideOutput, normalizeConfidence } from '../prompts/decide.ts';
import { parseLengthHint } from '../prompts/answer.ts';
import type { StageContext } from '../stage.ts';
import type { DecidedFieldAnswer } from './contract.ts';
import { callLlm, formatFindings, stripEmpty, wordCount, type CandidateSources } from './shared.ts';

export const SAFE_GENERIC = 'I would be glad to discuss this in more detail during the interview process.';

/** Experience / skill / certification / language questions: only the CV may back a positive answer. */
export const EXPERIENCE_Q = /\b(years? of|how many years|experience (with|in|using|working)|do you have (any |previous |prior |hands[- ]on )?(experience|expertise)|proficien\w*|familiar(ity)? with|certified|certification|fluent|fluency|speak|degree|licen[sc]ed)\b/i;
const NEUTRAL = /\b(other|no preference|not sure|prefer not|n\/a|not applicable|none|decline)\b/i;

function profileNotes(profileYaml: string): string {
  try {
    const p = (yamlParse(profileYaml) ?? {}) as Record<string, any>;
    return yamlStringify(stripEmpty({ target_roles: p.target_roles, narrative: p.narrative })).trim();
  } catch {
    return '';
  }
}

function conservative(field: FormField): string | null {
  if (field.options.length > 0) {
    const o = pickOption('No', field.options) ?? pickOption('0', field.options) ?? field.options.find((x) => /^(0|none|no)\b/i.test(x.label)) ?? field.options.find((x) => NEUTRAL.test(x.label));
    return o?.label ?? null;
  }
  if (field.type === 'checkbox') return 'false';
  if (field.type === 'number') return '0';
  return /^(are|do|have|can|will|did|is)\b/i.test(field.label.trim()) ? 'No' : '0';
}

export async function decideAnswer(
  ctx: StageContext,
  job: Job,
  field: FormField,
  opts: { applicationId: string },
  src: CandidateSources,
  answersYaml: string,
): Promise<DecidedFieldAnswer> {
  // A "how many years" question is arithmetic over the role dates, never a model's judgment: answer it here so no
  // prompt can invent a number. Only a field with no usable option falls through.
  const years = answerExperienceQuestion(field, src.cv, src.facts);
  if (years) return { fieldId: field.id, answer: years.value, basis: 'cv', confidence: 1, reason: years.reason, llmCallId: null };

  const hint = parseLengthHint(field);
  const prompt = buildDecidePrompt({ answersYaml, profileNotes: profileNotes(src.profileYaml), cv: src.cv });
  const jobCtx = { title: job.title, company: job.company, country: job.country, locations: job.locations, remotePolicy: job.remotePolicy, descriptionText: job.descriptionText };
  const baseUser = buildDecideUser(jobCtx, field, hint.maxWords);
  const choice = field.options.length > 0 && (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect');
  const isExperience = EXPERIENCE_Q.test(`${field.label} ${field.description ?? ''}`);
  const out = (answer: string | null, basis: DecidedFieldAnswer['basis'], confidence: number, reason: string, llmCallId: string | null): DecidedFieldAnswer => ({ fieldId: field.id, answer, basis, confidence, reason, llmCallId });

  const ask = async (user: string) => {
    const r = await callLlm(ctx, job, opts.applicationId, { prompt, user, schema: DecideOutput, maxTokens: 1500 });
    return { v: { ...r.value, confidence: normalizeConfidence(r.value.confidence) }, callId: r.callId };
  };

  let { v, callId } = await ask(baseUser);

  if (isExperience && v.basis !== 'cv') {
    return out(conservative(field), 'conservative', 1, `experience/skill question without CV evidence: conservative answer (${v.reason})`, callId);
  }

  if (choice) {
    const raw = v.answer?.trim() ?? '';
    const opt = field.options.find((o) => o.label.trim().toLowerCase() === raw.toLowerCase()) ?? (raw ? pickOption(raw, field.options) : null);
    if (opt) return out(opt.label, v.basis, v.confidence, v.reason, callId);
    const neutral = field.options.find((o) => NEUTRAL.test(o.label));
    if (neutral) return out(neutral.label, 'conservative', 0.3, `model answer "${raw.slice(0, 60)}" matched no option; picked the neutral option`, callId);
    return out(null, 'conservative', 0, 'model answer matched none of the options and there is no neutral option', callId);
  }

  if (v.answer === null || !v.answer.trim()) {
    const c = isExperience ? conservative(field) : field.required ? (field.type === 'number' ? '0' : SAFE_GENERIC) : null;
    return out(c, c ? 'safe_generic' : 'conservative', 0.2, `model gave no answer (${v.reason})`, callId);
  }

  const needsGuard = (a: string, basis: string) => !(basis === 'answers_file' && wordCount(a) <= 15) && (wordCount(a) > 8 || /\d/.test(a));
  const problemsOf = (a: string, basis: string): string[] => {
    const p: string[] = [];
    if (needsGuard(a, basis)) {
      const report = factGuard(a, src.corpus, { company: job.company, jobTitle: job.title, jdText: job.descriptionText ?? '' });
      if (!report.ok) p.push(formatFindings(report.unsupported));
    }
    if (wordCount(a) > hint.maxWords) p.push(`- too long: ${wordCount(a)} words (maximum ${hint.maxWords})`);
    if (hint.maxChars && a.length > hint.maxChars) p.push(`- too long: ${a.length} characters (maximum ${hint.maxChars})`);
    return p;
  };

  let answer = v.answer.trim();
  let problems = problemsOf(answer, v.basis);
  if (problems.length) {
    const again = await ask(buildDecideUser(jobCtx, field, hint.maxWords, { answer, problems: problems.join('\n') }));
    v = again.v;
    callId = again.callId;
    answer = v.answer?.trim() ?? '';
    problems = answer ? problemsOf(answer, v.basis) : ['empty answer'];
    if (problems.length) {
      return out(field.type === 'number' ? '0' : SAFE_GENERIC, 'safe_generic', 0.2, `answer failed the fact guard twice (${problems.join(' ').slice(0, 200)}); used a generic answer with no claims`, callId);
    }
  }
  return out(answer, v.basis, v.confidence, v.reason, callId);
}
