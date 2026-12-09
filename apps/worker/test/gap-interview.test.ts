import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answeredSkills, factsForRole, loadFacts, saveFacts } from '@career-ops/core';
import { aggregateGaps, verifyCvEvidence } from '../src/stages/gap-interview.ts';

const gap = (skill: string, importance = 'must') => ({ requirement: `Experience with ${skill}`, skill, importance });

describe('gap interview', () => {
  it('groups grader gaps by skill across jobs, most requested first, skipping answered and one-job skills', () => {
    const rows = [
      { jobId: 'j1', company: 'Acme', report: { match: { gaps: [gap('Kubernetes'), gap('Go', 'nice'), gap('SOC 2')] } } },
      { jobId: 'j2', company: 'Beta', report: { match: { gaps: [gap('kubernetes'), gap('Databricks'), gap('Go', 'nice')] } } },
      { jobId: 'j3', company: 'Gamma', report: { match: { gaps: [gap('Kubernetes'), gap('Rust'), gap('Databricks')] } } },
      { jobId: 'j4', company: 'Delta', report: { pages: 2 } }, // no match data
      { jobId: 'j5', company: 'Eps', report: { match: { gaps: [gap('Rust')] } } },
    ];
    const out = aggregateGaps(rows, new Set(['rust']));
    expect(out.map((s) => s.skill)).toEqual(['Kubernetes', 'Databricks', 'Go']); // SOC 2: one job only
    expect(out[0]).toMatchObject({ jobs: 3, mustHave: 3, companies: ['Acme', 'Beta', 'Gamma'] });
  });

  it('fills a skill from cv.md only when the quote is really in the CV; the detail is the CV text, never the model', () => {
    const cv = [
      '## Experience',
      '### Magna International',
      '- **Built** an evaluation harness with pytest that scores LLM answers on every release',
      '- Shipped a RAG assistant used by 400 engineers',
    ].join('\n');
    const facts = verifyCvEvidence(
      cv,
      [
        { skill: 'test automation', quote: '- Built an evaluation harness with pytest that scores LLM answers on every release', employer: 'Magna International' },
        { skill: 'Red teaming', quote: 'Ran adversarial red-team exercises against the assistant', employer: 'Magna International' }, // not in the CV
        { skill: 'MCP', quote: 'RAG assistant', employer: null }, // too short to count as evidence
        { skill: 'SOC 2', quote: 'Shipped a RAG assistant used by 400 engineers', employer: 'Initech' }, // not asked
        { skill: 'LLM guardrails', quote: 'Shipped a RAG assistant used by 400 engineers', employer: 'Made Up Corp' },
      ],
      ['Test automation', 'Red teaming', 'MCP', 'LLM guardrails'],
      '2026-10-09',
    );
    expect(facts).toEqual([
      { id: 'test-automation', skill: 'Test automation', has: true, where: 'Magna International', detail: 'Built an evaluation harness with pytest that scores LLM answers on every release', confirmed: 'from cv.md 2026-10-09' },
      { id: 'llm-guardrails', skill: 'LLM guardrails', has: true, where: 'general', detail: 'Shipped a RAG assistant used by 400 engineers', confirmed: 'from cv.md 2026-10-09' },
    ]);
  });

  it('facts round-trip: yes and no answers are both remembered; facts are scoped to their employer', () => {
    const root = mkdtempSync(join(tmpdir(), 'facts-'));
    try {
      saveFacts(root, [
        { id: 'kubernetes', skill: 'Kubernetes', has: true, where: 'Magna International', detail: 'Ran RAG services on AKS.', confirmed: '2026-10-09' },
        { id: 'rust', skill: 'Rust', has: false, where: 'general', detail: '', confirmed: '2026-10-09' },
      ]);
      const facts = loadFacts(root);
      expect(facts).toHaveLength(2);
      expect(answeredSkills(facts)).toEqual(new Set(['kubernetes', 'rust']));
      expect(factsForRole(facts, 'Magna International').map((f) => f.id)).toEqual(['kubernetes']);
      expect(factsForRole(facts, 'Northwind Bank')).toEqual([]); // employer-scoped; the "no" never counts
      saveFacts(root, [{ id: 'rust', skill: 'Rust', has: true, where: 'general', detail: 'Side project CLI.', confirmed: '2026-10-10' }]);
      expect(loadFacts(root).find((f) => f.id === 'rust')!.has).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
