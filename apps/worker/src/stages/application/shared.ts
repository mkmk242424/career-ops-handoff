// Shared helpers for the application stages (planner, prepare, inspect, fill, needs-input resolver).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { greenhouseAdapter, leverAdapter, ashbyAdapter, workableAdapter, gemAdapter, linkedinEasyApplyAdapter, indeedApplyAdapter, ziprecruiterApplyAdapter, workdayAdapter, eightfoldAdapter, configureEightfold, phenomAdapter, configurePhenom, configureBoardApply, BoardBudgetError, BoardChallengeError, BoardExternalApplyError, mapToOption, normalizeKey, canonicalKeys, sameLocation } from '@career-ops/apply';
import { detectAtsFromUrl, repoRoot, resolveGreenhouseCompanyLink, type AtsRef } from '@career-ops/sources';
import { loadProfile, packageHash, type ApplicationStatus, type AtsAdapter, type FormField, type FormSchema, type ReviewPackage } from '@career-ops/core';
import { createHumanTask, emitEvent, schema, transitionApplication, type Application, type Db, type Job } from '@career-ops/db';
import type { DocumentService, PreparedDocuments } from '../../documents/contract.ts';
import { getBrowserSessions, type BrowserSessions } from '../../browser/session.ts';
import { DeferError, type StageContext } from '../../stage.ts';
import { bindBoardBudget } from '../../browser/board-store.ts';
import { emailAdapter } from '../../email-apply.ts';
import { bindWorkday, deferWorkdayProblem, resolveWorkdayTasks } from '../../browser/workday.ts';

const { applicationFields, applications, documents, evaluations, humanTasks, jobSources, artifacts } = schema;

export type FieldRow = typeof applicationFields.$inferSelect;

export interface ApplicationDeps {
  adapters: AtsAdapter[];
  /** Lazy so the worker can boot (and tests can run) without the document service. */
  documents: () => Promise<DocumentService>;
  browser: (rootDir: string) => BrowserSessions;
  /** Company career link -> the Greenhouse posting it hides (network). null = not found. */
  resolveCompanyLink: (url: string, company: string) => Promise<AtsRef | null>;
}

export const STAGE_NAMES = {
  planner: 'application-planner',
  prepare: 'application-prepare',
  inspect: 'application-inspect',
  fill: 'application-fill',
  needsInput: 'application-needs-input',
} as const;

export function resolveDeps(over: Partial<ApplicationDeps> = {}): ApplicationDeps {
  const browser = over.browser ?? ((rootDir: string) => getBrowserSessions(rootDir));
  // The in-platform apply adapters (LinkedIn / Indeed) reach their logged-in profile through the same session manager
  // (and per-platform mutex) as fill/submit, so discovery-style profile locking never collides with an inspect walk.
  configureBoardApply({ withPage: (kind, fn) => browser(repoRoot()).withPage(kind, (page) => fn(page as never)).then((r) => r.value) });
  // Workday: encrypted per-tenant credentials, optional Gmail reader, profile e-mail, cv.md and its own persistent browser profile.
  bindWorkday(repoRoot(), { browser });
  // Phenom career sites: inspect walks the wizard in the shared browser; work history / education come from cv.md.
  configurePhenom({
    withPage: (fn) => browser(repoRoot()).withPage('phenom', (page) => fn(page as never)).then((r) => r.value),
    readCv: () => readIfExists(join(repoRoot(), 'cv.md')) ?? '',
  });
  // Eightfold: the candidate's country decides which State/Province question applies.
  configureEightfold({
    candidateCountry: () => {
      try {
        const l = (loadProfile(repoRoot()) as { location?: { country?: unknown } }).location;
        return typeof l?.country === 'string' && l.country.trim() ? l.country.trim() : null;
      } catch {
        return null;
      }
    },
  });
  return {
    adapters: over.adapters ?? [greenhouseAdapter, leverAdapter, ashbyAdapter, workableAdapter, gemAdapter, linkedinEasyApplyAdapter, indeedApplyAdapter, ziprecruiterApplyAdapter, workdayAdapter, eightfoldAdapter, phenomAdapter, emailAdapter],
    documents:
      over.documents ??
      (async () => {
        // Variable specifier: the module is owned by the documents worker and may not exist yet.
        const spec = '../../documents/index.ts';
        const mod = (await import(/* @vite-ignore */ spec)) as { createDocumentService: () => DocumentService };
        return mod.createDocumentService();
      }),
    browser,
    resolveCompanyLink: over.resolveCompanyLink ?? ((url, company) => resolveGreenhouseCompanyLink(url, company)),
  };
}

export const applyUrlOf = (job: Job): string => job.applicationUrl ?? job.url;

/** Adapters that apply inside a job board (Easy Apply style) rather than on an ATS. */
export const BOARD_ADAPTER_KINDS: readonly string[] = ['linkedin', 'indeed', 'ziprecruiter'];

export function adapterFor(deps: ApplicationDeps, job: Pick<Job, 'url' | 'applicationUrl'> & { sourceId?: string }): AtsAdapter | null {
  // Jobs discovered through an ATS's own API are applied to through that ATS: the adapter builds
  // the apply URL from the board slug + job id on the ATS's own host (e.g. the Greenhouse embed
  // form for boards hosted on a company site), so the listing's company-domain URL doesn't matter.
  const kind = job.sourceId?.split(':')[0];
  const bySource = kind ? deps.adapters.find((a) => a.ats === kind) : undefined;
  const target = job.applicationUrl ?? job.url;
  const atsByUrl = () => deps.adapters.find((a) => !BOARD_ADAPTER_KINDS.includes(a.ats) && a.matches(target)) ?? null;
  if (bySource && BOARD_ADAPTER_KINDS.includes(bySource.ats)) {
    // Board-discovered job: apply in-platform only when the apply link is the board's own job page (board_easy_apply).
    // A job whose apply link was resolved to an ATS keeps using that ATS's adapter.
    return bySource.matches(target) ? bySource : atsByUrl();
  }
  if (bySource) return bySource;
  // Pasted links (manual:links): the URL that will be opened decides. An employer / ATS link uses that ATS's adapter;
  // a job-board page (LinkedIn Easy Apply, Indeed Apply, ZipRecruiter 1-Click) uses the board's own form.
  return atsByUrl() ?? deps.adapters.find((a) => BOARD_ADAPTER_KINDS.includes(a.ats) && a.matches(target)) ?? null;
}

export async function loadJob(db: Db, id: string): Promise<Job> {
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, id));
  if (!job) throw new Error(`job ${id} not found`);
  return job;
}

export async function latestEvaluation(db: Db, jobId: string) {
  const [row] = await db.select().from(evaluations).where(eq(evaluations.jobId, jobId)).orderBy(desc(evaluations.createdAt)).limit(1);
  return row ?? null;
}

export async function extractFormFor(db: Db, adapter: AtsAdapter, job: Job): Promise<FormSchema> {
  const [src] = await db.select({ config: jobSources.config }).from(jobSources).where(eq(jobSources.id, job.sourceId));
  if (BOARD_ADAPTER_KINDS.includes(adapter.ats)) bindBoardBudget(db);
  try {
    const form = await adapter.extractForm({
      url: job.url,
      applicationUrl: job.applicationUrl,
      sourceConfig: src?.config ?? {},
      sourceJobId: job.sourceJobId,
    });
    if (adapter.ats === 'workday') await resolveWorkdayTasks(db, new URL(form.applyUrl).host).catch(() => undefined);
    return form;
  } catch (e) {
    // Workday account problems (unverified account, existing account, CAPTCHA): one human task, then wait and retry.
    if (adapter.ats === 'workday') await deferWorkdayProblem(db, job, e);
    // The platform's daily envelope / a pause / a challenge is a reason to wait, not a failed attempt.
    if (e instanceof BoardBudgetError) throw new DeferError(e.message, e.retryAfterMs);
    if (e instanceof BoardChallengeError) throw new DeferError(`${e.message} (platform paused; see the open task)`, 6 * 3_600_000);
    throw e;
  }
}

/**
 * The board's own apply button sends applicants to the employer: point the job at that system when it is one the
 * agent can fill (Greenhouse, Lever, Ashby, ...), recording provenance. null = not a supported system.
 */
async function rerouteExternalApply(
  ctx: StageContext,
  deps: ApplicationDeps,
  job: Job,
  externalUrl: string,
): Promise<{ job: Job; adapter: AtsAdapter } | null> {
  const from = applyUrlOf(job);
  let ref = detectAtsFromUrl(externalUrl);
  let moved: Job | null = ref ? { ...job, applicationUrl: ref.postingUrl } : null;
  let adapter = moved ? adapterFor(deps, moved) : null;
  if (!adapter && /[?&]gh_jid=\d|^https?:\/\/grnh\.se\//i.test(externalUrl)) {
    // A company page that embeds a Greenhouse form (…?gh_jid=, grnh.se short link): find the board it belongs to.
    ref = await deps.resolveCompanyLink(externalUrl, job.company).catch(() => null);
    moved = ref ? { ...job, applicationUrl: ref.postingUrl } : null;
    adapter = moved ? adapterFor(deps, moved) : null;
  }
  if (!ref || !moved || !adapter) return null;
  const at = new Date().toISOString();
  const provenance = {
    ...job.provenance,
    ats: {
      source: 'derived',
      method: 'derived' as const,
      path: `board external apply -> ${externalUrl}`,
      at,
      value: { kind: ref.kind, slug: ref.slug ?? null, jobId: ref.jobId ?? null, resolvedFrom: externalUrl },
    },
  };
  await ctx.db.update(schema.jobs).set({ applicationUrl: ref.postingUrl, provenance, updatedAt: sql`now()` }).where(eq(schema.jobs.id, job.id));
  await emitEvent(ctx.db, {
    runId: ctx.runId,
    jobId: job.id,
    actor: 'system',
    action: 'STATUS_CHANGED',
    result: 'ok',
    summary: `${job.company}: the board sends this application to ${new URL(externalUrl).host}; applying through ${ref.kind}`,
    evidence: { from, to: ref.postingUrl, ats: ref.kind },
  });
  return { job: { ...moved, provenance }, adapter };
}

/**
 * The posting has no form the agent can fill (the board sends it to an unsupported site): open one APPLY_MANUALLY
 * task and park the application as UNSUPPORTED_FORM. Terminal, so the row is never claimed again: no retry loop.
 */
async function parkManualApply(
  ctx: StageContext,
  job: Job,
  applicationId: string,
  from: ApplicationStatus,
  actor: `stage:${string}`,
  detail: string,
  externalUrl: string | null,
): Promise<void> {
  const dedupeKey = `apply_manually:${job.id}`;
  // Once per job, ever: a resolved/skipped task must not be recreated every time the row is seen.
  const [existing] = await ctx.db.select({ id: humanTasks.id }).from(humanTasks).where(eq(humanTasks.dedupeKey, dedupeKey)).limit(1);
  if (!existing) {
    const form = externalUrl ?? (job.applicationUrl && job.applicationUrl !== job.url ? job.applicationUrl : null);
    await createHumanTask(ctx.db, {
      type: 'APPLY_MANUALLY',
      title: `${job.company} — ${job.title}: apply manually`,
      question: 'This posting has no application form the agent can fill. Apply yourself if you want the role.',
      reason: detail,
      links: [{ label: 'Job posting', href: job.url }, ...(form ? [{ label: 'Application form', href: form }] : [])],
      jobId: job.id,
      applicationId,
      dedupeKey,
    });
  }
  await transitionApplication(ctx.db, {
    applicationId,
    from,
    to: 'UNSUPPORTED_FORM',
    actor,
    runId: ctx.runId,
    action: 'STATUS_CHANGED',
    result: 'skipped',
    reasonDetail: `apply manually: ${detail}`,
    summary: `${job.company}: apply manually — ${detail}`,
    evidence: { externalUrl, board: job.applicationUrl },
  });
}

/**
 * Read the form, resolving a board posting that has no in-platform apply:
 *   - the board's "Apply on company site" target is a supported ATS -> reroute the job there and read that form;
 *   - otherwise park the application as UNSUPPORTED_FORM + APPLY_MANUALLY (terminal, never retried).
 * Returns null when the application was parked.
 */
export async function extractFormResolvingExternal(
  ctx: StageContext,
  deps: ApplicationDeps,
  job: Job,
  adapter: AtsAdapter,
  app: Pick<Application, 'id' | 'ats'>,
  from: ApplicationStatus,
  actor: `stage:${string}`,
): Promise<{ job: Job; adapter: AtsAdapter; form: FormSchema } | null> {
  try {
    return { job, adapter, form: await extractFormFor(ctx.db, adapter, job) };
  } catch (e) {
    if (!(e instanceof BoardExternalApplyError)) throw e;
    const moved = e.externalUrl ? await rerouteExternalApply(ctx, deps, job, e.externalUrl) : null;
    if (!moved) {
      await parkManualApply(ctx, job, app.id, from, actor, e.message, e.externalUrl);
      return null;
    }
    // submit picks its adapter from applications.ats: keep the row in step with the rerouted posting.
    await ctx.db.update(applications).set({ ats: moved.adapter.ats, updatedAt: sql`now()` }).where(eq(applications.id, app.id));
    return { job: moved.job, adapter: moved.adapter, form: await extractFormFor(ctx.db, moved.adapter, moved.job) };
  }
}

/** Does this form have a cover-letter upload/text field? (decides whether a cover letter is generated) */
export function formWantsCoverLetter(form: FormSchema, classify: (f: FormField) => { key: string | null; skip: boolean }): boolean {
  return form.fields.some((f) => {
    const c = classify(f);
    return !c.skip && c.key === 'cover_letter';
  });
}

// ── documents ───────────────────────────────────────────────────────────────

export interface DocPaths {
  resumePath: string | null;
  resumeSha: string | null;
  coverLetterPath: string | null;
  coverLetterSha: string | null;
}

const absPath = (rootDir: string, p: string): string => (isAbsolute(p) ? p : resolve(rootDir, p));

/** Current resume/cover documents for an application, from the documents table (newest wins). */
export async function currentDocs(ctx: StageContext, job: Job, app: Application): Promise<DocPaths> {
  const rows = await ctx.db
    .select()
    .from(documents)
    .where(and(eq(documents.jobId, job.id), inArray(documents.kind, ['cv_pdf', 'cover_letter'])))
    .orderBy(desc(documents.createdAt));
  const mine = rows.filter((r) => r.applicationId === app.id || r.applicationId === null);
  const pick = (kind: string) => mine.find((r) => r.kind === kind && r.path);
  const resume = pick('cv_pdf');
  const cover = pick('cover_letter');
  return {
    resumePath: resume?.path ? absPath(ctx.rootDir, resume.path) : null,
    resumeSha: resume?.artifactSha ?? null,
    coverLetterPath: cover?.path ? absPath(ctx.rootDir, cover.path) : null,
    coverLetterSha: cover?.artifactSha ?? null,
  };
}

export function docsFromPrepared(p: PreparedDocuments): DocPaths {
  return { resumePath: p.resumePdfPath, resumeSha: p.resumeSha256, coverLetterPath: p.coverLetterPath, coverLetterSha: p.coverLetterSha256 };
}

// ── profile inputs ──────────────────────────────────────────────────────────

export function readIfExists(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
}

export async function loadStandingAnswers(db: Db): Promise<Map<string, { answer: string; fieldClass: string }>> {
  const rows = await db.select().from(schema.standingAnswers);
  return new Map(rows.map((r) => [r.key, { answer: r.answer, fieldClass: r.fieldClass }]));
}

/** Standing-answer key for a question: the canonical key when one exists, else the normalized label. */
export function standingKeyFor(label: string): string {
  return canonicalKeys(label)[0] ?? normalizeKey(label);
}

// ── field values ────────────────────────────────────────────────────────────

const clean = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  return v.trim() === '' ? null : v;
};

/** Coerce a raw value onto what the form accepts. null = not acceptable (e.g. a select answer matching no option). */
export function coerceValue(row: Pick<FieldRow, 'type' | 'options'>, raw: string | null): string | null {
  const v = clean(raw);
  if (v === null) return null;
  const options = row.options ?? [];
  if ((row.type === 'select' || row.type === 'radio') && options.length > 0) {
    if (options.some((o) => o.value === v)) return v;
    return mapToOption(v, options)?.value ?? null;
  }
  if (row.type === 'checkbox') return /^(yes|true|checked|1)$/i.test(v.trim()) ? 'true' : 'false';
  return v;
}

/** human_value ?? (needsHuman ? null : proposed_value). Not yet coerced. */
export function rawFinal(row: Pick<FieldRow, 'humanValue' | 'needsHuman' | 'proposedValue'>): string | null {
  return clean(row.humanValue) ?? (row.needsHuman ? null : clean(row.proposedValue));
}

/** application_fields has no reason column: needs-human rows carry it at the end of `citation`. */
export const NEEDS_HUMAN_PREFIX = 'needs-human: ';
export function needsHumanReason(citation: string | null): string | null {
  const i = (citation ?? '').indexOf(NEEDS_HUMAN_PREFIX);
  return i < 0 ? null : citation!.slice(i + NEEDS_HUMAN_PREFIX.length);
}

export function isFileRow(row: Pick<FieldRow, 'type' | 'fieldClass'>): boolean {
  return row.type === 'file' || row.fieldClass === 'FILE_UPLOAD';
}

/** The package W12 must recompute from what it actually re-filled. File fields are covered by `documents`. */
export function buildReviewPackage(input: {
  applicationId: string;
  applyUrl: string;
  fields: Array<Pick<FieldRow, 'atsFieldId' | 'type' | 'fieldClass' | 'finalValue'>>;
  resumeSha: string | null;
  coverLetterSha: string | null;
}): { pkg: ReviewPackage; hash: string } {
  const fields: Record<string, string> = {};
  for (const f of input.fields) {
    if (isFileRow(f)) continue;
    const v = clean(f.finalValue);
    if (v !== null) fields[f.atsFieldId] = v;
  }
  const docs: Record<string, string> = {};
  if (input.resumeSha) docs.resume = input.resumeSha;
  if (input.coverLetterSha) docs.cover_letter = input.coverLetterSha;
  const pkg: ReviewPackage = { applicationId: input.applicationId, applyUrl: input.applyUrl, fields, documents: docs };
  return { pkg, hash: packageHash(pkg) };
}

export const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Does the value read back from the DOM equal the value we meant to fill? */
export function readBackMatches(field: Pick<FieldRow, 'atsFieldId' | 'type' | 'options'>, final: string, readBack: string | null): boolean {
  if (readBack === null) return false;
  if (field.type === 'file') return norm(readBack) === norm(basename(final));
  if (field.type === 'select' || field.type === 'radio') {
    const label = (field.options ?? []).find((o) => o.value === final)?.label;
    return norm(readBack) === norm(final) || (label !== undefined && norm(readBack) === norm(label));
  }
  if (/(^|_)location$/i.test(field.atsFieldId)) {
    // Location comboboxes canonicalise ("Toronto" -> "Toronto, Ontario, Canada"; "ON" -> "Ontario").
    return sameLocation(readBack, final) || norm(readBack).includes(norm(final)) || norm(final).includes(norm(readBack));
  }
  // Phone and number inputs format what was typed ("4165550100" -> "416-555-0100", "150000" -> "150,000").
  if (field.type === 'tel' || field.type === 'number') {
    const digits = (s: string) => s.replace(/\D/g, '');
    const a = digits(readBack);
    const b = digits(final);
    if (a !== '' && (a === b || (field.type === 'tel' && b.length > a.length && b.endsWith(a) && a.length >= 7))) return true;
  }
  return norm(readBack) === norm(final);
}

// ── artifacts ───────────────────────────────────────────────────────────────

/** Content-addressed file under data/artifacts/<sha>.<ext> + an artifacts row. Returns the sha. */
export async function storeArtifact(db: Db, rootDir: string, kind: 'screenshot' | 'trace', data: Buffer, ext: string): Promise<string> {
  const sha = createHash('sha256').update(data).digest('hex');
  const rel = join('data', 'artifacts', `${sha}.${ext}`).replace(/\\/g, '/');
  const file = join(rootDir, rel);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  await db.insert(artifacts).values({ sha256: sha, kind, path: rel, bytes: data.length }).onConflictDoNothing();
  return sha;
}

export function artifactHref(sha: string, ext: string): string {
  return `/artifacts/${sha}.${ext}`;
}
