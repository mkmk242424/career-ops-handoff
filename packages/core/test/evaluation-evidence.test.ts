import { describe, expect, it } from 'vitest';
import { SCORE_DIMENSIONS, verifyEvidence, type EvaluationProposal } from '../src/index.ts';

const corpus = { cv: 'Senior AI engineer. RAG, TypeScript.', jd: 'Build RAG systems for customers.', profile: '' };

function proposal(score: number, evidence: boolean): EvaluationProposal {
  const dim = () => ({ score, rationale: 'r', evidence: evidence ? [{ source: 'jd' as const, quote: 'Build RAG systems' }] : [] });
  return {
    archetype: 'A',
    dimensions: Object.fromEntries(SCORE_DIMENSIONS.map((d) => [d, dim()])) as EvaluationProposal['dimensions'],
    blockA: { domain: 'd', function: 'f', seniority: 's', remote: 'r', teamSize: null, tldr: 't' },
    blockB: { requirements: [] },
    blockC: { levelStrategy: 'l', ifDownleveled: 'i' },
    blockD: { postedSalary: null, marketNotes: '', sources: [] },
    blockE: { cvChanges: [], linkedinChanges: [] },
    blockF: { stories: [] },
    keywords: [],
    redFlags: [],
    dealBreakersHit: [],
    injectionSuspected: false,
  };
}

describe('verifyEvidence: favourable scores need a quote', () => {
  it('score >= 4 with no evidence is rejected for every dimension except red_flags', () => {
    const errors = verifyEvidence(proposal(4, false), corpus);
    expect(errors).toHaveLength(SCORE_DIMENSIONS.length - 1);
    expect(errors.join('\n')).not.toContain('dimensions.red_flags');
    for (const d of SCORE_DIMENSIONS.filter((x) => x !== 'red_flags')) expect(errors.some((e) => e.startsWith(`dimensions.${d}:`))).toBe(true);
  });
  it('score >= 4 with a verbatim quote passes; scores below 4 need none', () => {
    expect(verifyEvidence(proposal(5, true), corpus)).toEqual([]);
    expect(verifyEvidence(proposal(3, false), corpus)).toEqual([]);
  });
});
