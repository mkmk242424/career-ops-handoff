// NEEDS_INPUT -> FORM_INSPECTED once every FIELD_DECISION task of the application is resolved:
// copy the human answers into application_fields (human_value / final_value), optionally save them as
// standing answers, and send the application back to the fill stage.
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { resolveHumanTask, schema, transitionApplication } from '@career-ops/db';
import { DeferError, type TickStage } from '../../stage.ts';
import { autoResolveRows } from './auto.ts';
import { STAGE_NAMES, coerceValue, isFileRow, loadJob, resolveDeps, standingKeyFor, type ApplicationDeps, type FieldRow } from './shared.ts';

const { applications, applicationFields, humanTasks, standingAnswers } = schema;

export interface NeedsInputFilter {
  /** Only resume this job's application (the one-URL CLI). */
  jobId?: string;
}

export function createNeedsInputResolver(over: Partial<ApplicationDeps> = {}, filter: NeedsInputFilter = {}): TickStage {
  const deps = resolveDeps(over);
  return {
  name: STAGE_NAMES.needsInput,
  enabled: (s) => s.stages.applications,
  async tick(ctx) {
    const counters: Record<string, number> = { needs_input_resumed: 0, needs_input_waiting: 0, standing_answers_saved: 0 };
    const waiting = await ctx.db
      .select()
      .from(applications)
      .where(filter.jobId ? and(eq(applications.status, 'NEEDS_INPUT'), eq(applications.jobId, filter.jobId)) : eq(applications.status, 'NEEDS_INPUT'));

    for (const app of waiting) {
      if (ctx.signal.aborted) break;
      const tasks = await ctx.db
        .select()
        .from(humanTasks)
        .where(and(eq(humanTasks.applicationId, app.id), eq(humanTasks.type, 'FIELD_DECISION'), isNotNull(humanTasks.fieldId)))
        .orderBy(asc(humanTasks.resolvedAt), asc(humanTasks.createdAt));
      if (ctx.settings.autoAnswer.enabled) {
        // autoAnswer: nobody is asked. Answer every open question ourselves; cancel only when one is genuinely
        // impossible. A transient LLM/provider failure leaves the application waiting for the next run.
        const open = tasks.filter((t) => t.status === 'open');
        const allRows = await ctx.db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
        const rowsById = new Map<string, FieldRow>(allRows.map((f) => [f.id, f]));
        const job = await loadJob(ctx.db, app.jobId);
        const rows = open.map((t) => rowsById.get(t.fieldId!)).filter((r): r is FieldRow => r !== undefined);
        let auto: Awaited<ReturnType<typeof autoResolveRows>>;
        try {
          auto = await autoResolveRows(ctx, deps, job, app.id, rows);
        } catch (err) {
          // A retryable provider failure is not "cannot answer honestly": keep the application (and its tasks)
          // in NEEDS_INPUT and retry on a later run instead of cancelling it.
          if (!(err instanceof DeferError)) throw err;
          ctx.log('needs-input: auto-answer deferred', { applicationId: app.id, error: err.message });
          counters.needs_input_deferred = (counters.needs_input_deferred ?? 0) + 1;
          continue;
        }
        for (const x of auto.resolved) {
          const t = open.find((k) => k.fieldId === x.row.id)!;
          await resolveHumanTask(ctx.db, t.id, { resolution: { auto: true, answer: x.value ?? '', source: x.result.valueSource, reason: x.result.reason }, by: `stage:${STAGE_NAMES.needsInput}`, status: 'done' });
        }
        const stuck = new Set(auto.unresolved.map((r) => r.id));
        for (const t of open) if (!rows.some((r) => r.id === t.fieldId)) await resolveHumanTask(ctx.db, t.id, { resolution: { auto: true, reason: 'field no longer exists' }, by: `stage:${STAGE_NAMES.needsInput}`, status: 'skipped' });
        try {
          if (stuck.size > 0) {
            for (const t of open) if (stuck.has(t.fieldId!)) await resolveHumanTask(ctx.db, t.id, { resolution: { auto: true, reason: 'cannot be answered honestly' }, by: `stage:${STAGE_NAMES.needsInput}`, status: 'skipped' });
            const names = auto.unresolved.map((r) => r.label).join(' | ').slice(0, 300);
            await transitionApplication(ctx.db, {
              applicationId: app.id,
              from: 'NEEDS_INPUT',
              to: 'CANCELLED',
              actor: `stage:${STAGE_NAMES.needsInput}`,
              runId: ctx.runId,
              action: 'STATUS_CHANGED',
              result: 'skipped',
              reasonDetail: `cannot answer required field(s) without inventing facts: ${names}`,
              summary: `Cancelled: required field(s) cannot be answered honestly (${names})`,
              evidence: { fields: auto.unresolved.map((r) => r.atsFieldId) },
            });
            counters.needs_input_cancelled = (counters.needs_input_cancelled ?? 0) + 1;
            continue;
          }
          if (open.length > 0) {
            await transitionApplication(ctx.db, {
              applicationId: app.id,
              from: 'NEEDS_INPUT',
              to: 'FORM_INSPECTED',
              actor: `stage:${STAGE_NAMES.needsInput}`,
              runId: ctx.runId,
              summary: `The agent answered ${auto.resolved.length} open question(s) itself; re-filling the form`,
              evidence: { autoAnswered: auto.resolved.length },
            });
            counters.needs_input_resumed++;
            continue;
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'ConcurrentTransitionError') continue;
          throw err;
        }
      }
      if (tasks.some((t) => t.status === 'open')) continue;

      const fields = await ctx.db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
      const byId = new Map<string, FieldRow>(fields.map((f) => [f.id, f]));

      let applied = 0;
      let saved = 0;
      try {
        await ctx.db.transaction(async (tx) => {
          for (const t of tasks) {
            if (t.status !== 'done') continue;
            const row = byId.get(t.fieldId!);
            if (!row) continue;
            const res = (t.resolution ?? {}) as Record<string, unknown>;
            if (res.auto === true) continue; // answered by the agent: already written to the row
            const answerRaw = res.answer ?? res.value;
            if (typeof answerRaw !== 'string' || answerRaw.trim() === '') continue;
            const answer = answerRaw.trim();
            // The web may already have written human_value directly: never overwrite it (idempotent).
            if (row.humanValue === null) {
              await tx
                .update(applicationFields)
                .set({ humanValue: answer, finalValue: coerceValue(row, answer) ?? answer, valueSource: 'human', needsHuman: false, updatedAt: sql`now()` })
                .where(eq(applicationFields.id, row.id));
              row.humanValue = answer;
              applied++;
            }
            if (res.saveAsStanding === true) {
              const key = typeof res.standingKey === 'string' && res.standingKey.trim() ? res.standingKey.trim() : standingKeyFor(row.label);
              await tx
                .insert(standingAnswers)
                .values({ key, question: row.label, answer, fieldClass: row.fieldClass, createdBy: t.resolvedBy ?? 'human' })
                .onConflictDoUpdate({
                  target: standingAnswers.key,
                  set: { question: row.label, answer, fieldClass: row.fieldClass, createdBy: t.resolvedBy ?? 'human', updatedAt: sql`now()` },
                });
              saved++;
            }
          }

          // Nothing new and something required is still empty -> keep waiting (e.g. every task was skipped).
          const stillMissing = fields.some((f) => f.required && !isFileRow(f) && (f.humanValue ?? null) === null && (f.needsHuman || !(f.proposedValue ?? '').trim()));
          if (applied === 0 && stillMissing) return;

          await transitionApplication(tx, {
            applicationId: app.id,
            from: 'NEEDS_INPUT',
            to: 'FORM_INSPECTED',
            actor: `stage:${STAGE_NAMES.needsInput}`,
            runId: ctx.runId,
            summary: `Your answers were applied (${applied}); re-filling the form`,
            evidence: { applied, standingAnswersSaved: saved },
          });
          counters.needs_input_resumed++;
          counters.standing_answers_saved += saved;
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'ConcurrentTransitionError') continue;
        throw err;
      }
      if (applied === 0 && counters.needs_input_resumed === 0) counters.needs_input_waiting++;
    }
    return { counters };
  },
  };
}

export const needsInputResolverStage: TickStage = createNeedsInputResolver();
