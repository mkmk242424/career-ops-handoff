// Gap evidence prompt: for each skill a job asked for, find a line in cv.md that already shows it. Code keeps a finding
// only when its quote is really in cv.md (see gap-interview.ts); everything else is still asked of the candidate.
import { z } from 'zod';
import { untrusted, type PromptSpec } from '@career-ops/llm';

export const GAP_EVIDENCE_PROMPT_ID = 'gap-evidence';
export const GAP_EVIDENCE_PROMPT_VERSION = '2026-10-09.1';

export const GapEvidence = z.object({
  findings: z
    .array(
      z.object({
        skill: z.string().max(120),
        /** Exact text copied from ONE cv.md line that shows the skill, or null when the CV does not show it. */
        quote: z.string().max(400).nullable(),
        /** The employer that line sits under, exactly as written in the CV, or null for projects/education/skills. */
        employer: z.string().max(160).nullable(),
      }),
    )
    .max(40),
});
export type GapEvidence = z.infer<typeof GapEvidence>;

export function buildGapEvidencePrompt(cvText: string): PromptSpec {
  const system = [
    "You check whether a candidate's CV already shows certain skills. Software verifies every quote you return against the CV, character for character, and drops any that is not there.",
    '',
    '## Rules',
    '1. For each skill, return a quote ONLY when one CV line clearly shows the candidate doing that thing. Copy the text exactly (you may drop leading "-" or "*" and markdown like ** or _). A loosely related line is not evidence: "built a chatbot" does not show "red teaming".',
    '2. Otherwise quote = null. Null is the normal, correct answer for a skill the CV does not show.',
    '3. employer = the company heading the quoted line sits under, written exactly as in the CV; null if the line is under projects, education or a skills list.',
    '4. Return one finding per skill asked, in the same order, with the skill name unchanged.',
    '',
    untrusted('cv.md', cvText),
  ].join('\n');
  return { id: GAP_EVIDENCE_PROMPT_ID, version: GAP_EVIDENCE_PROMPT_VERSION, system };
}

export function buildGapEvidenceUser(skills: Array<{ skill: string; example: string }>): string {
  return [
    'Skills employers asked for (with one requirement line each, for context):',
    untrusted('job requirements', skills.map((s, i) => `${i + 1}. ${s.skill} — e.g. "${s.example}"`).join('\n')),
  ].join('\n');
}
