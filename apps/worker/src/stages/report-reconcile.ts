// Reconcile tick: the markdown report and the HIGH_VALUE_JOB task are written AFTER the evaluation
// commit (evaluate.ts), so a crash in between leaves the DB ahead of the disk. This stage heals that:
//   1. evaluations whose report_path file is missing on disk are re-rendered from the stored
//      evaluation (blocks / sub_scores / weights_used) -- same path, so it is idempotent;
//   2. shortlisted high-priority jobs with no HIGH_VALUE_JOB task ever created get one.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { priorityFor, type EvaluationProposal, type Priority, type ScoreWeights } from '@career-ops/core';
import { createHumanTask, schema } from '@career-ops/db';
import type { TickStage } from '../stage.ts';
import { renderReport } from '../reports/render.ts';

const { evaluations, jobs, humanTasks } = schema;
const BATCH = 200;

type Blocks = Record<string, unknown>;

/** Rebuild the model proposal that produced a stored evaluation. */
export function proposalFromRow(ev: typeof evaluations.$inferSelect): EvaluationProposal {
  const b = (ev.blocks ?? {}) as Blocks;
  return {
    archetype: ev.archetype ?? 'Unknown',
    dimensions: ev.subScores as EvaluationProposal['dimensions'],
    blockA: b.A as EvaluationProposal['blockA'],
    blockB: b.B as EvaluationProposal['blockB'],
    blockC: b.C as EvaluationProposal['blockC'],
    blockD: b.D as EvaluationProposal['blockD'],
    blockE: b.E as EvaluationProposal['blockE'],
    blockF: b.F as EvaluationProposal['blockF'],
    keywords: ev.keywords ?? [],
    redFlags: (b.redFlags as string[] | undefined) ?? [],
    dealBreakersHit: (b.dealBreakersHit as string[] | undefined) ?? [],
    injectionSuspected: b.injectionSuspected === true,
  };
}

export function createReportReconcileStage(): TickStage {
  return {
    name: 'report-reconcile',
    enabled: (s) => s.stages.evaluation && !s.paused,
    async tick(ctx) {
      let rerendered = 0;
      let tasks = 0;
      let failed = 0;

      // 1. missing report files
      const rows = await ctx.db
        .select({ ev: evaluations, job: jobs })
        .from(evaluations)
        .innerJoin(jobs, eq(jobs.id, evaluations.jobId))
        .where(isNotNull(evaluations.reportPath))
        .orderBy(desc(evaluations.createdAt))
        .limit(BATCH);
      for (const { ev, job } of rows) {
        if (ctx.signal.aborted) break;
        const rel = ev.reportPath!;
        const abs = join(ctx.rootDir, rel);
        if (existsSync(abs) || ev.reportNum == null) continue;
        try {
          const proposal = proposalFromRow(ev);
          if (!proposal.blockA || !proposal.blockB || !proposal.dimensions) throw new Error('stored evaluation is incomplete');
          const priority: Priority = (job.priority as Priority | null) ?? priorityFor(ev.globalScore, ctx.settings.thresholds);
          const date = rel.match(/(\d{4}-\d{2}-\d{2})\.md$/)?.[1] ?? ev.createdAt.toISOString().slice(0, 10);
          const markdown = renderReport({
            job: { company: job.company, title: job.title, url: job.url },
            num: ev.reportNum,
            date,
            proposal,
            global: ev.globalScore,
            priority,
            weights: ev.weightsUsed as ScoreWeights,
            notes: ['Report re-rendered from the stored evaluation (the original file was missing on disk).'],
          });
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, markdown, 'utf-8');
          rerendered++;
        } catch (err) {
          failed++;
          ctx.log('report-reconcile: re-render failed', { evaluationId: ev.id, error: err instanceof Error ? err.message : String(err) });
        }
      }

      // 2. missing HIGH_VALUE_JOB tasks (never for injection-suspected evaluations, never re-created once resolved)
      const high = await ctx.db
        .select({ job: jobs, ev: evaluations })
        .from(jobs)
        .innerJoin(evaluations, eq(evaluations.jobId, jobs.id))
        .where(and(eq(jobs.priority, 'high'), eq(jobs.status, 'SHORTLISTED')))
        .orderBy(desc(evaluations.createdAt))
        .limit(BATCH);
      if (high.length > 0) {
        const keys = high.map((h) => `high-value:${h.job.id}`);
        const have = new Set(
          (await ctx.db.select({ k: humanTasks.dedupeKey }).from(humanTasks).where(inArray(humanTasks.dedupeKey, keys))).map((r) => r.k),
        );
        const seen = new Set<string>();
        for (const { job, ev } of high) {
          if (seen.has(job.id)) continue; // newest evaluation only
          seen.add(job.id);
          const key = `high-value:${job.id}`;
          if (have.has(key) || (ev.blocks as Blocks | null)?.injectionSuspected === true) continue;
          try {
            await createHumanTask(ctx.db, {
              type: 'HIGH_VALUE_JOB',
              title: `High-value match: ${job.company} — ${job.title} (${ev.globalScore.toFixed(1)}/5)`,
              reason: `Scored ${ev.globalScore.toFixed(1)}/5 (${ev.archetype ?? 'unknown archetype'}). Review the report and decide whether to apply.`,
              links: [
                { label: 'Job posting', href: job.url },
                { label: 'Job in dashboard', href: `/jobs/${job.id}` },
                ...(ev.reportPath ? [{ label: 'Evaluation report', href: ev.reportPath }] : []),
              ],
              jobId: job.id,
              dedupeKey: key,
            });
            tasks++;
          } catch (err) {
            failed++;
            ctx.log('report-reconcile: task creation failed', { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      return { counters: { rerendered, tasksCreated: tasks, failed } };
    },
  };
}

export const reportReconcileStage: TickStage = createReportReconcileStage();
