// Application creation + document preparation.
//   planner (tick): SHORTLISTED job without an application -> applications row (PREPARING) | manual task
//   prepare (row):  PREPARING -> DOCS_READY (resume / cover letter generated through the DocumentService)
import { and, count, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { classifyField, profileString } from '@career-ops/apply';
import { isFallbackJob, isJobTooOld, jobAgeDays, loadProfile, normalizeCompany, type ApplicationStatus, type AtsAdapter, type FormField } from '@career-ops/core';
import { isPastedLink, LINK_SOURCE_ID } from '../link-intake.ts';
import { detectAtsFromUrl } from '@career-ops/sources';
import { findApplyEmail, mailtoUrl } from '../../email-apply.ts';
import { createHumanTask, emitEvent, resolveHumanTask, schema, transitionApplication, transitionJob, type Application, type Job } from '@career-ops/db';
import type { RowStage, StageContext, TickStage } from '../../stage.ts';
import {
  STAGE_NAMES,
  adapterFor,
  applyUrlOf,
  extractFormResolvingExternal,
  formWantsCoverLetter,
  loadJob,
  resolveDeps,
  type ApplicationDeps,
} from './shared.ts';

const { jobs, applications, humanTasks } = schema;

const PLANNER_BATCH = 50;

/**
 * The job's apply link is a company career page that the resolver now maps to a supported posting: point the job
 * at that posting (provenance recorded) and close its "apply manually" task. null = still unsupported.
 */
async function rerouteCareerSite(ctx: StageContext, deps: ApplicationDeps, job: Job): Promise<{ job: Job; adapter: AtsAdapter } | null> {
  const from = applyUrlOf(job);
  let ref = detectAtsFromUrl(from);
  let moved: Job | null = ref && ref.postingUrl !== from ? { ...job, applicationUrl: ref.postingUrl } : null;
  let adapter = moved ? adapterFor(deps, moved) : null;
  if (!adapter && /[?&]gh_jid=\d|^https?:\/\/grnh\.se\//i.test(from)) {
    // A company page that embeds a Greenhouse form (…?gh_jid=, grnh.se short link): find the board it belongs to.
    ref = await deps.resolveCompanyLink(from, job.company).catch(() => null);
    moved = ref ? { ...job, applicationUrl: ref.postingUrl } : null;
    adapter = moved ? adapterFor(deps, moved) : null;
  }
  if (!ref || !moved || !adapter) return null;
  const at = new Date().toISOString();
  const provenance = {
    ...job.provenance,
    ats: { source: 'derived', method: 'derived' as const, path: `rerouted ${from}`, at, value: { kind: ref.kind, slug: ref.slug ?? null, jobId: ref.jobId ?? null, resolvedFrom: from } },
  };
  await ctx.db.update(jobs).set({ applicationUrl: ref.postingUrl, provenance, updatedAt: sql`now()` }).where(eq(jobs.id, job.id));
  const [task] = await ctx.db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, `apply_manually:${job.id}`), eq(humanTasks.status, 'open'))).limit(1);
  if (task) await resolveHumanTask(ctx.db, task.id, { status: 'done', by: `stage:${STAGE_NAMES.planner}`, resolution: { reroutedTo: ref.postingUrl, ats: ref.kind } });
  await emitEvent(ctx.db, {
    runId: ctx.runId,
    jobId: job.id,
    actor: `stage:${STAGE_NAMES.planner}`,
    action: 'STATUS_CHANGED',
    result: 'ok',
    summary: `${job.company}: career site ${new URL(from).host} is ${ref.kind}; applying through ${ref.postingUrl}`,
    evidence: { from, to: ref.postingUrl, ats: ref.kind },
  });
  return { job: { ...moved, provenance }, adapter };
}

/**
 * The posting has no form the agent can fill but asks applicants to email an address ("send your résumé to
 * jobs@acme.com"): apply by email. The job's application URL becomes a mailto: link (recorded in provenance).
 */
async function rerouteToEmail(ctx: StageContext, deps: ApplicationDeps, job: Job): Promise<{ job: Job; adapter: AtsAdapter } | null> {
  const from = job.applicationUrl;
  // A real web form we cannot fill is not an email posting; only jobs without a form link (or whose link is the
  // listing itself, e.g. a Hacker News comment) are read for an address.
  if (from && from !== job.url && !/news\.ycombinator\.com/.test(from)) return null;
  const addr = findApplyEmail(`${job.descriptionText}\n${job.descriptionHtml ?? ''}`);
  if (!addr) return null;
  const to = mailtoUrl(addr, { company: job.company, title: job.title, url: job.url });
  const moved: Job = { ...job, applicationUrl: to };
  const adapter = adapterFor(deps, moved);
  if (!adapter) return null;
  const at = new Date().toISOString();
  const provenance = { ...job.provenance, ats: { source: 'derived', method: 'derived' as const, path: 'apply email in the posting', at, value: { kind: 'email', address: addr, resolvedFrom: from ?? job.url } } };
  await ctx.db.update(jobs).set({ applicationUrl: to, provenance, updatedAt: sql`now()` }).where(eq(jobs.id, job.id));
  const [task] = await ctx.db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, `apply_manually:${job.id}`), eq(humanTasks.status, 'open'))).limit(1);
  if (task) await resolveHumanTask(ctx.db, task.id, { status: 'done', by: `stage:${STAGE_NAMES.planner}`, resolution: { emailTo: addr } });
  await emitEvent(ctx.db, { runId: ctx.runId, jobId: job.id, actor: `stage:${STAGE_NAMES.planner}`, action: 'STATUS_CHANGED', result: 'ok', summary: `${job.company}: the posting asks for applications by email; applying to ${addr}`, evidence: { to: addr } });
  return { job: { ...moved, provenance }, adapter };
}

export interface ApplicationPlannerFilter {
  /** Only consider this job (the one-URL CLI). Omit to plan the whole queue. */
  jobId?: string;
}

export function createApplicationPlannerStage(over: Partial<ApplicationDeps> = {}, filter: ApplicationPlannerFilter = {}): TickStage {
  const deps = resolveDeps(over);
  return {
    name: STAGE_NAMES.planner,
    enabled: (s) => s.stages.applications && !s.paused,
    async tick(ctx) {
      const counters = { app_created: 0, app_capped: 0, app_unsupported: 0, app_fallback_waiting: 0, app_same_posting: 0 };
      const cap = ctx.settings.submissions.maxPerCompanyPer30Days;
      const maxAge = ctx.settings.maxJobAgeDays;
      // Links the candidate pasted come first, in paste order: they chose those jobs, so no age or market filter. Board
      // Easy Apply jobs come next (no human check at submit).
      // Then jobs the search found, best evaluations first (so the per-company cap keeps the strongest posting), only
      // while the posting is younger than settings.maxJobAgeDays (filtered here so stale rows never fill the batch).
      const pasted = eq(jobs.sourceId, LINK_SOURCE_ID);
      const fresh = maxAge > 0 ? sql`coalesce(${jobs.postedAt}, ${jobs.firstSeenAt}) >= now() - make_interval(secs => ${maxAge * 86_400}::float8)` : sql`true`;
      const candidates = await ctx.db
        .select({ job: jobs })
        .from(jobs)
        .leftJoin(applications, eq(applications.jobId, jobs.id))
        .where(and(eq(jobs.status, 'SHORTLISTED'), isNull(applications.id), or(pasted, fresh), filter.jobId ? eq(jobs.id, filter.jobId) : undefined))
        .orderBy(
          sql`(${jobs.sourceId} = ${LINK_SOURCE_ID}) desc`,
          // Then jobs applied to inside the board (LinkedIn Easy Apply etc.): they can be sent without a human check.
          sql`(${jobs.provenance} -> 'applyType' -> 'value' ->> 'applyType' = 'board_easy_apply') desc nulls last`,
          sql`(case when ${jobs.sourceId} = ${LINK_SOURCE_ID} then null else ${jobs.evaluationScore} end) desc nulls last`,
          jobs.createdAt,
        )
        .limit(PLANNER_BATCH);

      // Last-resort markets (US remote open to Canadians) only when nothing else is waiting: no other fresh shortlisted
      // job and no other application still in progress. Pasted links never count as last-resort.
      const primaryWaiting = candidates.some(({ job }) => isPastedLink(job) || !isFallbackJob(job, ctx.settings.markets)) || (await primaryInProgress(ctx));

      for (const { job: listed } of candidates) {
        if (ctx.signal.aborted) break;
        if (!isPastedLink(listed) && primaryWaiting && isFallbackJob(listed, ctx.settings.markets)) {
          counters.app_fallback_waiting++;
          continue;
        }
        // The same posting reached us twice, once pasted and once found by the search: one application is enough.
        // (Found-vs-found copies are already merged by normalize.)
        if (await samePostingApplied(ctx, listed)) {
          await transitionJob(ctx.db, {
            jobId: listed.id,
            from: 'SHORTLISTED',
            to: 'ARCHIVED',
            actor: `stage:${STAGE_NAMES.planner}`,
            runId: ctx.runId,
            reasonCode: 'DUPLICATE_FINGERPRINT',
            reasonDetail: 'already applying to this posting (pasted and found: same company and title)',
            summary: `${listed.company} — ${listed.title}: already applying to this posting`,
          });
          counters.app_same_posting++;
          continue;
        }
        let job = listed;
        let adapter = adapterFor(deps, job);
        if (!adapter) {
          // A company career site that fronts a supported system (stripe.com -> Greenhouse): apply there instead.
          const moved = (await rerouteCareerSite(ctx, deps, job)) ?? (await rerouteToEmail(ctx, deps, job));
          if (moved) ({ job, adapter } = moved);
        } else {
          // A job that was "apply manually" before this adapter existed: its task is now handled by the agent.
          const [stale] = await ctx.db.select({ id: humanTasks.id }).from(humanTasks).where(and(eq(humanTasks.dedupeKey, `apply_manually:${job.id}`), eq(humanTasks.status, 'open'))).limit(1);
          if (stale) await resolveHumanTask(ctx.db, stale.id, { status: 'done', by: `stage:${STAGE_NAMES.planner}`, resolution: { handledBy: adapter.ats } });
        }
        if (!adapter) {
          // Once per job, ever: a resolved/skipped task must not be recreated every tick.
          const dedupeKey = `apply_manually:${job.id}`;
          const [existing] = await ctx.db.select({ id: humanTasks.id }).from(humanTasks).where(eq(humanTasks.dedupeKey, dedupeKey)).limit(1);
          if (!existing) {
            await createHumanTask(ctx.db, {
              type: 'APPLY_MANUALLY',
              title: `${job.company} — ${job.title}: apply manually`,
              question: 'This posting is not on an application system the agent can fill. Apply yourself if you want the role.',
              reason: `Unsupported application system for ${applyUrlOf(job)}`,
              links: [{ label: 'Job posting', href: job.url }, ...(job.applicationUrl && job.applicationUrl !== job.url ? [{ label: 'Application form', href: job.applicationUrl }] : [])],
              jobId: job.id,
              dedupeKey,
            });
            counters.app_unsupported++;
          }
          continue;
        }

        const [{ n } = { n: 0 }] = await ctx.db
          .select({ n: count() })
          .from(applications)
          .innerJoin(jobs, eq(applications.jobId, jobs.id))
          .where(
            and(
              sql`lower(${jobs.company}) = lower(${job.company})`,
              ne(applications.status, 'CANCELLED'),
              gte(applications.createdAt, sql`now() - make_interval(days => ${ctx.settings.submissions.companyWindowDays}::int)`),
            ),
          );
        if (cap > 0 && n >= cap) {
          counters.app_capped++;
          ctx.log('application planner: per-company cap reached', { company: job.company, jobId: job.id, cap });
          continue;
        }

        await ctx.db.transaction(async (tx) => {
          const rows = await tx
            .insert(applications)
            .values({ jobId: job.id, ats: adapter.ats, status: 'PREPARING', runId: ctx.runId })
            .onConflictDoNothing({ target: applications.jobId })
            .returning({ id: applications.id });
          const created = rows[0];
          if (!created) return;
          await emitEvent(tx, {
            runId: ctx.runId,
            jobId: job.id,
            applicationId: created.id,
            actor: `stage:${STAGE_NAMES.planner}`,
            action: 'APPLICATION_STARTED',
            result: 'ok',
            summary: `Application started: ${job.company} — ${job.title} (${adapter.ats})`,
            evidence: { ats: adapter.ats, applyUrl: applyUrlOf(job) },
          });
          counters.app_created++;
        });
      }
      return { counters };
    },
  };
}

const IN_PROGRESS: ApplicationStatus[] = ['PREPARING', 'DOCS_READY', 'FORM_INSPECTED', 'FORM_FILLED', 'NEEDS_INPUT', 'READY_FOR_REVIEW', 'APPROVED', 'SUBMITTING'];

/** True while an application for a pasted link or a job outside the fallback markets is still being prepared or sent. */
async function primaryInProgress(ctx: StageContext): Promise<boolean> {
  const rows = await ctx.db
    .select({ sourceId: jobs.sourceId, country: jobs.country, locations: jobs.locations })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .where(inArray(applications.status, IN_PROGRESS));
  return rows.some((j) => isPastedLink(j) || !isFallbackJob(j, ctx.settings.markets));
}

/** A job from the other input (pasted vs found) with the same company and title already has a live (not cancelled)
 *  application. */
async function samePostingApplied(ctx: StageContext, job: Job): Promise<boolean> {
  if (!job.title.trim()) return false;
  const [hit] = await ctx.db
    .select({ id: applications.id })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .where(
      and(
        ne(jobs.id, job.id),
        isPastedLink(job) ? ne(jobs.sourceId, LINK_SOURCE_ID) : eq(jobs.sourceId, LINK_SOURCE_ID),
        sql`regexp_replace(lower(${jobs.company}), '[^a-z0-9]', '', 'g') = ${normalizeCompany(job.company)}`,
        sql`lower(trim(${jobs.title})) = ${job.title.trim().toLowerCase()}`,
        ne(applications.status, 'CANCELLED'),
      ),
    )
    .limit(1);
  return hit !== undefined;
}

/** Cancel an application for a found job whose posting is older than settings.maxJobAgeDays (hidden like the other
 *  `skipped:` rows). Pasted links are never cancelled for age. */
export async function skipStale(ctx: StageContext, app: Application, job: Job, from: ApplicationStatus, actor: `stage:${string}`): Promise<void> {
  const age = jobAgeDays(job);
  await transitionApplication(ctx.db, {
    applicationId: app.id,
    from,
    to: 'CANCELLED',
    actor,
    runId: ctx.runId,
    action: 'STATUS_CHANGED',
    result: 'skipped',
    reasonDetail: `skipped: posted more than ${ctx.settings.maxJobAgeDays} days ago`,
    summary: `Skipped ${job.company}: posted ${age === null ? '?' : age.toFixed(1)} days ago (limit ${ctx.settings.maxJobAgeDays})`,
    evidence: { postedAt: job.postedAt, firstSeenAt: job.firstSeenAt },
  });
}

/** A found job (not a pasted link) whose posting is now too old to apply to. */
export const isStaleFoundJob = (job: Job, maxJobAgeDays: number, now?: Date): boolean => !isPastedLink(job) && isJobTooOld(job, maxJobAgeDays, now);

const LINK_KEYS: Record<string, { what: string; path: string }> = {
  github: { what: 'a GitHub profile', path: 'candidate.github' },
  website: { what: 'a portfolio / website', path: 'candidate.portfolio_url' },
};

/** Required GitHub / portfolio fields the profile has no value for ("none", blank or TBD). */
export function missingRequiredLinks(fields: FormField[], profile: Record<string, unknown>): Array<{ label: string; what: string }> {
  const out: Array<{ label: string; what: string }> = [];
  for (const f of fields) {
    if (!f.required) continue;
    const link = LINK_KEYS[classifyField(f).key ?? ''];
    if (link && profileString(profile, link.path) === null) out.push({ label: f.label, what: link.what });
  }
  return out;
}

export function createPrepareStage(over: Partial<ApplicationDeps> = {}): RowStage<'applications'> {
  const deps = resolveDeps(over);
  return {
    name: STAGE_NAMES.prepare,
    table: 'applications',
    input: 'PREPARING',
    batchSize: 3,
    leaseMs: 10 * 60_000,
    enabled: (s) => s.stages.applications,
    async process(app: Application, ctx) {
      let job = await loadJob(ctx.db, app.jobId);
      // A found posting that aged past the freshness limit while queued: skip it before any browser / LLM work.
      if (isStaleFoundJob(job, ctx.settings.maxJobAgeDays)) {
        await skipStale(ctx, app, job, 'PREPARING', `stage:${STAGE_NAMES.prepare}`);
        return;
      }
      const adapter = adapterFor(deps, job);
      if (!adapter) throw new Error(`no ATS adapter for ${applyUrlOf(job)}`);

      const extracted = await extractFormResolvingExternal(ctx, deps, job, adapter, app, 'PREPARING', `stage:${STAGE_NAMES.prepare}`);
      // No in-board apply and no supported ATS behind it: parked as APPLY_MANUALLY (terminal).
      if (!extracted) return;
      job = extracted.job;
      const form = extracted.form;

      // A required link the candidate does not have (GitHub / portfolio) can never be answered honestly:
      // skip the job quietly before any document is generated (no inbox task, no LLM calls).
      const profile = loadProfile(ctx.rootDir) as Record<string, unknown>;
      const lacking = missingRequiredLinks(form.fields, profile);
      if (lacking.length > 0) {
        await transitionApplication(ctx.db, {
          applicationId: app.id,
          from: 'PREPARING',
          to: 'CANCELLED',
          actor: `stage:${STAGE_NAMES.prepare}`,
          runId: ctx.runId,
          action: 'STATUS_CHANGED',
          result: 'skipped',
          reasonDetail: `skipped: requires ${lacking.map((l) => l.what).join(' + ')}`,
          summary: `Skipped ${job.company}: the form requires ${lacking.map((l) => l.what).join(' and ')}, which you don't have`,
          evidence: { fields: lacking.map((l) => l.label) },
        });
        return;
      }

      const needCoverLetter = formWantsCoverLetter(form, classifyField);
      const docs = await (await deps.documents()).prepareDocuments(ctx, job, { needCoverLetter, applicationId: app.id });

      const factGuardOk = docs.factGuard?.ok !== false;
      if (!factGuardOk) {
        await emitEvent(ctx.db, {
          runId: ctx.runId,
          jobId: job.id,
          applicationId: app.id,
          actor: `stage:${STAGE_NAMES.prepare}`,
          action: 'FACT_GUARD_FAILED',
          result: 'skipped',
          summary: `Fact guard flagged ${docs.factGuard.unsupported.length} unsupported claim(s); documents fell back to the original text`,
          evidence: { unsupported: docs.factGuard.unsupported },
        });
      }

      await transitionApplication(ctx.db, {
        applicationId: app.id,
        from: 'PREPARING',
        to: 'DOCS_READY',
        actor: `stage:${STAGE_NAMES.prepare}`,
        runId: ctx.runId,
        action: 'DOCUMENT_CREATED',
        summary: `Documents ready for ${job.company}${needCoverLetter ? ' (resume + cover letter)' : ' (resume)'}`,
        evidence: {
          documentIds: docs.documentIds,
          resumeSha256: docs.resumeSha256,
          coverLetterSha256: docs.coverLetterSha256,
          needCoverLetter,
          factGuardOk,
          factGuardUnsupported: docs.factGuard?.unsupported?.length ?? 0,
        },
      });
    },
  };
}
