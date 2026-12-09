// Gap interview (tick): once a day, collect the skills that tailored resumes still could not show (the match grader's
// gaps), across every recent job, skip the ones already answered in data/facts.yml, and ask the candidate about the
// most requested ones in ONE inbox card. Answers become confirmed facts (or recorded "no"s) via the dashboard, so the
// candidate is asked once per skill, never once per job, and nothing is ever claimed without their confirmation.
// Skills cv.md already shows are filled in from the CV first (quote verified against cv.md), so only real gaps are asked.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, gte, inArray } from 'drizzle-orm';
import { answeredSkills, factId, loadFacts, saveFacts, type Fact } from '@career-ops/core';
import { createHumanTask, schema } from '@career-ops/db';
import { buildGapEvidencePrompt, buildGapEvidenceUser, GapEvidence } from '../prompts/gap-evidence.ts';
import type { StageContext, TickStage } from '../stage.ts';

export const GAP_TASK_TYPE = 'GAP_INTERVIEW';
const LOOKBACK_DAYS = 14;
const MAX_SKILLS = 12;
/** A skill only one job asked for is that company's quirk (SOC 2, tax domain), not worth the candidate's time. */
const MIN_JOBS = 2;

export interface GapSkill {
  skill: string;
  jobs: number;
  mustHave: number;
  /** One requirement line that asked for it, for context. */
  example: string;
  companies: string[];
}

/** Aggregate grader gaps from resume documents: one row per skill (case-insensitive), most requested first. */
export function aggregateGaps(
  docs: Array<{ jobId: string; company: string; report: unknown }>,
  answered: Set<string>,
): GapSkill[] {
  const bySkill = new Map<string, GapSkill & { jobIds: Set<string> }>();
  for (const d of docs) {
    const gaps = ((d.report as { match?: { gaps?: unknown } } | null)?.match?.gaps ?? []) as Array<{ requirement?: string; skill?: string | null; importance?: string }>;
    if (!Array.isArray(gaps)) continue;
    for (const g of gaps) {
      const skill = typeof g.skill === 'string' ? g.skill.trim() : '';
      if (!skill || skill.length > 60) continue;
      const key = skill.toLowerCase();
      if (answered.has(key)) continue;
      const row = bySkill.get(key) ?? { skill, jobs: 0, mustHave: 0, example: String(g.requirement ?? skill).slice(0, 160), companies: [], jobIds: new Set<string>() };
      if (!row.jobIds.has(d.jobId)) {
        row.jobIds.add(d.jobId);
        row.jobs++;
        if (!row.companies.includes(d.company)) row.companies.push(d.company);
      }
      if (g.importance === 'must') row.mustHave++;
      bySkill.set(key, row);
    }
  }
  return [...bySkill.values()]
    .filter((s) => s.jobs >= MIN_JOBS)
    .sort((a, b) => b.jobs - a.jobs || b.mustHave - a.mustHave || a.skill.localeCompare(b.skill))
    .slice(0, MAX_SKILLS)
    .map(({ jobIds: _j, ...rest }) => ({ ...rest, companies: rest.companies.slice(0, 5) }));
}

const plain = (s: string): string => s.replace(/[*_`#>]/g, ' ').replace(/\s+/g, ' ').trim();
const norm = (s: string): string => plain(s).toLowerCase();
/** Shorter than this, a "quote" matches too much of any CV to count as evidence. */
const MIN_QUOTE_CHARS = 20;

/**
 * Keep only findings whose quote really is in cv.md (whitespace/markdown-insensitive) for a skill that was asked.
 * The fact's detail is the CV's own words, never the model's; an employer not found in cv.md becomes "general".
 */
export function verifyCvEvidence(cv: string, findings: GapEvidence['findings'], asked: readonly string[], today: string): Fact[] {
  const cvNorm = norm(cv);
  const askedByKey = new Map(asked.map((s) => [s.toLowerCase().trim(), s]));
  const out = new Map<string, Fact>();
  for (const f of findings) {
    const skill = askedByKey.get(f.skill.toLowerCase().trim());
    if (!skill || !f.quote) continue;
    const quote = norm(f.quote.replace(/^\s*[-*]\s+/, ''));
    if (quote.length < MIN_QUOTE_CHARS || !cvNorm.includes(quote)) continue;
    const employer = f.employer && norm(f.employer).length >= 2 && cvNorm.includes(norm(f.employer)) ? plain(f.employer) : 'general';
    out.set(factId(skill), {
      id: factId(skill),
      skill,
      has: true,
      where: employer,
      detail: plain(f.quote.replace(/^\s*[-*]\s+/, '')).slice(0, 600),
      confirmed: `from cv.md ${today}`,
    });
  }
  return [...out.values()];
}

/** Skills already checked against this exact cv.md (by hash), so the same "not in the CV" is not re-asked of the model. */
const checkedAgainstCv = new Map<string, Set<string>>();

/** Fill skills cv.md already shows into the facts bank; returns the skills still to ask about. */
async function fillFromCv(ctx: StageContext, skills: GapSkill[]): Promise<{ remaining: GapSkill[]; filled: number } | 'deferred'> {
  const p = join(ctx.rootDir, 'cv.md');
  if (!existsSync(p)) return { remaining: skills, filled: 0 };
  const cv = readFileSync(p, 'utf-8').replace(/\r\n/g, '\n');
  const hash = createHash('sha256').update(cv).digest('hex');
  const checked = checkedAgainstCv.get(hash) ?? new Set<string>();
  checkedAgainstCv.set(hash, checked);
  const toCheck = skills.filter((s) => !checked.has(s.skill.toLowerCase()));
  if (toCheck.length === 0) return { remaining: skills, filled: 0 };

  const res = await ctx.llm.structured({
    role: 'fast',
    reasoning: 'minimal',
    prompt: buildGapEvidencePrompt(cv),
    user: buildGapEvidenceUser(toCheck),
    schema: GapEvidence,
    maxTokens: 3000,
    context: { runId: ctx.runId ?? undefined },
  });
  if (!res.ok) {
    // out of calls: wait rather than ask the candidate about skills their CV may already show
    if (res.error.kind === 'budget_exceeded') return 'deferred';
    ctx.log('gap-interview: CV check failed; asking about every skill', { error: res.error.kind });
    return { remaining: skills, filled: 0 };
  }
  for (const s of toCheck) checked.add(s.skill.toLowerCase());
  const facts = verifyCvEvidence(cv, res.value.findings, toCheck.map((s) => s.skill), new Date().toISOString().slice(0, 10));
  if (facts.length) saveFacts(ctx.rootDir, facts);
  const filled = new Set(facts.map((f) => f.skill.toLowerCase()));
  return { remaining: skills.filter((s) => !filled.has(s.skill.toLowerCase())), filled: facts.length };
}

export const gapInterviewStage: TickStage = {
  name: 'gap-interview',
  enabled: (s) => s.stages.applications,
  async tick(ctx: StageContext): Promise<{ counters?: Record<string, number> }> {
    // already asked and still open? leave it; the dashboard answers it
    const open = await ctx.db
      .select({ id: schema.humanTasks.id })
      .from(schema.humanTasks)
      .where(and(eq(schema.humanTasks.type, GAP_TASK_TYPE), eq(schema.humanTasks.status, 'open')));
    if (open.length > 0) return { counters: { open: 1 } };

    const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
    const rows = await ctx.db
      .select({ jobId: schema.documents.jobId, report: schema.documents.factGuardReport, company: schema.jobs.company })
      .from(schema.documents)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.documents.jobId))
      .where(and(inArray(schema.documents.kind, ['cv_pdf']), gte(schema.documents.createdAt, since)));
    const gaps = aggregateGaps(rows, answeredSkills(loadFacts(ctx.rootDir)));
    if (gaps.length === 0) return { counters: { skills: 0 } };
    const fromCv = await fillFromCv(ctx, gaps);
    if (fromCv === 'deferred') return { counters: { deferred: 1 } };
    const skills = fromCv.remaining;
    if (skills.length === 0) return { counters: { skills: 0, filledFromCv: fromCv.filled } };

    await createHumanTask(ctx.db, {
      type: GAP_TASK_TYPE,
      title: `${skills.length} skill${skills.length === 1 ? '' : 's'} employers asked for that your resume can't show yet`,
      question: 'Have you used any of these? Tick the ones you have and say where and what you did. Your answers are saved as facts and every future resume can use them. Untick = you don\'t have it, and you won\'t be asked again.',
      suggestion: JSON.stringify(skills),
      reason: `From the requirement check of ${new Set(rows.map((r) => r.jobId)).size} tailored resumes in the last ${LOOKBACK_DAYS} days${fromCv.filled ? `; ${fromCv.filled} more were filled in from your CV` : ''}`,
      dedupeKey: `gaps:${new Date().toISOString().slice(0, 10)}`,
    });
    return { counters: { skills: skills.length, filledFromCv: fromCv.filled } };
  },
};
