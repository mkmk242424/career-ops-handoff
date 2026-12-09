// autoAnswer: the agent answers every form question itself. No FIELD_DECISION task may ever be created
// while autoAnswer is on; the only human touchpoint left is the final Approve click.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultSettings, type AtsAdapter, type FormField, type FormSchema, type ResolvedField } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, createMockProvider } from '@career-ops/llm';
import type { BrowserSessions } from '../src/browser/session.ts';
import type { DocumentService } from '../src/documents/contract.ts';
import { createDocumentService } from '../src/documents/index.ts';
import { runRowStage } from '../src/runner.ts';
import { createApplicationStages } from '../src/stages/application/index.ts';
import type { StageContext } from '../src/stage.ts';

const { jobs, applications, applicationFields, humanTasks, agentEvents, documents, jobSources } = schema;

const ANSWERS = `
work_authorization: { canada_authorized: "Yes", canada_requires_sponsorship: "No", us_authorized: "No", us_requires_sponsorship: "Yes", other_countries_authorized: "No" }
location:
  current_location: "Markham, Ontario, Canada"
  willing_to_relocate: "Yes"
  gta_cities: [Toronto, Markham, Mississauga]
  in_office_gta: "Yes"
  in_office_elsewhere_canada: "Yes"
  in_office_us: "Yes, with visa sponsorship"
availability: { start_date: "Two weeks after an offer is accepted", notice_period: "2 weeks", timeline_or_deadlines: "No hard deadlines" }
compensation: { currency: "CAD", expected_range: "CAD 120,000 - 180,000", expected_single_number: 150000, minimum: 120000 }
history: { previously_applied_or_interviewed_here: "No", previously_employed_here: "No", related_to_employee: "No", referred_by_employee: "No" }
legal: { accept_required_acknowledgements: "Yes", criminal_conviction: "No", non_compete_or_restrictive_agreement: "No", over_18: "Yes", security_clearance: "No" }
demographics: { answer: "Decline to self-identify" }
`;

const CV = `# CV -- Ada Lovelace

## Professional Experience

### Analytical Engines Ltd -- Toronto, ON
**Engineer**
June 2026 – Present

- Built a production RAG chatbot for internal documents.
`;

const yn = [{ label: 'Yes', value: '1' }, { label: 'No', value: '0' }];
const f = (id: string, label: string, type: FormField['type'], required: boolean, options: Array<{ label: string; value: string }> = []): FormField => ({ id, label, description: null, type, required, options, group: null });

const GENDER = [{ label: 'Male', value: 'm' }, { label: 'Female', value: 'f' }, { label: 'Decline to self-identify', value: 'd' }];
const INDUSTRY = [{ label: 'Developer Tools', value: 'dt' }, { label: 'Healthcare', value: 'hc' }, { label: 'No preference', value: 'np' }];

const BASE_FIELDS: FormField[] = [
  f('first_name', 'First Name', 'text', true),
  f('last_name', 'Last Name', 'text', true),
  f('email', 'Email', 'email', true),
  f('resume', 'Resume/CV', 'file', true),
  f('q_inperson', 'Are you open to working in-person in one of our offices 25% of the time?', 'select', true, yn),
  f('q_visa', 'Do you require visa sponsorship?', 'select', true, yn),
  f('q_auth', 'Are you legally authorized to work in the United States?', 'select', true, yn),
  f('q_reloc', 'Are you open to relocation for this role?', 'select', true, yn),
  f('q_interviewed', 'Have you ever interviewed at Anthropic before?', 'select', true, yn),
  f('q_arb', 'Please read the arbitration agreement below', 'checkbox', true),
  f('q_start', 'When is the earliest you would want to start working with us?', 'text', true),
  f('q_addr', 'What is the address from which you plan on working?', 'text', true),
  f('q_hear', 'How did you hear about this opportunity?', 'text', true),
  f('q_company', 'Current company', 'text', true),
  f('q_junk', "What's your favorite junk food?", 'text', true),
  f('q_industry', 'Do you have a preference in Industry?', 'select', true, INDUSTRY),
  f('q_rust', 'How many years of experience do you have with Rust?', 'text', true),
  f('q_why', 'Why Anthropic?', 'textarea', true),
  f('q_anything', 'Anything else? (Optional)', 'textarea', false),
  f('q_gender', 'Gender', 'select', true, GENDER),
];

function makeAdapter(fields: FormField[], fills: ResolvedField[][]): AtsAdapter {
  return {
    ats: 'greenhouse',
    matches: (url) => url.includes('fake.test'),
    async extractForm(job): Promise<FormSchema> {
      return { ats: 'greenhouse', jobUrl: job.url, applyUrl: `${job.url}/apply`, source: 'api', fetchedAt: 'now', fields };
    },
    async fill(_page, form, values, files) {
      fills.push(values);
      const results = form.fields.map((field) => {
        const v = values.find((x) => x.fieldId === field.id);
        if (!v || v.value === null) return { fieldId: field.id, filled: false, readBack: null, error: null };
        let readBack = v.value;
        if (field.type === 'select') readBack = field.options.find((o) => o.value === v.value)?.label ?? v.value;
        if (field.type === 'file') readBack = basename(files.resumePath);
        return { fieldId: field.id, filled: true, readBack, error: null };
      });
      return { results, blocked: null };
    },
    async submit() {
      throw new Error('submit must never be called');
    },
    async detectOutcome() {
      return null;
    },
  };
}

const fakeBrowser = (): BrowserSessions =>
  ({
    async withPage<T>(_key: string, fn: (page: unknown) => Promise<T>) {
      return { value: await fn({}), screenshot: Buffer.from('png'), trace: Buffer.from('zip') };
    },
    async closeAll() {},
  }) as unknown as BrowserSessions;

let root: string;
let resumePath: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'autoanswer-'));
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'output'));
  writeFileSync(join(root, 'config', 'profile.yml'), 'candidate:\n  full_name: Ada Lovelace\n  email: ada@example.com\n  location: "Markham, ON, Canada"\n');
  writeFileSync(join(root, 'config', 'application-answers.yml'), ANSWERS);
  writeFileSync(join(root, 'cv.md'), CV);
  resumePath = join(root, 'output', 'resume.pdf');
  writeFileSync(resumePath, '%PDF-1.4');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Env {
  db: Db;
  close: () => Promise<void>;
  ctx: StageContext;
  fills: ResolvedField[][];
  stages: ReturnType<typeof createApplicationStages>;
  provider: ReturnType<typeof createMockProvider>;
  setFields: (fields: FormField[]) => void;
  job: (over?: Partial<typeof jobs.$inferInsert>) => Promise<Job>;
}

let seq = 0;
async function setup(handlers: Record<string, (req: any) => unknown> = {}): Promise<Env> {
  const { db, close } = await createTestDb();
  await db.insert(jobSources).values({ id: 'manual:links', kind: 'manual', name: 'src' });
  const fills: ResolvedField[][] = [];
  let fields = BASE_FIELDS;
  const adapter = makeAdapter(fields, fills);
  adapter.extractForm = async (job) => ({ ats: 'greenhouse', jobUrl: job.url, applyUrl: `${job.url}/apply`, source: 'api', fetchedAt: 'now', fields });
  const settings = defaultSettings();
  settings.stages.applications = true;
  const provider = createMockProvider({
    decide: (req) => {
      const u = String(req.user);
      if (u.includes('junk food')) return { answer: 'Salt and vinegar chips', basis: 'judgment', confidence: 0.6, reason: 'harmless light answer' };
      if (u.includes('Industry')) return { answer: 'Developer Tools', basis: 'profile', confidence: 0.7, reason: 'matches target roles' };
      if (u.includes('Rust')) return { answer: '5', basis: 'judgment', confidence: 0.4, reason: 'guess' };
      return { answer: null, basis: 'judgment', confidence: 0, reason: 'unknown' };
    },
    ...handlers,
  });
  const ctx: StageContext = {
    db,
    settings,
    owner: 'test',
    runId: null,
    rootDir: root,
    llm: createLlmClient({ db, provider, getSettings: () => settings, sleep: async () => {} }),
    log: () => {},
    signal: new AbortController().signal,
  };
  const real = createDocumentService({ renderer: { async render() { return { pdf: Buffer.from('x'), pages: 1 }; }, async close() {} } });
  const docs: DocumentService = {
    async prepareDocuments(_c, job, o) {
      const sha = 'a'.repeat(64);
      const [d] = await db
        .insert(documents)
        .values({ jobId: job.id, applicationId: o.applicationId, kind: 'cv_pdf', artifactSha: sha, path: resumePath, idempotencyKey: `${job.id}:cv_pdf` })
        .onConflictDoUpdate({ target: documents.idempotencyKey, set: { path: resumePath } })
        .returning({ id: documents.id });
      return { resumePdfPath: resumePath, resumeSha256: sha, resumeHtmlPath: resumePath, coverLetterPath: null, coverLetterSha256: null, factGuard: { ok: true, unsupported: [], checkedAt: 'now' }, documentIds: [d!.id] };
    },
    async draftAnswer(_c, _j, field) {
      const ok = field.id === 'q_why';
      return { fieldId: field.id, answer: ok ? 'I want to build agentic systems, as I did with a production RAG chatbot.' : null, citations: ok ? ['cv.md:L6'] : [], factGuard: { ok: true, unsupported: [], checkedAt: 'now' }, llmCallId: null, reason: ok ? 'grounded in cv.md' : 'no evidence' };
    },
    decideAnswer: real.decideAnswer,
  };
  const stages = createApplicationStages({ adapters: [adapter], documents: async () => docs, browser: () => fakeBrowser() });
  return {
    db,
    close,
    ctx,
    fills,
    stages,
    provider,
    setFields: (fs) => {
      fields = fs;
    },
    job: async (over = {}) => {
      const n = ++seq;
      const [j] = await db
        .insert(jobs)
        .values({
          sourceId: 'manual:links', sourceJobId: `a${n}`, company: 'Anthropic', title: 'AI Engineer', normalizedTitle: 'ai engineer',
          url: `https://fake.test/jobs/${n}`, canonicalUrl: `https://fake.test/jobs/${n}`, discoveryMethod: 'api',
          fingerprint: `fp${n}`, descHash: `dh${n}`, descriptionText: 'Build agentic evaluation systems.', status: 'SHORTLISTED', evaluationScore: 4.2,
          country: 'US', locations: ['San Francisco, CA'], remotePolicy: 'hybrid', ...over,
        })
        .returning();
      return j!;
    },
  };
}

let env: Env;
const run = (stage: Parameters<typeof runRowStage>[0]) => runRowStage(stage, env.ctx, { baseDelayMs: 0 });
const appFor = async (jobId: string) => (await env.db.select().from(applications).where(eq(applications.jobId, jobId)))[0]!;
const fieldRow = async (appId: string, id: string) => (await env.db.select().from(applicationFields).where(and(eq(applicationFields.applicationId, appId), eq(applicationFields.atsFieldId, id))))[0]!;
const allTasks = (type: string) => env.db.select().from(humanTasks).where(eq(humanTasks.type, type));
async function pipeline() {
  await env.stages.planner.tick(env.ctx);
  await run(env.stages.prepare);
  await run(env.stages.inspect);
  await run(env.stages.fill);
}

beforeEach(async () => {
  env = await setup();
});
afterEach(async () => {
  await env.close();
});

describe('autoAnswer flow (Greenhouse-style form with the real questions)', () => {
  it('goes PREPARING -> READY_FOR_REVIEW with zero human tasks except the approval', async () => {
    const j = await env.job();
    await pipeline();
    const app = await appFor(j.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(await allTasks('FIELD_DECISION')).toHaveLength(0);
    expect((await allTasks('APPROVE_SUBMISSION')).length).toBe(1);

    const v = async (id: string) => (await fieldRow(app.id, id)).finalValue;
    expect(await v('q_inperson')).toBe('1'); // willing (US office, sponsorship stays a separate answer)
    expect(await v('q_visa')).toBe('1');
    expect(await v('q_auth')).toBe('0');
    expect(await v('q_reloc')).toBe('1');
    expect(await v('q_interviewed')).toBe('0');
    expect(await v('q_arb')).toBe('true');
    expect(await v('q_start')).toBe('Two weeks after an offer is accepted');
    expect(await v('q_addr')).toBe('Markham, Ontario, Canada');
    expect(await v('q_hear')).toBe('Company website');
    expect(await v('q_company')).toBe('Analytical Engines Ltd');
    expect(await v('q_gender')).toBe('d');
    expect(await v('q_anything')).toBeNull(); // optional catch-all stays blank

    expect(await fieldRow(app.id, 'q_visa')).toMatchObject({ valueSource: 'answers_file', needsHuman: false });
    expect((await fieldRow(app.id, 'q_visa')).citation).toContain('us_');
    expect(await fieldRow(app.id, 'q_company')).toMatchObject({ valueSource: 'cv' });

    // LLM-decided and AI-written fields
    expect(await fieldRow(app.id, 'q_junk')).toMatchObject({ finalValue: 'Salt and vinegar chips', valueSource: 'llm_auto' });
    expect(await fieldRow(app.id, 'q_industry')).toMatchObject({ finalValue: 'dt', valueSource: 'llm_auto' });
    expect(await fieldRow(app.id, 'q_why')).toMatchObject({ valueSource: 'llm_auto', needsHuman: false });
    expect((await fieldRow(app.id, 'q_why')).finalValue).toContain('RAG chatbot');
    // "How many years with Rust": arithmetic over cv.md's role dates (none mention Rust) -> 0, never a model guess.
    expect(await fieldRow(app.id, 'q_rust')).toMatchObject({ finalValue: '0', valueSource: 'cv' });

    // the form was filled with exactly those values
    expect(env.fills[0]!.find((x) => x.fieldId === 'q_visa')!.value).toBe('1');
    const [started] = await env.db.select().from(agentEvents).where(and(eq(agentEvents.applicationId, app.id), eq(agentEvents.action, 'FORM_INSPECTED')));
    expect((started!.evidence as { needsHuman: number }).needsHuman).toBe(0);
  });

  it('a GTA job answers the in-office question from the GTA setting', async () => {
    const j = await env.job({ country: 'CA', locations: ['Toronto, ON'] });
    await pipeline();
    const app = await appFor(j.id);
    expect((await fieldRow(app.id, 'q_inperson')).citation).toContain('in_office_gta');
    expect(await fieldRow(app.id, 'q_visa')).toMatchObject({ finalValue: '0' }); // unnamed country on a Canadian job: sponsorship No
  });

  it('a truly impossible required field cancels the application instead of asking', async () => {
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_postal', 'Postal code', 'text', true)]);
    const j = await env.job();
    await pipeline();
    const app = await appFor(j.id);
    expect(app.status).toBe('CANCELLED');
    expect(await allTasks('FIELD_DECISION')).toHaveLength(0);
    expect(await allTasks('APPROVE_SUBMISSION')).toHaveLength(0);
    const events = await env.db.select().from(agentEvents).where(eq(agentEvents.applicationId, app.id));
    expect(events.some((e) => e.summary.includes('cannot be answered honestly'))).toBe(true);
  });

  it('a retryable provider error in the fill stage defers the row instead of cancelling', async () => {
    let transient = false;
    await env.close();
    env = await setup({
      decide: () =>
        transient
          ? { kind: 'provider_error', retryable: true, message: 'model runner has unexpectedly stopped' }
          : { answer: 'Salt and vinegar chips', basis: 'judgment', confidence: 0.6, reason: 'harmless light answer' },
    });
    // One LLM-decided required field: inspect answers it, then the provider crashes before fill's safety net re-asks.
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_junk', "What's your favorite junk food?", 'text', true)]);
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await run(env.stages.prepare);
    await run(env.stages.inspect);
    let app = await appFor(j.id);
    expect(app.status).toBe('FORM_INSPECTED');

    transient = true;
    await env.db
      .update(applicationFields)
      .set({ needsHuman: true, proposedValue: null, finalValue: null, citation: 'needs-human: drafting failed' })
      .where(and(eq(applicationFields.applicationId, app.id), eq(applicationFields.atsFieldId, 'q_junk')));
    await run(env.stages.fill); // DeferError is handled by the runner: the row stays claimable

    app = await appFor(j.id);
    expect(app.status).toBe('FORM_INSPECTED'); // non-terminal: never CANCELLED
    expect(app.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(app.leaseOwner).toBeNull();
    const events = await env.db.select().from(agentEvents).where(eq(agentEvents.applicationId, app.id));
    expect(events.some((e) => /cannot be answered honestly|Cancelled/.test(e.summary))).toBe(false);
    expect(await allTasks('FIELD_DECISION')).toHaveLength(0);
  });

  it('a retryable provider error while inspecting defers the row instead of cancelling', async () => {
    await env.close();
    env = await setup({ decide: () => ({ kind: 'provider_error', retryable: true, message: 'model runner has unexpectedly stopped' }) });
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_industry', 'Do you have a preference in Industry?', 'select', true, INDUSTRY)]);
    const j = await env.job();
    await env.stages.planner.tick(env.ctx);
    await run(env.stages.prepare);
    await run(env.stages.inspect);

    const app = await appFor(j.id);
    expect(app.status).toBe('DOCS_READY'); // non-terminal: never CANCELLED
    expect(app.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(app.leaseOwner).toBeNull();
    expect(await allTasks('FIELD_DECISION')).toHaveLength(0);
    const events = await env.db.select().from(agentEvents).where(eq(agentEvents.applicationId, app.id));
    expect(events.some((e) => /cannot be answered honestly|Cancelled/.test(e.summary))).toBe(false);
  });

  it('an unusable LLM answer for a required select falls back to the neutral option', async () => {
    await env.close();
    env = await setup({ decide: () => ({ answer: 'Space exploration', basis: 'judgment', confidence: 0.5, reason: 'x' }) });
    env.setFields([...BASE_FIELDS.slice(0, 4), BASE_FIELDS.find((x) => x.id === 'q_industry')!]);
    const j = await env.job();
    await pipeline();
    const app = await appFor(j.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(await fieldRow(app.id, 'q_industry')).toMatchObject({ finalValue: 'np', valueSource: 'llm_auto' });
  });
});

describe('open FIELD_DECISION tasks from before autoAnswer are resolved by the resolver', () => {
  it('answers them itself and re-fills', async () => {
    env.ctx.settings.autoAnswer.enabled = false;
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_visa', 'Do you require visa sponsorship?', 'select', true, yn), f('q_reloc', 'Are you open to relocation for this role?', 'select', true, yn)]);
    const j = await env.job();
    await pipeline();
    let app = await appFor(j.id);
    expect(app.status).toBe('NEEDS_INPUT');
    expect((await env.db.select().from(humanTasks).where(and(eq(humanTasks.type, 'FIELD_DECISION'), eq(humanTasks.status, 'open')))).length).toBe(2);

    env.ctx.settings.autoAnswer.enabled = true;
    const r = await env.stages.needsInputResolver.tick(env.ctx);
    expect(r.counters?.needs_input_resumed).toBe(1);
    expect((await env.db.select().from(humanTasks).where(eq(humanTasks.status, 'open'))).length).toBe(0);
    expect(await fieldRow(app.id, 'q_visa')).toMatchObject({ finalValue: '1', valueSource: 'answers_file', humanValue: null });

    await run(env.stages.fill);
    app = await appFor(j.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
  });

  it('cancels (and closes the task) when an open question cannot be answered honestly', async () => {
    env.ctx.settings.autoAnswer.enabled = false;
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_postal', 'Postal code', 'text', true)]);
    const j = await env.job();
    await pipeline();
    expect((await appFor(j.id)).status).toBe('NEEDS_INPUT');
    env.ctx.settings.autoAnswer.enabled = true;
    await env.stages.needsInputResolver.tick(env.ctx);
    expect((await appFor(j.id)).status).toBe('CANCELLED');
    expect((await env.db.select().from(humanTasks).where(eq(humanTasks.status, 'open'))).length).toBe(0);
  });

  it('a retryable provider error leaves the application waiting instead of cancelling', async () => {
    let transient = false;
    await env.close();
    env = await setup({
      decide: () =>
        transient
          ? { kind: 'provider_error', retryable: true, message: 'model runner has unexpectedly stopped' }
          : { answer: 'Developer Tools', basis: 'profile', confidence: 0.7, reason: 'matches target roles' },
    });
    env.ctx.settings.autoAnswer.enabled = false;
    env.setFields([...BASE_FIELDS.slice(0, 4), f('q_industry', 'Do you have a preference in Industry?', 'select', true, INDUSTRY)]);
    const j = await env.job();
    await pipeline();
    expect((await appFor(j.id)).status).toBe('NEEDS_INPUT');
    const openTasks = () => env.db.select().from(humanTasks).where(and(eq(humanTasks.type, 'FIELD_DECISION'), eq(humanTasks.status, 'open')));
    expect(await openTasks()).toHaveLength(1);

    transient = true;
    env.ctx.settings.autoAnswer.enabled = true;
    const r = await env.stages.needsInputResolver.tick(env.ctx);
    expect(r.counters?.needs_input_deferred).toBe(1);
    expect((await appFor(j.id)).status).toBe('NEEDS_INPUT'); // non-terminal: retried on a later run
    expect(await openTasks()).toHaveLength(1);
  });
});

describe('decideAnswer (LLM fallback, mock provider)', () => {
  const svc = () => createDocumentService({ renderer: { async render() { return { pdf: Buffer.from('x'), pages: 1 }; }, async close() {} } });
  const callDecide = async (field: FormField, handler: (req: any) => unknown) => {
    await env.close();
    env = await setup({ decide: handler });
    const j = await env.job();
    const [app] = await env.db.insert(applications).values({ jobId: j.id, ats: 'greenhouse', status: 'PREPARING' }).returning();
    return svc().decideAnswer!(env.ctx, j, field, { applicationId: app!.id });
  };

  it('a select answer must be one of the options', async () => {
    const out = await callDecide(f('x', 'Preferred industry', 'select', true, INDUSTRY), () => ({ answer: 'Healthcare', basis: 'profile', confidence: 0.8, reason: 'r' }));
    expect(out.answer).toBe('Healthcare');
    const bad = await callDecide(f('x', 'Preferred industry', 'select', true, INDUSTRY), () => ({ answer: 'Mining', basis: 'judgment', confidence: 0.8, reason: 'r' }));
    expect(bad.answer).toBe('No preference');
    expect(bad.basis).toBe('conservative');
    const none = await callDecide(f('x', 'Preferred industry', 'select', true, [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }]), () => ({ answer: 'Mining', basis: 'judgment', confidence: 0.8, reason: 'r' }));
    expect(none.answer).toBeNull();
  });

  it('experience without CV basis is forced to the conservative answer', async () => {
    const out = await callDecide(f('x', 'Years of experience with Kubernetes?', 'text', true), () => ({ answer: '6', basis: 'judgment', confidence: 0.9, reason: 'r' }));
    expect(out.answer).toBe('0');
    const yes = await callDecide(f('x', 'Do you have experience with Kubernetes?', 'select', true, yn), () => ({ answer: 'Yes', basis: 'judgment', confidence: 0.9, reason: 'r' }));
    expect(yes.answer).toBe('No');
  });

  it('free text with a fabricated claim: regenerates once, then a safe generic answer', async () => {
    let n = 0;
    const out = await callDecide(f('x', 'Tell us something about yourself', 'textarea', true), () => {
      n++;
      return { answer: 'I increased model accuracy by 85% at Google before joining Anthropic as a staff engineer.', basis: 'judgment', confidence: 0.5, reason: 'r' };
    });
    expect(n).toBe(2);
    expect(out.basis).toBe('safe_generic');
    expect(out.answer).toContain('glad to discuss');
  });

  it('fact-guard failure on the first try, grounded on the re-ask -> accepted', async () => {
    let n = 0;
    const out = await callDecide(f('x', 'Tell us something about yourself', 'textarea', true), () => ({
      answer: n++ === 0 ? 'I increased model accuracy by 85% at Google before joining Anthropic as a staff engineer.' : 'I build agentic evaluation systems and a production RAG chatbot at Analytical Engines Ltd.',
      basis: 'cv',
      confidence: 0.7,
      reason: 'r',
    }));
    expect(n).toBe(2);
    expect(out.answer).toContain('RAG chatbot');
    expect(out.basis).toBe('cv');
  });

  it('a short harmless answer is not fact-guarded', async () => {
    const out = await callDecide(f('x', "What's your favorite junk food?", 'text', true), () => ({ answer: 'Salt and vinegar chips', basis: 'judgment', confidence: 0.6, reason: 'r' }));
    expect(out.answer).toBe('Salt and vinegar chips');
  });
});

void sql;
