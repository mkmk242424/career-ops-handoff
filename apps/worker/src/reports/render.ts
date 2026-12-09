// Markdown evaluation report in the existing reports/ format (see reports/003-caribou-*.md).
// Header labels are kept EXACT (`**Date:**`, `**Archetype:**`, `**Score:**`, `**URL:**`, `**PDF:**`)
// because verify-pipeline.mjs and analyze-patterns.mjs parse them.
import { SCORE_DIMENSIONS, type EvaluationProposal, type Priority, type ScoreWeights } from '@career-ops/core';

export interface ReportJob {
  company: string;
  title: string;
  url: string;
}

export interface ReportInput {
  job: ReportJob;
  num: number;
  date: string; // YYYY-MM-DD
  proposal: EvaluationProposal;
  global: number;
  priority: Priority;
  weights: ScoreWeights;
  /** Extra notes shown under the header (e.g. comp-research provenance). */
  notes?: string[];
}

const DIM_LABEL: Record<(typeof SCORE_DIMENSIONS)[number], string> = {
  cv_match: 'CV Match',
  north_star: 'North Star',
  seniority_fit: 'Seniority fit',
  compensation: 'Comp',
  growth: 'Growth',
  company: 'Company',
  role_quality: 'Role quality',
  red_flags: 'Red flags',
};

export const slugify = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';

export const reportNumStr = (n: number): string => String(n).padStart(3, '0');

/** Relative path `reports/{NNN}-{company-slug}-{YYYY-MM-DD}.md`. */
export function reportRelPath(num: number, company: string, date: string): string {
  return `reports/${reportNumStr(num)}-${slugify(company)}-${date}.md`;
}

/** Table-cell safe text. */
const cell = (s: string | null | undefined): string => (s ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();

const fmtScore = (n: number): string => n.toFixed(1);

export function renderReport(input: ReportInput): string {
  const { job, num, date, proposal: p, global, priority, weights } = input;
  const wTotal = SCORE_DIMENSIONS.reduce((a, d) => a + weights[d], 0) || 1;
  const L: string[] = [];

  L.push(`# Evaluation: ${job.company} — ${job.title}`, '');
  L.push(`**Date:** ${date}`);
  L.push(`**Archetype:** ${p.archetype}`);
  L.push(`**Score:** ${fmtScore(global)}/5`);
  L.push(`**URL:** ${job.url || 'N/A'}`);
  L.push('**PDF:** ❌');
  L.push(`**Priority:** ${priority}`);
  L.push(`**Report:** #${reportNumStr(num)}`);
  if (p.injectionSuspected) L.push('**Warning:** the model flagged instructions inside the job posting (prompt-injection suspected); scores were computed from evidence only and the job was NOT shortlisted automatically: it needs human review.');
  for (const n of input.notes ?? []) L.push(`**Note:** ${n}`);
  L.push('', '---', '');

  // A
  L.push('## A) Role Summary', '', '| Field | Value |', '|-------|-------|');
  L.push(`| Archetype | ${cell(p.archetype)} |`);
  L.push(`| Domain | ${cell(p.blockA.domain)} |`);
  L.push(`| Function | ${cell(p.blockA.function)} |`);
  L.push(`| Seniority | ${cell(p.blockA.seniority)} |`);
  L.push(`| Remote | ${cell(p.blockA.remote)} |`);
  L.push(`| Team size | ${cell(p.blockA.teamSize) || 'Not stated'} |`);
  L.push(`| TL;DR | ${cell(p.blockA.tldr)} |`, '');

  // B
  L.push('## B) Match with CV', '');
  if (p.blockB.requirements.length === 0) L.push('_No requirements extracted._', '');
  else {
    L.push('| JD Requirement | Match | JD quote | CV Evidence | Mitigation |', '|---|---|---|---|---|');
    for (const r of p.blockB.requirements) {
      L.push(`| ${cell(r.requirement)} | ${r.status} | "${cell(r.jdQuote)}" | ${r.cvQuote ? `"${cell(r.cvQuote)}"` : '— (gap)'} | ${cell(r.mitigation) || '—'} |`);
    }
    const gaps = p.blockB.requirements.filter((r) => r.status === 'gap');
    L.push('', `**Gaps:** ${gaps.length === 0 ? 'none' : gaps.map((g) => g.requirement).join('; ')}`, '');
  }

  // C (empty in code-scored evaluations: left out)
  if (p.blockC.levelStrategy || p.blockC.ifDownleveled) L.push('## C) Level & Strategy', '', p.blockC.levelStrategy, '', `**If downleveled:** ${p.blockC.ifDownleveled}`, '');

  // D
  L.push('## D) Comp & Demand', '');
  L.push(`**Posted salary:** ${p.blockD.postedSalary ?? 'not stated'}`, '', p.blockD.marketNotes || 'No data.', '');
  if (p.blockD.sources.length > 0) L.push('**Sources (URLs reported by the model; not independently verified):**', ...p.blockD.sources.map((s) => `- ${s}`), '');

  // E (empty in code-scored evaluations: left out)
  if (p.blockE.cvChanges.length > 0 || p.blockE.linkedinChanges.length > 0) {
  L.push('## E) Personalization Plan', '', '**CV changes**', '');
  p.blockE.cvChanges.forEach((c, i) => L.push(`${i + 1}. ${c}`));
  if (p.blockE.cvChanges.length === 0) L.push('_None proposed._');
  L.push('', '**LinkedIn changes**', '');
  p.blockE.linkedinChanges.forEach((c, i) => L.push(`${i + 1}. ${c}`));
  if (p.blockE.linkedinChanges.length === 0) L.push('_None proposed._');
  L.push('');
  }

  // F (no stories in code-scored evaluations: left out)
  if (p.blockF.stories.length > 0) {
    L.push('## F) Interview Prep', '');
    L.push('| # | JD Requirement | S | T | A | R | Reflection |', '|---|----------------|---|---|---|---|------------|');
    p.blockF.stories.forEach((s, i) =>
      L.push(`| ${i + 1} | ${cell(s.requirement)} | ${cell(s.situation)} | ${cell(s.task)} | ${cell(s.action)} | ${cell(s.result)} | ${cell(s.reflection)} |`),
    );
    L.push('');
  }

  // Red flags
  L.push('## Red Flags', '');
  if (p.redFlags.length === 0) L.push('None identified.');
  else p.redFlags.forEach((f) => L.push(`- ${f}`));
  if (p.dealBreakersHit.length > 0) {
    L.push('', '**Deal-breakers hit (global score capped at 2.0):**');
    p.dealBreakersHit.forEach((f) => L.push(`- ${f}`));
  }
  L.push('');

  // Score breakdown
  L.push(
    '## Score Breakdown',
    '',
    'The global score below was computed by code as the weighted mean of the sub-scores using the configured weights (not supplied by the model).',
    '',
    '| Dimension | Score | Weight | Rationale |',
    '|-----------|-------|--------|-----------|',
  );
  for (const d of SCORE_DIMENSIONS) {
    const s = p.dimensions[d];
    const pct = `${Math.round((weights[d] / wTotal) * 100)}%`;
    L.push(`| ${DIM_LABEL[d]} | ${s.score}/5 | ${pct} | ${cell(s.rationale)} |`);
  }
  L.push(`| **Global** | **${fmtScore(global)}/5** | 100% | Weighted mean${p.dealBreakersHit.length > 0 ? ', capped at 2.0 (deal-breaker)' : ''} |`, '');

  // Keywords
  L.push('## Keywords', '', p.keywords.length > 0 ? p.keywords.join(', ') : '_none_', '');
  return L.join('\n');
}
