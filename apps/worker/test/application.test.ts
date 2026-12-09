import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BoardExternalApplyError, BoardValidationError, greenhouseAdapter, mapGreenhouseJob, type GhJob } from '@career-ops/apply';
import { defaultSettings, packageHash, type AgentSettings, type AtsAdapter, type FormSchema, type ResolvedField } from '@career-ops/core';
import { resolveHumanTask, schema, type Application, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createBrowserSessions, type BrowserSessions } from '../src/browser/session.ts';
import type { DocumentService } from '../src/documents/contract.ts';
import { runRowStage } from '../src/runner.ts';
import { createApplicationStages } from '../src/stages/application/index.ts';
import type { StageContext } from '../src/stage.ts';
import { adapterFor, resolveDeps } from '../src/stages/application/shared.ts';
import { makeCtx } from './helpers.ts';

const { jobs, applications, applicationFields, humanTasks, agentEvents, standingAnswers, documents, artifacts, jobSources } = schema;

const FX = fileURLToPath(new URL('../../../packages/apply/test/fixtures/', import.meta.url));

// ── fakes ───────────────────────────────────────────────────────────────────

type FillMode = 'ok' | 'captcha' | 'mismatch' | 'validation';

function fakeForm(job: { url: string }): FormSchema {
  const f = (id: string, label: string, type: FormSchema['fields'][number]['type'], required: boolean, options: Array<{ label: string; value: string }> = []) => ({
    id, label, description: null, type, required, options, group: null,
  });
  return {
    ats: 'greenhouse',
    jobUrl: job.url,
    applyUrl: `${job.url}/apply`,
    source: 'api',
    fetchedAt: 'now',
    fields: [
      f('first_name', 'First Name', 'text', true),
      f('last_name', 'Last Name', 'text', true),
      f('email', 'Email', 'email', true),
      f('resume', 'Resume/CV', 'file', true),
      f('question_sal', 'What are your salary expectations for this role?', 'text', true),
      f('question_auth', 'Are you legally authorized to work in the United States?', 'select', true, [
        { label: 'Yes', value: '1' },
        { label: 'No', value: '0' },
      ]),
      f('question_why', 'Why do you want to work here?', 'textarea', false),
    ],
  };
}

function fakeAdapter(state: { mode: FillMode; fills: ResolvedField[][]; extracts: number }): AtsAdapter {
  return {
    ats: 'greenhouse',
    matches: (url) => url.includes('fake.test'),
    async extractForm(job) {
      state.extracts++;
      return fakeForm({ url: job.url });
    },
    async fill(_page, form, values, files) {
      state.fills.push(values);
      if (state.mode === 'captcha') return { results: [], blocked: { kind: 'captcha', detail: 'visible CAPTCHA iframe' } };
      // The site rejected a value we filled: retryable, never "apply yourself" (BoardValidationError extends BoardWizardError).
      if (state.mode === 'validation') throw new BoardValidationError('step 1 rejected the filled answers: Invalid input');
      const results = form.fields.map((field) => {
        const v = values.find((x) => x.fieldId === field.id);
        if (!v || v.value === null) return { fieldId: field.id, filled: false, readBack: null, error: null };
        let readBack = v.value;
        if (field.type === 'select') readBack = field.options.find((o) => o.value === v.value)?.label ?? v.value;
        if (field.type === 'file') readBack = basename(files.resumePath);
        if (state.mode === 'mismatch' && field.id === 'email') readBack = 'WRONG@example.com';
        return { fieldId: field.id, filled: true, readBack, error: null };
      });
      return { results, blocked: null };
    },
    async submit() {
      throw new Error('submit must never be called by the application stages');
    },
    async detectOutcome() {
      return null;
    },
  };
}

const fakeBrowser = (): BrowserSessions & { pages: number } => {
  const b = {
    pages: 0,
    async withPage<T>(_key: string, fn: (page: unknown) => Promise<T>) {
      b.pages++;
      return { value: await fn({}), screenshot: Buffer.from('fake-png'), trace: Buffer.from('fake-trace') };
    },
    async closeAll() {},
  };
  return b;
};

// ── environment ─────────────────────────────────────────────────────────────

let root: string;
let resumePath: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'application-'));
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'output'));
  writeFileSync(
    join(root, 'config', 'profile.yml'),
    'candidate:\n  full_name: Ada Lovelace\n  email: ada@example.com\n  phone: "+1 647 555 0100"\n  location: "Markham, ON, Canada"\n  linkedin: "https://linkedin.com/in/ada"\n',
  );
  writeFileSync(join(root, 'cv.md'), '# Ada Lovelace\nEngineer.\n');
  resumePath = join(root, 'output', 'resume.pdf');
  writeFileSync(resumePath, '%PDF-1.4 fixture resume');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Env {
  db: Db;
  close: () => Promise<void>;
  ctx: StageContext;
  state: { mode: FillMode; fills: ResolvedField[][]; extracts: number };
  stages: ReturnType<typeof createApplicationStages>;
  docCalls: { prepare: number; draft: number };
  browser: ReturnType<typeof fakeBrowser>;
  /** make a SHORTLISTED job */
  job: (over?: Partial<typeof jobs.$inferInsert>) => Promise<Job>;
  setSettings: (s: Partial<AgentSettings['submissions']>) => void;
}

let seq = 0;
/** Source id for a job the search found (env.job() defaults to a pasted link). */
const FOUND = 'greenhouse:found';

async function setup(opts: { factGuardOk?: boolean; adapters?: AtsAdapter[] } = {}): Promise<Env> {
  const { db, close } = await createTestDb();
  await db.insert(jobSources).values({ id: 'manual:links', kind: 'manual', name: 'src' });
  await db.insert(jobSources).values({ id: FOUND, kind: 'greenhouse', name: 'found' });
  const state = { mode: 'ok' as FillMode, fills: [] as ResolvedField[][], extracts: 0 };
  const docCalls = { prepare: 0, draft: 0 };
  const docs: DocumentService = {
    async prepareDocuments(_ctx, job, o) {
      docCalls.prepare++;
      const sha = 'a'.repeat(64);
      const [d] = await db
        .insert(documents)
        .values({ jobId: job.id, applicationId: o.applicationId, kind: 'cv_pdf', artifactSha: sha, path: resumePath, idempotencyKey: `${job.id}:cv_pdf` })
        .onConflictDoUpdate({ target: documents.idempotencyKey, set: { path: resumePath } })
        .returning({ id: documents.id });
      return {
        resumePdfPath: resumePath,
        resumeSha256: sha,
        resumeHtmlPath: resumePath.replace('.pdf', '.html'),
        coverLetterPath: null,
        coverLetterSha256: null,
        factGuard:
          opts.factGuardOk === false
            ? { ok: false, unsupported: [{ token: '40%', kind: 'number', context: 'grew revenue 40%' }], checkedAt: 'now' }
            : { ok: true, unsupported: [], checkedAt: 'now' },
        documentIds: [d!.id],
      };
    },
    async draftAnswer(_ctx, _job, field) {
      docCalls.draft++;
      return {
        fieldId: field.id,
        answer: 'I like building agentic systems.',
        citations: ['cv.md:L2'],
        factGuard: { ok: true, unsupported: [], checkedAt: 'now' },
        llmCallId: null,
        reason: 'grounded in cv.md',
      };
    },
  };
  const browser = fakeBrowser();
  const stages = createApplicationStages({ adapters: opts.adapters ?? [fakeAdapter(state)], documents: async () => docs, browser: () => browser });
  const settings = defaultSettings();
  settings.stages.applications = true;
  settings.autoAnswer.enabled = false; // legacy human-in-the-loop path; autoAnswer has its own tests (auto-answer.test.ts)
  const ctx = makeCtx(db, { rootDir: root, settings });
  return {
    db,
    close,
    ctx,
    state,
    stages,
    docCalls,
    browser,
    setSettings: (s) => Object.assign(settings.submissions, s),
    job: async (over = {}) => {
      const n = ++seq;
      const [j] = await db
        .insert(jobs)
        .values({
          sourceId: 'manual:links',
          sourceJobId: `a${n}`,
          company: `Acme ${n}`,
          title: 'AI Engineer',
          normalizedTitle: 'ai engineer',
          url: `https://fake.test/jobs/${n}`,
          canonicalUrl: `https://fake.test/jobs/${n}`,
          discoveryMethod: 'api',
          fingerprint: `afp${n}`,
          descHash: `adh${n}`,
          descriptionText: 'x',
          status: 'SHORTLISTED',
          evaluationScore: 4.2,
          ...over,
        })
        .returning();
      return j!;
    },
  };
}

const run = (env: Env, stage: Parameters<typeof runRowStage>[0]) => runRowStage(stage, env.ctx, { baseDelayMs: 0 });
const statusOf = async (env: Env, id: string) => (await env.db.select().from(applications).where(eq(applications.id, id)))[0]!;
const appFor = async (env: Env, jobId: string) => (await env.db.select().from(applications).where(eq(applications.jobId, jobId)))[0]!;
const tasks = (env: Env, type: string, status = 'open') =>
  env.db.select().from(humanTasks).where(and(eq(humanTasks.type, type), eq(humanTasks.status, status)));
const field = async (env: Env, appId: string, atsFieldId: string) =>
  (await env.db.select().from(applicationFields).where(and(eq(applicationFields.applicationId, appId), eq(applicationFields.atsFieldId, atsFieldId))))[0]!;

/** planner -> prepare -> inspect -> fill */
async function pipeline(env: Env) {
  await env.stages.planner.tick(env.ctx);
  await run(env, env.stages.prepare);
  await run(env, env.stages.inspect);
  await run(env, env.stages.fill);
}

async function backToFormInspected(env: Env, appId: string) {
  await env.db.update(applications).set({ status: 'FORM_INSPECTED', leaseOwner: null, leaseUntil: null, attempts: 0, nextAttemptAt: sql`now()` }).where(eq(applications.id, appId));
}

let env: Env;
beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.close();
});

// ── planner ─────────────────────────────────────────────────────────────────

describe('application planner', () => {
  it('creates a PREPARING application (+ APPLICATION_STARTED) for a supported SHORTLISTED job, once', async () => {
    const j = await env.job();
    await env.job({ status: 'EVALUATED' });
    const r1 = await env.stages.planner.tick(env.ctx);
    const r2 = await env.stages.planner.tick(env.ctx);
    expect(r1.counters?.app_created).toBe(1);
    expect(r2.counters?.app_created).toBe(0);
    const app = await appFor(env, j.id);
    expect(app).toMatchObject({ status: 'PREPARING', ats: 'greenhouse' });
    const ev = await env.db.select().from(agentEvents).where(eq(agentEvents.action, 'APPLICATION_STARTED'));
    expect(ev).toHaveLength(1);
  });

  it('respects maxPerCompanyPer30Days (CANCELLED does not count)', async () => {
    env.setSettings({ maxPerCompanyPer30Days: 2 });
    const a = await env.job({ company: 'Globex', evaluationScore: 4.1 });
    const b = await env.job({ company: 'Globex', evaluationScore: 4.9 });
    const c = await env.job({ company: 'globex', evaluationScore: 4.5 });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 2, app_capped: 1 });
    // links are applied to in the order they were pasted: the first two take the slots
    expect((await appFor(env, a.id)).status).toBe('PREPARING');
    expect((await appFor(env, b.id)).status).toBe('PREPARING');
    expect(await env.db.select().from(applications).where(eq(applications.jobId, c.id))).toHaveLength(0);

    await env.db.update(applications).set({ status: 'CANCELLED' }).where(eq(applications.jobId, b.id));
    const r2 = await env.stages.planner.tick(env.ctx);
    expect(r2.counters?.app_created).toBe(1);
    expect((await appFor(env, c.id)).status).toBe('PREPARING');
  });

  it('opens one APPLY_MANUALLY task for an unsupported ATS (and no application)', async () => {
    const j = await env.job({ url: 'https://jobs.unknown-ats.example/1', canonicalUrl: 'https://jobs.unknown-ats.example/1' });
    await env.stages.planner.tick(env.ctx);
    await env.stages.planner.tick(env.ctx);
    const t = await tasks(env, 'APPLY_MANUALLY');
    expect(t).toHaveLength(1);
    expect(t[0]!.jobId).toBe(j.id);
    expect(t[0]!.links.map((l) => l.href)).toContain(j.url);
    expect(await env.db.select().from(applications)).toHaveLength(0);
  });

  it('a career site that fronts Greenhouse (stripe.com) is rerouted: application on Greenhouse, manual task closed', async () => {
    const stripe = 'https://stripe.com/careers/listing/ai-engineer/8144196?gh_src=73vnei';
    const j = await env.job({ company: 'Stripe', url: 'https://www.linkedin.com/jobs/view/4476916718/', canonicalUrl: 'https://www.linkedin.com/jobs/view/4476916718/', applicationUrl: stripe });
    // an older run had already opened the manual task
    await env.db.insert(schema.humanTasks).values({ type: 'APPLY_MANUALLY', title: 'Stripe: apply manually', jobId: j.id, dedupeKey: `apply_manually:${j.id}` });
    const { createApplicationPlannerStage } = await import('../src/stages/application/prepare.ts');
    await createApplicationPlannerStage({ adapters: [greenhouseAdapter] }).tick(env.ctx);
    expect(await appFor(env, j.id)).toMatchObject({ status: 'PREPARING', ats: 'greenhouse' });
    const [row] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, j.id));
    expect(row!.applicationUrl).toBe('https://job-boards.greenhouse.io/stripe/jobs/8144196');
    expect((row!.provenance as Record<string, { value?: { resolvedFrom?: string } }>).ats?.value?.resolvedFrom).toBe(stripe);
    expect(await tasks(env, 'APPLY_MANUALLY')).toHaveLength(0);
  });

  it('found jobs: the best evaluations take the per-company slots', async () => {
    env.setSettings({ maxPerCompanyPer30Days: 2 });
    const a = await env.job({ sourceId: FOUND, company: 'Globex', evaluationScore: 4.1 });
    const b = await env.job({ sourceId: FOUND, company: 'Globex', evaluationScore: 4.9 });
    const c = await env.job({ sourceId: FOUND, company: 'globex', evaluationScore: 4.5 });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 2, app_capped: 1 });
    expect((await appFor(env, b.id)).status).toBe('PREPARING');
    expect((await appFor(env, c.id)).status).toBe('PREPARING');
    expect(await env.db.select().from(applications).where(eq(applications.jobId, a.id))).toHaveLength(0);
  });

  it('a pasted link goes before a better-scored found job', async () => {
    env.setSettings({ maxPerCompanyPer30Days: 1 });
    const found = await env.job({ sourceId: FOUND, company: 'Initech', title: 'ML Engineer', evaluationScore: 5 });
    const pasted = await env.job({ company: 'Initech', title: 'Data Engineer', evaluationScore: null });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 1, app_capped: 1 });
    expect((await appFor(env, pasted.id)).status).toBe('PREPARING');
    expect(await env.db.select().from(applications).where(eq(applications.jobId, found.id))).toHaveLength(0);
  });

  it('a found Easy Apply job goes before a better-scored external one', async () => {
    env.setSettings({ maxPerCompanyPer30Days: 1 });
    const external = await env.job({ sourceId: FOUND, company: 'Umbrella', title: 'ML Engineer', evaluationScore: 4.9 });
    const easy = await env.job({
      sourceId: FOUND,
      company: 'Umbrella',
      title: 'AI Engineer',
      evaluationScore: 3.6,
      provenance: { applyType: { source: 'linkedin:main', method: 'derived', at: 'now', value: { applyType: 'board_easy_apply' } } } as never,
    });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 1, app_capped: 1 });
    expect((await appFor(env, easy.id)).status).toBe('PREPARING');
    expect(await env.db.select().from(applications).where(eq(applications.jobId, external.id))).toHaveLength(0);
  });

  it('a found job older than maxJobAgeDays is not planned; a pasted link of the same age is', async () => {
    env.ctx.settings.maxJobAgeDays = 14;
    const old = new Date(Date.now() - 20 * 86_400_000);
    const found = await env.job({ sourceId: FOUND, postedAt: old });
    const pasted = await env.job({ postedAt: old });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters?.app_created).toBe(1);
    expect((await appFor(env, pasted.id)).status).toBe('PREPARING');
    expect(await env.db.select().from(applications).where(eq(applications.jobId, found.id))).toHaveLength(0);
  });

  it('a fallback-market (US) job waits while a Canadian job or application is waiting, then goes ahead', async () => {
    env.ctx.settings.markets.fallbackCountries = ['US'];
    const us = await env.job({ sourceId: FOUND, country: 'US', evaluationScore: 4.9 });
    const ca = await env.job({ sourceId: FOUND, country: 'CA', evaluationScore: 3.8 });
    const r1 = await env.stages.planner.tick(env.ctx);
    expect(r1.counters).toMatchObject({ app_created: 1, app_fallback_waiting: 1 });
    expect((await appFor(env, ca.id)).status).toBe('PREPARING');
    // the Canadian application is still in progress: the US job keeps waiting
    const r2 = await env.stages.planner.tick(env.ctx);
    expect(r2.counters).toMatchObject({ app_created: 0, app_fallback_waiting: 1 });
    // nothing Canadian left in progress: now the US job is applied to
    await env.db.update(applications).set({ status: 'SUBMITTED' }).where(eq(applications.jobId, ca.id));
    const r3 = await env.stages.planner.tick(env.ctx);
    expect(r3.counters?.app_created).toBe(1);
    expect((await appFor(env, us.id)).status).toBe('PREPARING');
  });

  it('a pasted US link is never held back as a last-resort market', async () => {
    env.ctx.settings.markets.fallbackCountries = ['US'];
    const us = await env.job({ country: 'US' });
    await env.job({ sourceId: FOUND, country: 'CA' });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 2, app_fallback_waiting: 0 });
    expect((await appFor(env, us.id)).status).toBe('PREPARING');
  });

  it('the same posting pasted and found gets one application; the other copy is archived', async () => {
    const pasted = await env.job({ company: 'Hooli, Inc.', title: 'Senior AI Engineer' });
    await env.stages.planner.tick(env.ctx);
    const found = await env.job({ sourceId: FOUND, company: 'Hooli Inc', title: 'senior ai engineer ' });
    const other = await env.job({ sourceId: FOUND, company: 'Hooli Inc', title: 'Data Engineer' });
    const r = await env.stages.planner.tick(env.ctx);
    expect(r.counters).toMatchObject({ app_created: 1, app_same_posting: 1 });
    expect((await appFor(env, pasted.id)).status).toBe('PREPARING');
    expect((await appFor(env, other.id)).status).toBe('PREPARING');
    const [row] = await env.db.select().from(schema.jobs).where(eq(schema.jobs.id, found.id));
    expect(row!.status).toBe('ARCHIVED');
  });
});

// ── prepare ─────────────────────────────────────────────────────────────────

describe('prepare', () => {
  it('PREPARING -> DOCS_READY with document evidence', async () => {
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await run(env, env.stages.prepare);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('DOCS_READY');
    expect(app.leaseOwner).toBeNull();
    const [ev] = await env.db.select().from(agentEvents).where(and(eq(agentEvents.applicationId, app.id), eq(agentEvents.action, 'DOCUMENT_CREATED')));
    expect(ev!.evidence).toMatchObject({ resumeSha256: 'a'.repeat(64), factGuardOk: true, needCoverLetter: false });
  });

  it('records a fact-guard failure but still continues', async () => {
    await env.close();
    env = await setup({ factGuardOk: false });
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await run(env, env.stages.prepare);
    expect((await appFor(env, j.id)).status).toBe('DOCS_READY');
    const ev = await env.db.select().from(agentEvents).where(eq(agentEvents.action, 'FACT_GUARD_FAILED'));
    expect(ev).toHaveLength(1);
  });

  it('crash-resume: an expired lease is reclaimed', async () => {
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await env.db
      .update(applications)
      .set({ leaseOwner: 'dead-worker', leaseUntil: sql`now() - interval '1 minute'`, attempts: 1 })
      .where(eq(applications.jobId, j.id));
    await run(env, env.stages.prepare);
    expect((await appFor(env, j.id)).status).toBe('DOCS_READY');
  });

  /** A board adapter whose job page has no in-platform form: it sends applicants to `external`. */
  const boardWithoutForm = (external: string | null): AtsAdapter => ({
    ats: 'linkedin',
    matches: (url) => url.includes('linkedin.com/jobs'),
    async extractForm() {
      throw new BoardExternalApplyError(
        external ? `LinkedIn sends this application to ${new URL(external).host} (no Easy Apply form)` : 'no Easy Apply button on the job page',
        external,
      );
    },
    async fill() {
      throw new Error('the prepare stage never fills');
    },
    async submit() {
      throw new Error('the prepare stage never submits');
    },
    async detectOutcome() {
      return null;
    },
  });

  const greenhouseForm: AtsAdapter = {
    ats: 'greenhouse',
    matches: (url) => url.includes('job-boards.greenhouse.io'),
    async extractForm(job) {
      return fakeForm({ url: job.url });
    },
    async fill() {
      throw new Error('the prepare stage never fills');
    },
    async submit() {
      throw new Error('the prepare stage never submits');
    },
    async detectOutcome() {
      return null;
    },
  };

  it('a board job with no in-board form reroutes to the employer ATS', async () => {
    const boardUrl = 'https://www.linkedin.com/jobs/view/4487460444/';
    const external = 'https://job-boards.greenhouse.io/acme/jobs/123456';
    await env.close();
    env = await setup({ adapters: [boardWithoutForm(external), greenhouseForm] });
    const j = await env.job({ url: boardUrl, canonicalUrl: boardUrl, applicationUrl: boardUrl });

    await env.stages.planner.tick(env.ctx);
    expect((await appFor(env, j.id)).ats).toBe('linkedin');

    await run(env, env.stages.prepare);
    const app = await appFor(env, j.id);
    expect(app).toMatchObject({ status: 'DOCS_READY', ats: 'greenhouse' });
    const [row] = await env.db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(row!.applicationUrl).toBe(external);
    expect((row!.provenance as Record<string, { value?: { resolvedFrom?: string } }>).ats?.value?.resolvedFrom).toBe(external);
    expect(await tasks(env, 'APPLY_MANUALLY')).toHaveLength(0);
  });

  it('no in-board form and no supported ATS parks as APPLY_MANUALLY once (no retry loop)', async () => {
    const boardUrl = 'https://www.linkedin.com/jobs/view/4487409646/';
    const external = 'https://careers.unknown.example/apply/42';
    await env.close();
    env = await setup({ adapters: [boardWithoutForm(external)] });
    const j = await env.job({ url: boardUrl, canonicalUrl: boardUrl, applicationUrl: boardUrl });

    await env.stages.planner.tick(env.ctx);
    await run(env, env.stages.prepare);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('UNSUPPORTED_FORM');
    const t = await tasks(env, 'APPLY_MANUALLY');
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ jobId: j.id, applicationId: app.id });
    expect(t[0]!.links.map((l) => l.href)).toEqual(expect.arrayContaining([j.url, external]));

    // Terminal: the runner claims nothing, and a second prepare pass does not open a second task.
    expect(await run(env, env.stages.prepare)).toBe(0);
    expect(await tasks(env, 'APPLY_MANUALLY')).toHaveLength(1);
  });
});

// ── inspect ─────────────────────────────────────────────────────────────────

describe('inspect', () => {
  it('stores one row per field; drafts and decisions need a human', async () => {
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await run(env, env.stages.prepare);
    await run(env, env.stages.inspect);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('FORM_INSPECTED');
    const rows = await env.db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
    expect(rows.map((r) => r.atsFieldId).sort()).toEqual(['email', 'first_name', 'last_name', 'question_auth', 'question_sal', 'question_why', 'resume']);

    expect(await field(env, app.id, 'email')).toMatchObject({ proposedValue: 'ada@example.com', needsHuman: false, valueSource: 'profile', fieldClass: 'SAFE_AUTOFILL' });
    expect(await field(env, app.id, 'resume')).toMatchObject({ proposedValue: resumePath, valueSource: 'document' });
    expect(await field(env, app.id, 'question_sal')).toMatchObject({ needsHuman: true, fieldClass: 'USER_DECISION', humanValue: null });
    const why = await field(env, app.id, 'question_why');
    expect(why).toMatchObject({ fieldClass: 'OPEN_QUESTION', needsHuman: true, valueSource: 'llm_draft', proposedValue: 'I like building agentic systems.' });
    expect(why.citation).toContain('cv.md:L2');
    expect(env.docCalls.draft).toBe(1);

    const [ev] = await env.db.select().from(agentEvents).where(and(eq(agentEvents.applicationId, app.id), eq(agentEvents.action, 'FORM_INSPECTED')));
    expect(ev!.evidence).toMatchObject({ fields: 7, drafts: 1 });
  });
});

// ── fill / needs input / review ─────────────────────────────────────────────

describe('fill', () => {
  it('missing required answers -> NEEDS_INPUT with one task per field (deduped on re-run)', async () => {
    const j = await env.job();
    await pipeline(env);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('NEEDS_INPUT');
    expect(env.state.fills).toHaveLength(0); // never opened a browser
    const open = await tasks(env, 'FIELD_DECISION');
    expect(open.map((t) => t.dedupeKey).sort()).toEqual([`field:${app.id}:question_auth`, `field:${app.id}:question_sal`]);
    const sal = open.find((t) => t.dedupeKey!.endsWith('question_sal'))!;
    expect(sal.title).toBe(`${j.company} — What are your salary expectations for this role?`);
    expect(sal.reason).toContain('USER_DECISION');
    expect(sal.fieldId).toBe((await field(env, app.id, 'question_sal')).id);
    expect(sal.links.map((l) => l.href)).toEqual(expect.arrayContaining([j.url, `/applications/${app.id}`]));

    await backToFormInspected(env, app.id);
    await run(env, env.stages.fill);
    expect((await statusOf(env, app.id)).status).toBe('NEEDS_INPUT');
    expect(await tasks(env, 'FIELD_DECISION')).toHaveLength(2);
  });

  it('resolving the tasks resumes the application; READY_FOR_REVIEW has a stable, value-sensitive package hash', async () => {
    const j = await env.job();
    await pipeline(env);
    const app = await appFor(env, j.id);

    // A resolver tick with open tasks does nothing.
    expect((await env.stages.needsInputResolver.tick(env.ctx)).counters?.needs_input_resumed).toBe(0);
    expect((await statusOf(env, app.id)).status).toBe('NEEDS_INPUT');

    for (const t of await tasks(env, 'FIELD_DECISION')) {
      const isSal = t.dedupeKey!.endsWith('question_sal');
      await resolveHumanTask(env.db, t.id, { resolution: isSal ? { answer: '150000 CAD', saveAsStanding: true } : { answer: 'Yes' }, by: 'human:test', status: 'done' });
    }
    const r = await env.stages.needsInputResolver.tick(env.ctx);
    expect(r.counters).toMatchObject({ needs_input_resumed: 1, standing_answers_saved: 1 });
    expect((await statusOf(env, app.id)).status).toBe('FORM_INSPECTED');
    expect(await field(env, app.id, 'question_sal')).toMatchObject({ humanValue: '150000 CAD', finalValue: '150000 CAD', valueSource: 'human' });
    const [sa] = await env.db.select().from(standingAnswers);
    expect(sa).toMatchObject({ key: 'salary_expectation', answer: '150000 CAD', fieldClass: 'USER_DECISION' });

    await run(env, env.stages.fill);
    const ready = await statusOf(env, app.id);
    expect(ready.status).toBe('READY_FOR_REVIEW');
    expect(ready.reviewPackageHash).toBe(packageHash(ready.reviewPackage as never));
    expect(ready.reviewPackage).toEqual({
      applicationId: app.id,
      applyUrl: `${j.url}/apply`,
      fields: { first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com', question_sal: '150000 CAD', question_auth: '1' },
      documents: { resume: 'a'.repeat(64) },
    });
    // what the browser was asked to fill: select value + file path, drafts NOT used, submit never reached
    const filled = env.state.fills[0]!;
    expect(filled.find((v) => v.fieldId === 'question_why')!.value).toBeNull();
    expect(filled.find((v) => v.fieldId === 'resume')!.value).toBe(resumePath);
    const rows = await env.db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
    expect(rows.filter((r) => r.finalValue !== null).every((r) => r.filled && r.verified)).toBe(true);

    // evidence artifacts + approval task (never approved by the stage)
    const arts = await env.db.select().from(artifacts);
    expect(arts.map((a) => a.kind).sort()).toEqual(['screenshot', 'trace']);
    for (const a of arts) expect(existsSync(join(root, a.path))).toBe(true);
    const approve = await tasks(env, 'APPROVE_SUBMISSION');
    expect(approve).toHaveLength(1);
    expect(approve[0]!.dedupeKey).toBe(`approve:${app.id}`);
    expect(approve[0]!.links.map((l) => l.href)).toEqual(expect.arrayContaining([`/applications/${app.id}`, j.url]));
    expect(approve[0]!.links.some((l) => l.href.endsWith('.png'))).toBe(true);
    expect(await env.db.select().from(schema.approvals)).toHaveLength(0);

    // re-fill: identical hash, still one approval task
    const hash = ready.reviewPackageHash;
    await backToFormInspected(env, app.id);
    await run(env, env.stages.fill);
    const again = await statusOf(env, app.id);
    expect(again.status).toBe('READY_FOR_REVIEW');
    expect(again.reviewPackageHash).toBe(hash);
    expect(await tasks(env, 'APPROVE_SUBMISSION')).toHaveLength(1);

    // changing any value changes the hash
    await env.db.update(applicationFields).set({ humanValue: '160000 CAD' }).where(and(eq(applicationFields.applicationId, app.id), eq(applicationFields.atsFieldId, 'question_sal')));
    await backToFormInspected(env, app.id);
    await run(env, env.stages.fill);
    const changed = await statusOf(env, app.id);
    expect(changed.status).toBe('READY_FOR_REVIEW');
    expect(changed.reviewPackageHash).not.toBe(hash);
    expect((changed.reviewPackage as { fields: Record<string, string> }).fields.question_sal).toBe('160000 CAD');
  });

  it('a standing answer from a previous application satisfies the next one (no tasks, straight to review)', async () => {
    await env.db.insert(standingAnswers).values([
      { key: 'salary_expectation', question: 'salary', answer: '150000 CAD', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
      { key: 'work_authorization_us', question: 'auth', answer: 'No', fieldClass: 'LEGAL', createdBy: 'human:test' },
    ]);
    const j = await env.job();
    await pipeline(env);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect((app.reviewPackage as { fields: Record<string, string> }).fields.question_auth).toBe('0');
    expect(await tasks(env, 'FIELD_DECISION')).toHaveLength(0);
  });

  it('captcha -> BLOCKED_CAPTCHA + CAPTCHA task (no bypass, no submit)', async () => {
    await env.db.insert(standingAnswers).values([
      { key: 'salary_expectation', question: 'salary', answer: '1', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
      { key: 'work_authorization_us', question: 'auth', answer: 'Yes', fieldClass: 'LEGAL', createdBy: 'human:test' },
    ]);
    env.state.mode = 'captcha';
    const j = await env.job();
    await pipeline(env);
    const app = await appFor(env, j.id);
    expect(app.status).toBe('BLOCKED_CAPTCHA');
    const t = await tasks(env, 'CAPTCHA');
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ applicationId: app.id, reason: 'visible CAPTCHA iframe' });
    expect(t[0]!.links.map((l) => l.href)).toContain(`/applications/${app.id}`);
  });

  it('read-back mismatch -> retried once, then FAILED with a failure task', async () => {
    await env.db.insert(standingAnswers).values([
      { key: 'salary_expectation', question: 'salary', answer: '1', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
      { key: 'work_authorization_us', question: 'auth', answer: 'Yes', fieldClass: 'LEGAL', createdBy: 'human:test' },
    ]);
    env.state.mode = 'mismatch';
    const j = await env.job();
    await pipeline(env); // attempt 1
    let app = await appFor(env, j.id);
    expect(app.status).toBe('FORM_INSPECTED');
    expect(app.attempts).toBe(1);
    expect(app.lastError).toContain('read-back mismatch');
    expect((await field(env, app.id, 'email')).verified).toBe(false);

    await run(env, env.stages.fill); // attempt 2 -> gives up
    app = await appFor(env, j.id);
    expect(app.status).toBe('FAILED');
    const t = await tasks(env, 'FAILURE');
    expect(t).toHaveLength(1);
    expect(t[0]!.reason).toContain('email');
    expect(await tasks(env, 'APPROVE_SUBMISSION')).toHaveLength(0);
  });

  it('a site validation error on our own answer -> retried once, then FAILED with that reason (never UNSUPPORTED_FORM)', async () => {
    await env.db.insert(standingAnswers).values([
      { key: 'salary_expectation', question: 'salary', answer: '1', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
      { key: 'work_authorization_us', question: 'auth', answer: 'Yes', fieldClass: 'LEGAL', createdBy: 'human:test' },
    ]);
    env.state.mode = 'validation';
    const j = await env.job();
    await pipeline(env); // attempt 1
    let app = await appFor(env, j.id);
    expect(app.status).toBe('FORM_INSPECTED'); // retryable, not parked as an unsupported form
    expect(app.attempts).toBe(1);
    expect(app.lastError).toContain('Invalid input');

    await run(env, env.stages.fill); // attempt 2 -> gives up
    app = await appFor(env, j.id);
    expect(app.status).toBe('FAILED');
    expect(app.reasonDetail).toContain('Invalid input');
    expect(await tasks(env, 'FAILURE')).toHaveLength(1);
    expect(await tasks(env, 'APPLY_MANUALLY')).toHaveLength(0);
  });

  it('a human answer that matches no select option is asked again (and the bad answer is cleared)', async () => {
    const j = await env.job();
    await pipeline(env);
    const app = await appFor(env, j.id);
    for (const t of await tasks(env, 'FIELD_DECISION')) {
      await resolveHumanTask(env.db, t.id, { resolution: { answer: t.dedupeKey!.endsWith('question_sal') ? '1' : 'Maybe' }, by: 'human:test', status: 'done' });
    }
    await env.stages.needsInputResolver.tick(env.ctx);
    await run(env, env.stages.fill);
    expect((await statusOf(env, app.id)).status).toBe('NEEDS_INPUT');
    const open = await tasks(env, 'FIELD_DECISION');
    expect(open.map((t) => t.dedupeKey)).toEqual([`field:${app.id}:question_auth`]);
    expect(open[0]!.reason).toContain('matches none of the options');
    expect((await field(env, app.id, 'question_auth')).humanValue).toBeNull();
  });
});

// ── real Greenhouse adapter + real Chromium on the local fixture ────────────

describe('greenhouse fixture end-to-end rehearsal (real browser, file://)', () => {
  it('fills the hosted-form fixture, reads every value back, stores evidence, never submits', async () => {
    const url = pathToFileURL(join(FX, 'greenhouse-form.html')).href;
    const gh = JSON.parse(readFileSync(join(FX, 'greenhouse-form-api.json'), 'utf-8')) as GhJob;
    const probe = { submitted: undefined as unknown, urlAfter: '', submitCalls: 0 };
    const adapter: AtsAdapter = {
      ...greenhouseAdapter,
      matches: (u) => u.startsWith('file:'),
      extractForm: async () => mapGreenhouseJob(gh, url, url),
      async fill(page, form, values, files) {
        const r = await greenhouseAdapter.fill(page, form, values, files);
        const p = page as { url(): string; evaluate<T>(fn: () => T): Promise<T> };
        probe.urlAfter = p.url();
        probe.submitted = await p.evaluate(() => (globalThis as unknown as { __submitted?: unknown }).__submitted);
        return r;
      },
      async submit() {
        probe.submitCalls++;
      },
    };
    const { db, close } = await createTestDb();
    try {
      await db.insert(jobSources).values({ id: 'manual:links', kind: 'manual', name: 'src' });
      await db.insert(standingAnswers).values([
        { key: 'salary_expectation', question: 'salary', answer: '150000 CAD', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
        { key: 'work_authorization_us', question: 'auth', answer: 'Yes', fieldClass: 'LEGAL', createdBy: 'human:test' },
        { key: 'open_to_relocation', question: 'reloc', answer: 'No', fieldClass: 'USER_DECISION', createdBy: 'human:test' },
        { key: 'demographic_policy', question: 'demo', answer: 'decline', fieldClass: 'DEMOGRAPHIC', createdBy: 'human:test' },
      ]);
      const [job] = await db
        .insert(jobs)
        .values({
          sourceId: 'manual:links', sourceJobId: 'fx', company: 'Fixture Co', title: 'Fixture Engineer', normalizedTitle: 'fixture engineer',
          url, canonicalUrl: url, discoveryMethod: 'api', fingerprint: 'fx', descHash: 'fx', descriptionText: 'x', status: 'SHORTLISTED',
        })
        .returning();
      const sha = 'b'.repeat(64);
      const [app] = await db.insert(applications).values({ jobId: job!.id, ats: 'greenhouse', status: 'DOCS_READY' }).returning();
      await db.insert(documents).values({ jobId: job!.id, applicationId: app!.id, kind: 'cv_pdf', artifactSha: sha, path: resumePath, idempotencyKey: 'fx:cv_pdf' });

      const sessions = createBrowserSessions({ rootDir: root });
      const docsNever: DocumentService = {
        prepareDocuments: async () => { throw new Error('documents already exist'); },
        draftAnswer: async () => { throw new Error('no open questions in this fixture'); },
      };
      const stages = createApplicationStages({ adapters: [adapter], documents: async () => docsNever, browser: () => sessions });
      const settings = defaultSettings();
      settings.stages.applications = true;
      const ctx = makeCtx(db, { rootDir: root, settings });

      await runRowStage(stages.inspect, ctx, { baseDelayMs: 0 });
      expect((await db.select().from(applications).where(eq(applications.id, app!.id)))[0]!.status).toBe('FORM_INSPECTED');
      await runRowStage(stages.fill, ctx, { baseDelayMs: 0 });

      const done = (await db.select().from(applications).where(eq(applications.id, app!.id)))[0] as Application;
      expect(done.lastError).toBeNull();
      expect(done.status).toBe('READY_FOR_REVIEW');
      const pkg = done.reviewPackage as { fields: Record<string, string>; documents: Record<string, string> };
      expect(pkg.fields).toMatchObject({
        first_name: 'Ada', last_name: 'Lovelace', email: expect.any(String), question_2: '150000 CAD', question_3: expect.any(String), question_4: '2',
      });
      expect(pkg.documents).toEqual({ resume: sha });
      const rows = await db.select().from(applicationFields).where(eq(applicationFields.applicationId, app!.id));
      const withValue = rows.filter((r) => r.finalValue !== null);
      expect(withValue.length).toBeGreaterThanOrEqual(8);
      expect(withValue.every((r) => r.filled && r.verified)).toBe(true);
      // evidence stored, page closed, nothing submitted
      const arts = await db.select().from(artifacts);
      expect(arts.map((a) => a.kind).sort()).toEqual(['screenshot', 'trace']);
      for (const a of arts) expect(existsSync(join(root, a.path))).toBe(true);
      expect(probe.submitCalls).toBe(0);
      expect(probe.submitted).toBeUndefined();
      expect(probe.urlAfter).toBe(url);
      expect(existsSync(join(root, 'data', 'browser-profile', 'greenhouse'))).toBe(true);
      expect(await db.select().from(humanTasks).where(eq(humanTasks.type, 'APPROVE_SUBMISSION'))).toHaveLength(1);
      await sessions.closeAll();
    } finally {
      await close();
    }
  }, 120_000);
});

describe('adapterFor (F2: the adapter must match the URL that will actually be opened)', () => {
  const deps = resolveDeps({ adapters: [greenhouseAdapter] });
  const gh = 'https://job-boards.greenhouse.io/acme/jobs/123';
  it('matches a Greenhouse apply URL', () => {
    expect(adapterFor(deps, { url: 'https://example.com/listing', applicationUrl: gh })).toBe(greenhouseAdapter);
    expect(adapterFor(deps, { url: gh, applicationUrl: null })).toBe(greenhouseAdapter);
  });
  it('a foreign applicationUrl does not select the Greenhouse adapter just because job.url is Greenhouse', () => {
    expect(adapterFor(deps, { url: gh, applicationUrl: 'https://evil.example/apply' })).toBeNull();
  });
});

describe('missingRequiredLinks (no GitHub / portfolio: skip before any document is made)', async () => {
  const { missingRequiredLinks } = await import('../src/stages/application/prepare.ts');
  const field = (label: string, required: boolean) => ({ id: label, label, description: null, type: 'text' as const, required, options: [], group: null });
  const none = { candidate: { github: 'none', portfolio_url: 'none' } };
  it('required GitHub / portfolio with "none" in the profile -> skip', () => {
    expect(missingRequiredLinks([field('Link to your Github profile', true), field('Please share your portfolio', true)], none).map((m) => m.what)).toEqual(['a GitHub profile', 'a portfolio / website']);
  });
  it('optional ones are left blank, not a reason to skip', () => {
    expect(missingRequiredLinks([field('GitHub URL', false), field('Portfolio', false)], none)).toEqual([]);
  });
  it('a real value in the profile -> no skip', () => {
    expect(missingRequiredLinks([field('GitHub URL', true)], { candidate: { github: 'https://github.com/x' } })).toEqual([]);
  });
});
