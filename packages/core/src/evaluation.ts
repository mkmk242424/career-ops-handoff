import { z } from 'zod';
import type { ScoreDimension, ScoreWeights } from './settings.ts';

// Deep evaluation contract (Blocks A–F of modes/oferta.md, made structured).
// The LLM PROPOSES per-dimension scores with evidence quotes; CODE verifies every quote
// against the actual CV / job text and computes the global score from settings.weights.

export const SCORE_DIMENSIONS = [
  'cv_match',
  'north_star',
  'seniority_fit',
  'compensation',
  'growth',
  'company',
  'role_quality',
  'red_flags', // 5 = no red flags, 1 = serious red flags
] as const satisfies readonly ScoreDimension[];

export const EvidenceQuote = z.object({
  source: z.enum(['cv', 'jd', 'profile']),
  /** Must be a verbatim substring of the source (whitespace-normalized, case-insensitive). */
  quote: z.string().min(3).max(400),
});
export type EvidenceQuote = z.infer<typeof EvidenceQuote>;

export const DimensionScore = z.object({
  score: z.number().int().min(1).max(5),
  rationale: z.string().min(1).max(600),
  evidence: z.array(EvidenceQuote).max(4),
});
export type DimensionScore = z.infer<typeof DimensionScore>;

export const RequirementMatch = z.object({
  requirement: z.string().max(300),
  jdQuote: z.string().max(400), // verbatim from JD
  cvQuote: z.string().max(400).nullable(), // verbatim from CV, or null = gap
  status: z.enum(['met', 'partial', 'gap']),
  mitigation: z.string().max(400).nullable(),
});

export const StarStory = z.object({
  requirement: z.string().max(200),
  situation: z.string().max(500),
  task: z.string().max(400),
  action: z.string().max(600),
  result: z.string().max(400),
  reflection: z.string().max(400),
  cvQuote: z.string().max(400), // the CV line the story is grounded in (verbatim)
});

/** What the reasoning model returns. Global score is NOT here — code computes it. */
export const EvaluationProposal = z.object({
  archetype: z.string().max(80),
  dimensions: z.object(
    Object.fromEntries(SCORE_DIMENSIONS.map((d) => [d, DimensionScore])) as Record<(typeof SCORE_DIMENSIONS)[number], typeof DimensionScore>,
  ),
  blockA: z.object({
    domain: z.string().max(120),
    function: z.string().max(120),
    seniority: z.string().max(60),
    remote: z.string().max(120),
    teamSize: z.string().max(80).nullable(),
    tldr: z.string().max(500),
  }),
  blockB: z.object({ requirements: z.array(RequirementMatch).max(15) }),
  blockC: z.object({ levelStrategy: z.string().max(1200), ifDownleveled: z.string().max(600) }),
  blockD: z.object({
    postedSalary: z.string().max(200).nullable(),
    marketNotes: z.string().max(1200),
    sources: z.array(z.string().max(300)).max(8),
  }),
  blockE: z.object({
    cvChanges: z.array(z.string().max(300)).max(5),
    linkedinChanges: z.array(z.string().max(300)).max(5),
  }),
  blockF: z.object({ stories: z.array(StarStory).max(8) }),
  keywords: z.array(z.string().max(60)).max(20),
  redFlags: z.array(z.string().max(300)).max(8),
  dealBreakersHit: z.array(z.string().max(200)).max(8),
  injectionSuspected: z.boolean(),
});
export type EvaluationProposal = z.infer<typeof EvaluationProposal>;

export const normalizeForQuote = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[*_`#>|]/g, ' ') // markdown noise in cv.md
    .replace(/\s+/g, ' ')
    .trim();

export interface QuoteCorpus {
  cv: string;
  jd: string;
  profile: string;
}

/** Returns one error per quote that is not a verbatim substring of its claimed source. */
export function verifyEvidence(p: EvaluationProposal, corpus: QuoteCorpus): string[] {
  const norm = { cv: normalizeForQuote(corpus.cv), jd: normalizeForQuote(corpus.jd), profile: normalizeForQuote(corpus.profile) };
  const errors: string[] = [];
  const check = (where: string, source: keyof QuoteCorpus, quote: string) => {
    const q = normalizeForQuote(quote);
    if (q.length < 3 || !norm[source].includes(q)) errors.push(`${where}: quote not found in ${source}: "${quote.slice(0, 120)}"`);
  };
  for (const d of SCORE_DIMENSIONS) {
    p.dimensions[d].evidence.forEach((e, i) => check(`dimensions.${d}.evidence[${i}]`, e.source, e.quote));
    // A favourable score must be anchored on at least one verifiable quote. (red_flags: a high
    // score means "no red flags", which is an absence claim — exempt.)
    if (d !== 'red_flags' && p.dimensions[d].score >= 4 && p.dimensions[d].evidence.length === 0) {
      errors.push(`dimensions.${d}: score ${p.dimensions[d].score} needs at least one verbatim evidence quote`);
    }
  }
  p.blockB.requirements.forEach((r, i) => {
    check(`blockB.requirements[${i}].jdQuote`, 'jd', r.jdQuote);
    if (r.cvQuote) check(`blockB.requirements[${i}].cvQuote`, 'cv', r.cvQuote);
    if (r.status === 'gap' && r.cvQuote) errors.push(`blockB.requirements[${i}]: status gap but cvQuote given`);
    if (r.status !== 'gap' && !r.cvQuote) errors.push(`blockB.requirements[${i}]: status ${r.status} needs a cvQuote`);
  });
  p.blockF.stories.forEach((s, i) => check(`blockF.stories[${i}].cvQuote`, 'cv', s.cvQuote));
  return errors;
}

/** Weighted mean of dimension scores, rounded to 0.1. Deal-breakers cap the score at 2.0. */
export function computeGlobalScore(p: EvaluationProposal, weights: ScoreWeights): number {
  let num = 0;
  let den = 0;
  for (const d of SCORE_DIMENSIONS) {
    num += p.dimensions[d].score * weights[d];
    den += weights[d];
  }
  let score = den > 0 ? num / den : 0;
  if (p.dealBreakersHit.length > 0) score = Math.min(score, 2.0);
  return Math.round(score * 10) / 10;
}

export type Priority = 'high' | 'apply' | 'optional' | 'archive';

export function priorityFor(score: number, t: { highPriority: number; shortlist: number; optional: number }): Priority {
  if (score >= t.highPriority) return 'high';
  if (score >= t.shortlist) return 'apply';
  if (score >= t.optional) return 'optional';
  return 'archive';
}
