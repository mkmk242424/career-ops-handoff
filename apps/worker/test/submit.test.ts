import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { chromium, type Browser, type Page } from 'playwright';
import { canTransitionApplication, mintApprovalToken, packageHash, type AtsAdapter } from '@career-ops/core';
import { greenhouseAdapter } from '@career-ops/apply';
import { claimApplications, expireStaleSubmissions, schema, updateSettings, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { DeferError } from '../src/stage.ts';
import { APPROVAL_TTL_MS, createSubmitStage, type SubmitDeps } from '../src/stages/submit.ts';
import { buildReviewPackage } from '../src/stages/application/index.ts';
import { sha256Hex, type OpenPage } from '../src/stages/submit/shared.ts';
import { finishInBrowser } from '../src/stages/submit/finish.ts';
import { isParked, parkedEntry } from '../src/stages/submit/parked.ts';
import { settleUnwatched } from '../src/stages/verification-resume.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

const { applications, applicationFields, approvals, artifacts, documents, humanTasks, submissionAttempts, agentEvents } = schema;
const REPO = join(import.meta.dirname, '..', '..', '..');
const fixture = (name: string) => pathToFileURL(join(REPO, 'packages', 'apply', 'test', 'fixtures', name)).href;
const SECRET = 's'.repeat(40);

let db: Db;
let close: () => Promise<void>;
let browser: Browser;
let root: string;
let seq = 0;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
  browser = await chromium.launch({ headless: true });
  root = mkdtempSync(join(tmpdir(), 'submit-test-'));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.delete(submissionAttempts);
  await updateSettings(db, { submitEnabled: true, submissions: { maxPerDay: 100, maxPerCompanyPer30Days: 100 } }, 'system');
});

// ── harness ──────────────────────────────────────────────────────────────────

function harness() {
  const navs: string[] = [];
  let opens = 0;
  let clicks = 0;
  const pages: Page[] = [];
  const openPage: OpenPage = async () => {
    opens++;
    const context = await browser.newContext();
    const page = await context.newPage();
    pages.push(page);
    page.on('framenavigated', (f) => navs.push(f.url()));
    return {
      page,
      close: () => context.close(),
      startTrace: () => context.tracing.start({ screenshots: true, snapshots: true }),
      stopTrace: (p) => context.tracing.stop({ path: p }),
    };
  };
  const adapter: AtsAdapter = {
    ...greenhouseAdapter,
    submit: async (p) => {
      clicks++;
      return greenhouseAdapter.submit(p);
    },
  };
  const deps = (over: SubmitDeps = {}): SubmitDeps => ({
    openPage,
    adapters: { greenhouse: adapter },
    getSecret: () => SECRET,
    allowedProtocols: ['file:'],
    outcomeTimeoutMs: 1500,
    ...over,
  });
  return {
    openPage,
    adapter,
    deps,
    pages,
    get opens() { return opens; },
    get clicks() { return clicks; },
    /** The fixture page actually navigated away from the form (the browser-level click proof). */
    get formSubmitted() { return navs.some((u) => /submit-(confirmation|blank|captcha-after)\.html/.test(u)); },
  };
}

interface SeedOpts {
  form?: string;
  status?: 'APPROVED' | 'BLOCKED_CAPTCHA' | 'SUBMITTING' | 'AWAITING_VERIFICATION';
  company?: string;
  approve?: boolean;
  approvedAt?: Date;
}

async function seed(o: SeedOpts = {}) {
  seq++;
  const job = await insertJob(db, { company: o.company ?? `Acme${seq}`, url: `https://example.com/jobs/s${seq}` });
  const applyUrl = fixture(o.form ?? 'submit-form.html');
  const resumePath = join(root, `resume-${seq}.pdf`);
  writeFileSync(resumePath, `%PDF-1.4 fixture ${seq}`);
  const resumeSha = sha256Hex(`%PDF-1.4 fixture ${seq}`);
  const [app] = await db.insert(applications).values({ jobId: job.id, ats: 'greenhouse', status: o.status ?? 'APPROVED' }).returning();
  const fields = [
    { id: 'first_name', type: 'text', label: 'First Name', value: 'Ada', cls: 'SAFE_AUTOFILL' },
    { id: 'last_name', type: 'text', label: 'Last Name', value: 'Lovelace', cls: 'SAFE_AUTOFILL' },
    { id: 'email', type: 'email', label: 'Email', value: 'ada@example.com', cls: 'SAFE_AUTOFILL' },
    { id: 'resume', type: 'file', label: 'Resume/CV', value: 'resume', cls: 'FILE_UPLOAD' },
    { id: 'question_1', type: 'text', label: 'LinkedIn Profile', value: 'https://linkedin.com/in/ada', cls: 'SAFE_AUTOFILL' },
  ];
  await db.insert(applicationFields).values(
    fields.map((f) => ({ applicationId: app!.id, atsFieldId: f.id, label: f.label, type: f.type, required: false, fieldClass: f.cls, finalValue: f.value, filled: true, verified: true })),
  );
  await db.insert(documents).values({ jobId: job.id, applicationId: app!.id, kind: 'cv_pdf', artifactSha: resumeSha, path: resumePath, idempotencyKey: `k${seq}-${resumeSha}` });
  const { pkg, hash } = buildReviewPackage({
    applicationId: app!.id,
    applyUrl,
    fields: fields.map((f) => ({ atsFieldId: f.id, type: f.type, fieldClass: f.cls, finalValue: f.value })),
    resumeSha,
    coverLetterSha: null,
  });
  await db.update(applications).set({ reviewPackage: pkg as unknown as Record<string, unknown>, reviewPackageHash: hash }).where(eq(applications.id, app!.id));
  let approvalId: string | null = null;
  if (o.approve !== false) {
    const approvedAt = o.approvedAt ?? new Date();
    const [ap] = await db
      .insert(approvals)
      .values({
        applicationId: app!.id,
        packageHash: hash,
        approver: 'human:dashboard',
        approvedAt,
        tokenHmac: mintApprovalToken(SECRET, { applicationId: app!.id, packageHash: hash, approver: 'human:dashboard', approvedAt: approvedAt.toISOString() }),
      })
      .returning();
    approvalId = ap!.id;
  }
  return { id: app!.id, jobId: job.id, hash, approvalId, company: job.company };
}

const getApp = async (id: string) => (await db.select().from(applications).where(eq(applications.id, id)))[0]!;
const attemptsOf = (id: string) => db.select().from(submissionAttempts).where(eq(submissionAttempts.applicationId, id));
const tasksOf = (id: string) => db.select().from(humanTasks).where(eq(humanTasks.applicationId, id));
const run = async (stage: ReturnType<typeof createSubmitStage>, id: string, owner = 'w1:submit') => stage.process(await getApp(id), makeCtx(db, { owner, rootDir: root }));

// ── refusals: no click, ever ────────────────────────────────────────────────

describe('submit stage: refuses without a valid, content-bound approval', () => {
  it('no approval → READY_FOR_REVIEW, browser never opened', async () => {
    const h = harness();
    const s = await seed({ approve: false });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.opens).toBe(0);
    expect(h.clicks).toBe(0);
    expect(await attemptsOf(s.id)).toHaveLength(0);
    expect((await tasksOf(s.id)).some((t) => t.type === 'APPROVE_SUBMISSION')).toBe(true);
  });

  it('wrong token → refused', async () => {
    const h = harness();
    const s = await seed();
    await db.update(approvals).set({ tokenHmac: 'a'.repeat(64) }).where(eq(approvals.applicationId, s.id));
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.opens + h.clicks).toBe(0);
  });

  it('token minted with another secret → refused', async () => {
    const h = harness();
    const s = await seed();
    await run(createSubmitStage(h.deps({ getSecret: () => 'z'.repeat(40) })), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.clicks).toBe(0);
  });

  it('revoked approval → refused', async () => {
    const h = harness();
    const s = await seed();
    await db.update(approvals).set({ revokedAt: new Date() }).where(eq(approvals.applicationId, s.id));
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.opens + h.clicks).toBe(0);
  });

  it('approval hash differs from the stored review package hash → refused', async () => {
    const h = harness();
    const s = await seed();
    await db.update(applications).set({ reviewPackageHash: 'f'.repeat(64) }).where(eq(applications.id, s.id));
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.clicks).toBe(0);
  });

  it('tampered stored review package → refused', async () => {
    const h = harness();
    const s = await seed();
    const app = await getApp(s.id);
    const pkg = app.reviewPackage as { fields: Record<string, string> };
    await db.update(applications).set({ reviewPackage: { ...pkg, fields: { ...pkg.fields, email: 'evil@example.com' } } }).where(eq(applications.id, s.id));
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.clicks).toBe(0);
  });

  it('field value changed after approval → fill hashes differently → aborted pre-click, no click', async () => {
    const h = harness();
    const s = await seed();
    await db.update(applicationFields).set({ finalValue: 'Grace' }).where(and(eq(applicationFields.applicationId, s.id), eq(applicationFields.atsFieldId, 'first_name')));
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/differs from what was approved/);
    const [att] = await attemptsOf(s.id);
    expect(att!.result).toBe('aborted_pre_click');
    expect(att!.clickedAt).toBeNull();
    expect(h.opens).toBe(1);
    expect(h.clicks).toBe(0);
    expect(h.formSubmitted).toBe(false);
    // the approval is consumed: the same approval cannot be replayed
    const [ap] = await db.select().from(approvals).where(eq(approvals.applicationId, s.id));
    expect(ap!.revokedAt).not.toBeNull();
  });

  it('document replaced after approval → aborted pre-click', async () => {
    const h = harness();
    const s = await seed();
    const [doc] = await db.select().from(documents).where(eq(documents.applicationId, s.id));
    writeFileSync(doc!.path!, 'tampered');
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.clicks).toBe(0);
  });

  it('kill switch off → deferred, row stays APPROVED, one open task, no click', async () => {
    const h = harness();
    const s = await seed();
    await updateSettings(db, { submitEnabled: false }, 'system');
    const stage = createSubmitStage(h.deps());
    await expect(run(stage, s.id)).rejects.toBeInstanceOf(DeferError);
    await expect(run(stage, s.id)).rejects.toBeInstanceOf(DeferError);
    expect((await getApp(s.id)).status).toBe('APPROVED');
    expect(h.opens + h.clicks).toBe(0);
    const open = await db.select().from(humanTasks).where(and(eq(humanTasks.dedupeKey, 'submit-disabled'), eq(humanTasks.status, 'open')));
    expect(open).toHaveLength(1);
    expect(open[0]!.title).toMatch(/switched off/);
  });

  it('kill switch flipped off between fill and click (awaited) → no click', async () => {
    const h = harness();
    const s = await seed();
    const stage = createSubmitStage(h.deps({ hooks: { afterFill: async () => void (await updateSettings(db, { submitEnabled: false }, 'system')) } }));
    await run(stage, s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/switched off/);
    expect(h.clicks).toBe(0);
    expect((await attemptsOf(s.id))[0]!.clickedAt).toBeNull();
  });

  it('daily cap → deferred, no click', async () => {
    const h = harness();
    const other = await seed();
    await db.insert(submissionAttempts).values({ applicationId: other.id, attemptNo: 1, approvalId: other.approvalId!, clickedAt: new Date(), result: 'submitted' });
    await updateSettings(db, { submissions: { maxPerDay: 1 } }, 'system');
    const s = await seed();
    await expect(run(createSubmitStage(h.deps()), s.id)).rejects.toBeInstanceOf(DeferError);
    expect((await getApp(s.id)).status).toBe('APPROVED');
    expect(h.opens + h.clicks).toBe(0);
  });

  it('per-company cap (30d) → READY_FOR_REVIEW with reason', async () => {
    const h = harness();
    const first = await seed({ company: 'CapCo' });
    await db.insert(submissionAttempts).values({ applicationId: first.id, attemptNo: 1, approvalId: first.approvalId!, clickedAt: new Date(), result: 'submitted' });
    await updateSettings(db, { submissions: { maxPerCompanyPer30Days: 1 } }, 'system');
    const s = await seed({ company: 'capco' });
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/per-company cap/);
    expect(h.opens + h.clicks).toBe(0);
  });

  it('missing/short HMAC secret → deferred + SETUP task', async () => {
    const h = harness();
    const s = await seed();
    await expect(run(createSubmitStage(h.deps({ getSecret: () => 'short' })), s.id)).rejects.toBeInstanceOf(DeferError);
    expect((await getApp(s.id)).status).toBe('APPROVED');
    const [t] = await db.select().from(humanTasks).where(eq(humanTasks.dedupeKey, 'submit-secret-missing'));
    expect(t!.type).toBe('SETUP');
    expect(h.opens).toBe(0);
  });

  it('a row that is no longer APPROVED is never touched', async () => {
    const h = harness();
    const s = await seed();
    const stale = await getApp(s.id);
    await db.update(applications).set({ status: 'CANCELLED' }).where(eq(applications.id, s.id));
    await createSubmitStage(h.deps()).process(stale, makeCtx(db, { owner: 'w1:submit', rootDir: root }));
    expect((await getApp(s.id)).status).toBe('CANCELLED');
    expect(h.opens).toBe(0);
  });
});

// ── security review: F2 / F5 / F6 ───────────────────────────────────────────

describe('submit stage: page guards (F2, F5) and approval expiry (F6)', () => {
  it('F6: an approval older than 24h → READY_FOR_REVIEW "approval expired", browser never opened', async () => {
    const h = harness();
    const s = await seed({ approvedAt: new Date(Date.now() - APPROVAL_TTL_MS - 60_000) });
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/approval expired — re-approve/);
    expect(h.opens).toBe(0);
    expect(h.clicks).toBe(0);
  });

  it('F6: a fresh approval still submits', async () => {
    const h = harness();
    const s = await seed({ approvedAt: new Date(Date.now() - 3600_000) });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
  });

  it('F2: page navigates away between fill and arming → guard aborts, no click', async () => {
    const h = harness();
    const s = await seed();
    const stage = createSubmitStage(h.deps({ hooks: { afterFill: async () => void (await h.pages[0]!.goto(fixture('submit-form-noconfirm.html'))) } }));
    await run(stage, s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/navigated between fill and click|expected exactly one application form|unexpected/);
    expect(h.clicks).toBe(0);
    expect(h.formSubmitted).toBe(false);
    expect((await attemptsOf(s.id))[0]!.clickedAt).toBeNull();
  });

  it('F2: page navigates AFTER clicked_at is armed → submit() refuses, clicked_at is un-armed, no click', async () => {
    const h = harness();
    const s = await seed();
    const stage = createSubmitStage(h.deps({ hooks: { afterClickedAt: async () => void (await h.pages[0]!.goto(fixture('submit-form-noconfirm.html'))) } }));
    await run(stage, s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/navigated between fill and click/);
    const [att] = await attemptsOf(s.id);
    expect(att!.result).toBe('aborted_pre_click');
    expect(att!.clickedAt).toBeNull();
    expect(h.formSubmitted).toBe(false);
  });

  it('F2: a newsletter form with its own submit button on the page → only the application form is submitted', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-newsletter.html' });
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('SUBMITTED');
    const [att] = await attemptsOf(s.id);
    expect(String((att!.evidence as Record<string, unknown>).finalUrl)).toMatch(/submit-confirmation\.html/);
    expect(h.clicks).toBe(1);
  });

  it('F2: two submit buttons inside the application form → ambiguous, aborted pre-click', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-two-buttons.html' });
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/exactly one submit button/);
    expect(h.clicks).toBe(0);
    expect(h.formSubmitted).toBe(false);
  });

  it('F5: a control pre-filled by the browser that is not in the approved package → aborted pre-click with the list', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-prefilled.html' });
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect(app.reasonDetail).toMatch(/unexpected pre-filled field.*referral/);
    expect(h.clicks).toBe(0);
    expect(h.formSubmitted).toBe(false);
    expect((await attemptsOf(s.id))[0]!.clickedAt).toBeNull();
  });
});

// ── the real thing, against local fixtures ──────────────────────────────────

describe('submit stage: fixtures', () => {
  it('happy path → SUBMITTED with evidence, artifacts and exactly one attempt row', async () => {
    const h = harness();
    const s = await seed();
    await run(createSubmitStage(h.deps()), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('SUBMITTED');
    expect(app.leaseOwner).toBeNull();
    expect(h.clicks).toBe(1);
    expect(h.formSubmitted).toBe(true);

    const atts = await attemptsOf(s.id);
    expect(atts).toHaveLength(1);
    const a = atts[0]!;
    expect(a.attemptNo).toBe(1);
    expect(a.approvalId).toBe(s.approvalId);
    expect(a.startedAt).toBeInstanceOf(Date);
    expect(a.clickedAt).toBeInstanceOf(Date);
    expect(a.clickedAt!.getTime()).toBeGreaterThanOrEqual(a.startedAt.getTime());
    expect(a.result).toBe('submitted');
    const ev = a.evidence as Record<string, unknown>;
    expect(String(ev.confirmationText)).toMatch(/thank you for applying/i);
    expect(ev.referenceNumber).toBe('SUB-FIXTURE-1234');
    expect(String(ev.finalUrl)).toMatch(/submit-confirmation\.html/);

    const shaOf = (k: string) => ev[k] as string;
    for (const [sha, kind] of [[shaOf('screenshotSha'), 'screenshot'], [shaOf('traceSha'), 'trace']] as const) {
      const [row] = await db.select().from(artifacts).where(eq(artifacts.sha256, sha));
      expect(row!.kind).toBe(kind);
      expect(existsSync(join(root, row!.path))).toBe(true);
    }
    const actions = (await db.select().from(agentEvents).where(eq(agentEvents.applicationId, s.id))).map((e) => e.action);
    for (const want of ['SUBMIT_ATTEMPT_STARTED', 'SUBMIT_CLICKED', 'APPLICATION_SUBMITTED', 'SUBMISSION_CONFIRMED']) expect(actions).toContain(want);

    // idempotent: a second run on the (now SUBMITTED) row does nothing
    await createSubmitStage(h.deps()).process(app, makeCtx(db, { owner: 'w1:submit', rootDir: root }));
    expect(h.clicks).toBe(1);
    expect(await attemptsOf(s.id)).toHaveLength(1);
  });

  it('no confirmation page → SUBMISSION_UNCONFIRMED + task, never retried', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-noconfirm.html' });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
    expect(h.clicks).toBe(1);
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('unconfirmed');
    expect(a!.clickedAt).not.toBeNull();
    const tasks = await tasksOf(s.id);
    expect(tasks.some((t) => t.type === 'SUBMISSION_UNCONFIRMED' && /confirmation/i.test(t.title))).toBe(true);
    expect(tasks[0]!.links.length).toBeGreaterThan(0); // screenshot link
    await run(createSubmitStage(h.deps()), s.id);
    expect(h.clicks).toBe(1);
  });

  it('Ashby: form still on screen with reCAPTCHA and no error after the click → BLOCKED_CAPTCHA (nothing sent), not unconfirmed', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-noconfirm.html' });
    await db.update(applications).set({ ats: 'ashby' }).where(eq(applications.id, s.id));
    // The greenhouse fixture stands in for the form; after the click the page looks like Ashby's silent refusal.
    const ashbyLike: AtsAdapter = {
      ...h.adapter,
      submit: async (p) => {
        await h.adapter.submit(p);
        await (p as Page).evaluate(() => {
          const d = (globalThis as unknown as { document: any }).document;
          const b = d.createElement('button');
          b.className = 'ashby-application-form-submit-button';
          d.body.appendChild(b);
          const f = d.createElement('iframe');
          f.setAttribute('title', 'reCAPTCHA');
          f.style.display = 'none'; // invisible reCAPTCHA: no challenge on screen
          d.body.appendChild(f);
        });
      },
    };
    await run(createSubmitStage(h.deps({ adapters: { ashby: ashbyLike }, codeWaitMs: 300, notify: () => undefined })), s.id);
    expect((await getApp(s.id)).status).toBe('BLOCKED_CAPTCHA');
    expect((await getApp(s.id)).reasonDetail).toMatch(/invisible reCAPTCHA/);
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('blocked');
    expect((await tasksOf(s.id)).some((t) => t.title === 'Finish in browser')).toBe(true);
  });

  it('the site refuses the form ("School is required.") → attempt not_sent, redone from DOCS_READY', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-rejected.html' });
    await run(createSubmitStage(h.deps()), s.id);
    expect(h.clicks).toBe(1);
    expect((await getApp(s.id)).status).toBe('DOCS_READY');
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('not_sent');
    expect((a!.evidence as { formRejected?: string[] }).formRejected).toEqual(['School is required.']);
  });

  it('CAPTCHA appears after the click → BLOCKED_CAPTCHA + "Finish in browser" task', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    await run(createSubmitStage(h.deps({ codeWaitMs: 300, notify: () => undefined })), s.id);
    expect((await getApp(s.id)).status).toBe('BLOCKED_CAPTCHA');
    expect(h.clicks).toBe(1);
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('blocked');
    const t = (await tasksOf(s.id)).find((x) => x.title === 'Finish in browser');
    expect(t!.question).toContain(`npm run apply:finish -- --application ${s.id}`);
  });

  it('"verify you are human" box after the click (visible window) → waits while the candidate ticks it → SUBMITTED', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    const notes: string[] = [];
    let ticked = false;
    const stage = createSubmitStage(
      h.deps({
        codeWaitMs: 20_000,
        notify: (t) => notes.push(t),
        detectBlock: async (page: any) => {
          if (ticked) return null;
          // the candidate completes the check a moment after the alert
          setTimeout(() => { ticked = true; void page.setContent('<h1>Thank you for applying.</h1><p>Your application has been received.</p>'); }, 300);
          return { kind: 'captcha', detail: 'Cloudflare "Verify you are human" checkbox' };
        },
      }),
    );
    await run(stage, s.id);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
    expect(notes.some((n) => /one click needed/.test(n))).toBe(true);
    expect((await tasksOf(s.id)).find((x) => x.type === 'HUMAN_CHECK')?.status).toBe('done');
  });

  const CODE_BLOCK = { kind: 'captcha' as const, detail: 'emailed security code to confirm a human is applying' };
  const codeDeps = (over: SubmitDeps = {}): SubmitDeps => ({
    codeWaitMs: 20_000,
    parkPollMs: 50,
    notify: () => undefined,
    confirmationSince: async () => false,
    codeEmailArrived: async () => null,
    detectBlock: async () => CODE_BLOCK,
    ...over,
  });

  it('emailed security code → parks the filled page and returns at once; the pasted code is entered once, erased, → SUBMITTED', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    let typed = '';
    const notes: string[] = [];
    const stage = createSubmitStage(
      h.deps(
        codeDeps({
          notify: (t) => notes.push(t),
          codeEmailArrived: async () => ({ from: 'Greenhouse <no-reply@greenhouse.io>', subject: 'Security code for your application', date: new Date() }),
          detectBlock: async () => (typed ? null : CODE_BLOCK),
          enterSecurityCode: async (page: any, code: string) => {
            typed = code;
            await page.setContent('<h1>Thank you for applying.</h1><p>Your application has been received.</p>');
            return true;
          },
        }),
      ),
    );
    await run(stage, s.id);
    // the runner is free again: the application waits in the background
    expect((await getApp(s.id)).status).toBe('AWAITING_VERIFICATION');
    expect((await attemptsOf(s.id))[0]!.result).toBe('awaiting_code');
    expect(isParked('greenhouse')).toBe(true);
    const t = (await tasksOf(s.id)).find((x) => x.type === 'SECURITY_CODE' && x.status === 'open');
    expect(t).toBeDefined();
    await db.update(humanTasks).set({ status: 'done', resolution: { code: 'AB12CD34', via: 'dashboard' }, resolvedBy: 'dashboard' }).where(eq(humanTasks.id, t!.id));
    expect(await parkedEntry(s.id)!.done).toBe('SUBMITTED');
    expect(typed).toBe('AB12CD34');
    expect(notes[0]).toMatch(/security code needed/);
    expect(notes.some((n) => /code email just arrived/.test(n))).toBe(true);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
    expect((await attemptsOf(s.id))[0]!.result).toBe('submitted');
    // the code is not kept anywhere
    const [after] = await db.select().from(humanTasks).where(eq(humanTasks.id, t!.id));
    expect(JSON.stringify(after!.resolution)).not.toContain('AB12CD34');
    const evs = await db.select().from(agentEvents).where(eq(agentEvents.applicationId, s.id));
    expect(JSON.stringify(evs)).not.toContain('AB12CD34');
    expect(isParked('greenhouse')).toBe(false);
    expect(h.clicks).toBe(1);
  }, 30_000);

  it('while a Greenhouse page is parked, another ATS still submits and another Greenhouse row is deferred (not stuck)', async () => {
    const h = harness();
    const parkedApp = await seed({ form: 'submit-form-captcha.html' });
    await run(createSubmitStage(h.deps(codeDeps())), parkedApp.id);
    expect((await getApp(parkedApp.id)).status).toBe('AWAITING_VERIFICATION');

    const other = await seed();
    await db.update(applications).set({ ats: 'lever' }).where(eq(applications.id, other.id));
    await run(createSubmitStage(h.deps({ adapters: { greenhouse: h.adapter, lever: h.adapter } })), other.id);
    expect((await getApp(other.id)).status).toBe('SUBMITTED');

    const sameAts = await seed();
    await expect(run(createSubmitStage(h.deps()), sameAts.id)).rejects.toBeInstanceOf(DeferError);
    expect((await getApp(sameAts.id)).status).toBe('APPROVED');

    // the candidate dismisses the code request: verified not sent, ready to send again
    const t = (await tasksOf(parkedApp.id)).find((x) => x.type === 'SECURITY_CODE' && x.status === 'open');
    await db.update(humanTasks).set({ status: 'skipped' }).where(eq(humanTasks.id, t!.id));
    expect(await parkedEntry(parkedApp.id)!.done).toBe('VERIFICATION_EXPIRED');
  }, 30_000);

  it('code never entered in time → VERIFICATION_EXPIRED, attempt not_sent, "Send now" task; nothing re-sent', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    await run(createSubmitStage(h.deps(codeDeps({ codeWaitMs: 400 }))), s.id);
    expect(await parkedEntry(s.id)!.done).toBe('VERIFICATION_EXPIRED');
    expect((await getApp(s.id)).status).toBe('VERIFICATION_EXPIRED');
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('not_sent');
    expect((a!.evidence as Record<string, unknown>).verifiedNotSent).toMatch(/never completed/);
    const tasks = await tasksOf(s.id);
    expect(tasks.find((x) => x.type === 'SEND_NOW')?.status).toBe('open');
    expect(tasks.find((x) => x.type === 'SECURITY_CODE')?.status).toBe('skipped');
    expect(h.clicks).toBe(1);
  }, 30_000);

  it('sending again after a not_sent attempt numbers the new attempt after it (no duplicate attempt number)', async () => {
    const h = harness();
    const s = await seed();
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, result: 'not_sent', clickedAt: new Date(), finishedAt: new Date() });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
    const atts = (await attemptsOf(s.id)).sort((a, b) => a.attemptNo - b.attemptNo);
    expect(atts.map((a) => [a.attemptNo, a.result])).toEqual([[1, 'not_sent'], [2, 'submitted']]);
    expect(h.clicks).toBe(1);
  }, 30_000);

  it('code wait runs out but the employer emailed a confirmation → SUBMITTED', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    await run(createSubmitStage(h.deps(codeDeps({ codeWaitMs: 300, confirmationSince: async () => true }))), s.id);
    expect(await parkedEntry(s.id)!.done).toBe('SUBMITTED');
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
    expect((await attemptsOf(s.id))[0]!.result).toBe('submitted');
  }, 30_000);

  it('the candidate closes the window during the code step → SUBMISSION_UNCONFIRMED (never retried)', async () => {
    const h = harness();
    const s = await seed({ form: 'submit-form-captcha.html' });
    await run(createSubmitStage(h.deps(codeDeps())), s.id);
    const entry = parkedEntry(s.id)!;
    await entry.opened.page.close();
    expect(await entry.done).toBe('SUBMISSION_UNCONFIRMED');
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
  }, 30_000);

  it('no live page (worker restarted): AWAITING_VERIFICATION and old code-page BLOCKED_CAPTCHA rows are settled', async () => {
    const s = await seed({ status: 'AWAITING_VERIFICATION' });
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, clickedAt: new Date(), result: 'awaiting_code' });
    const old = await seed({ status: 'BLOCKED_CAPTCHA' });
    await db.update(applications).set({ reasonDetail: 'captcha after click: emailed security code to confirm a human is applying' }).where(eq(applications.id, old.id));
    await db.insert(submissionAttempts).values({ applicationId: old.id, attemptNo: 1, approvalId: old.approvalId!, clickedAt: new Date(), finishedAt: new Date(), result: 'blocked' });
    const confirmed = await seed({ status: 'AWAITING_VERIFICATION', company: 'Confirmco' });
    await db.insert(submissionAttempts).values({ applicationId: confirmed.id, attemptNo: 1, approvalId: confirmed.approvalId!, clickedAt: new Date(), result: 'awaiting_code' });
    const preClick = await seed({ status: 'BLOCKED_CAPTCHA' }); // a CAPTCHA before any click: not this case
    const r = await settleUnwatched(db, { confirmationSince: async (company) => company === 'Confirmco' });
    expect(r.submitted).toBe(1);
    expect((await getApp(s.id)).status).toBe('VERIFICATION_EXPIRED');
    expect((await getApp(old.id)).status).toBe('VERIFICATION_EXPIRED');
    expect((await attemptsOf(old.id))[0]!.result).toBe('not_sent');
    expect((await tasksOf(old.id)).some((t) => t.type === 'SEND_NOW' && t.status === 'open')).toBe(true);
    expect((await getApp(confirmed.id)).status).toBe('SUBMITTED');
    expect((await getApp(preClick.id)).status).toBe('BLOCKED_CAPTCHA');
  });

  it('state machine: only "Send now" re-sends an expired code; a parked row cannot be failed or cancelled', () => {
    expect(canTransitionApplication('VERIFICATION_EXPIRED', 'DOCS_READY')).toBe(true);
    expect(canTransitionApplication('SUBMISSION_UNCONFIRMED', 'VERIFICATION_EXPIRED')).toBe(false);
    expect(canTransitionApplication('AWAITING_VERIFICATION', 'DOCS_READY')).toBe(false);
    expect(canTransitionApplication('AWAITING_VERIFICATION', 'CANCELLED')).toBe(false);
    expect(canTransitionApplication('AWAITING_VERIFICATION', 'FAILED')).toBe(false);
  });

  it('CAPTCHA before the click (fill blocked) → BLOCKED_CAPTCHA, no click', async () => {
    const h = harness();
    const s = await seed({ form: 'greenhouse-captcha.html' });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('BLOCKED_CAPTCHA');
    expect(h.clicks).toBe(0);
    const [a] = await attemptsOf(s.id);
    expect(a!.result).toBe('blocked');
    expect(a!.clickedAt).toBeNull();
    expect((await tasksOf(s.id)).some((x) => x.title === 'Finish in browser')).toBe(true);
  });

  it('browser cannot be opened → aborted pre-click → READY_FOR_REVIEW', async () => {
    const h = harness();
    const s = await seed();
    await run(createSubmitStage(h.deps({ openPage: async () => { throw new Error('chrome exploded'); } })), s.id);
    const app = await getApp(s.id);
    expect(app.status).toBe('READY_FOR_REVIEW');
    expect((await attemptsOf(s.id))[0]!.result).toBe('aborted_pre_click');
    expect(h.clicks).toBe(0);
  });

  it('crash right after clicked_at is written → SUBMISSION_UNCONFIRMED; a second run never clicks', async () => {
    const h = harness();
    const s = await seed();
    const crashing = createSubmitStage(h.deps({ hooks: { afterClickedAt: () => { throw new Error('simulated crash'); } } }));
    await run(crashing, s.id); // process() itself must not throw
    const app = await getApp(s.id);
    expect(app.status).toBe('SUBMISSION_UNCONFIRMED');
    const [a] = await attemptsOf(s.id);
    expect(a!.clickedAt).not.toBeNull();
    expect(a!.result).toBe('unconfirmed');
    expect((await tasksOf(s.id)).some((t) => t.type === 'SUBMISSION_UNCONFIRMED')).toBe(true);

    const opensBefore = h.opens;
    await run(createSubmitStage(h.deps()), s.id);
    await createSubmitStage(h.deps()).process({ ...app, status: 'APPROVED' }, makeCtx(db, { owner: 'w2:submit', rootDir: root })); // stale in-memory row
    expect(h.clicks).toBe(0);
    expect(h.opens).toBe(opensBefore);
    expect(await attemptsOf(s.id)).toHaveLength(1);
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
  });

  it('a row stuck in SUBMITTING with an expired lease is reaped to UNCONFIRMED and never re-submitted', async () => {
    const h = harness();
    const s = await seed({ status: 'SUBMITTING' });
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, clickedAt: new Date() });
    await db.update(applications).set({ leaseOwner: 'dead-worker:submit', leaseUntil: new Date(Date.now() - 60_000) }).where(eq(applications.id, s.id));

    const claimed = await claimApplications(db, { status: 'APPROVED', owner: 'w1:submit', limit: 100, leaseMs: 1000 });
    expect(claimed.map((c) => c.id)).not.toContain(s.id);
    expect(await expireStaleSubmissions(db)).toBeGreaterThanOrEqual(1);
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
    expect((await tasksOf(s.id)).some((t) => t.type === 'SUBMISSION_UNCONFIRMED')).toBe(true);

    await run(createSubmitStage(h.deps()), s.id);
    expect(h.opens + h.clicks).toBe(0);
  });

  it('SUBMITTING with a live lease is not touched by the stage', async () => {
    const h = harness();
    const s = await seed({ status: 'SUBMITTING' });
    await db.update(applications).set({ leaseOwner: 'other:submit', leaseUntil: new Date(Date.now() + 60_000) }).where(eq(applications.id, s.id));
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('SUBMITTING');
    expect(h.opens + h.clicks).toBe(0);
  });

  it('an approval that already has an attempt never submits again (APPROVED row, prior clicked attempt)', async () => {
    const h = harness();
    const s = await seed();
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, clickedAt: new Date(), result: 'unconfirmed' });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
    expect(h.opens + h.clicks).toBe(0);
    expect(await attemptsOf(s.id)).toHaveLength(1);
    expect((await tasksOf(s.id)).some((t) => t.type === 'SUBMISSION_UNCONFIRMED')).toBe(true);
  });

  it('an approval whose earlier attempt aborted pre-click is not reusable', async () => {
    const h = harness();
    const s = await seed();
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, result: 'aborted_pre_click' });
    await run(createSubmitStage(h.deps()), s.id);
    expect((await getApp(s.id)).status).toBe('READY_FOR_REVIEW');
    expect(h.opens + h.clicks).toBe(0);
  });

  it('double processing: two workers on the same APPROVED row → one attempt, one click', async () => {
    const h = harness();
    const s = await seed();
    const app = await getApp(s.id);
    const a = createSubmitStage(h.deps()).process(app, makeCtx(db, { owner: 'w1:submit', rootDir: root }));
    const b = createSubmitStage(h.deps()).process(app, makeCtx(db, { owner: 'w2:submit', rootDir: root }));
    await Promise.all([a, b]);
    expect(await attemptsOf(s.id)).toHaveLength(1);
    expect(h.clicks).toBe(1);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
  });

  it('a lost lease before the click aborts without clicking', async () => {
    const h = harness();
    const s = await seed();
    const stage = createSubmitStage(
      h.deps({ hooks: { afterFill: async () => void (await db.update(applications).set({ leaseOwner: 'thief:submit' }).where(eq(applications.id, s.id))) } }),
    );
    await run(stage, s.id);
    expect(h.clicks).toBe(0);
    expect((await attemptsOf(s.id))[0]!.clickedAt).toBeNull();
  });
});

// ── finish in browser ───────────────────────────────────────────────────────

describe('apply:finish (human submits, tool never clicks)', () => {
  const adaptersOf = (h: ReturnType<typeof harness>) => ({ greenhouse: h.adapter });

  async function blocked() {
    const s = await seed();
    await db.insert(submissionAttempts).values({ applicationId: s.id, attemptNo: 1, approvalId: s.approvalId!, result: 'blocked' });
    await db.update(applications).set({ status: 'BLOCKED_CAPTCHA' }).where(eq(applications.id, s.id));
    await db.insert(humanTasks).values({ type: 'CAPTCHA', title: 'Finish in browser', applicationId: s.id, dedupeKey: `finish:${s.id}` });
    return s;
  }

  it('human clicks submit → evidence captured → SUBMITTED, task resolved; our adapter.submit never called', async () => {
    const h = harness();
    const s = await blocked();
    const out = await finishInBrowser({
      db, rootDir: root, applicationId: s.id, adapters: adaptersOf(h), openPage: h.openPage, allowedProtocols: ['file:'],
      confirm: async () => true, log: () => undefined,
      waitForHuman: async (opened, adapter, applyUrl) => {
        await opened.page.locator('button[type="submit"]').click(); // the HUMAN
        await opened.page.waitForURL(/submit-confirmation/);
        const evidence = await adapter.detectOutcome(opened.page);
        return { evidence, screenshot: await opened.page.screenshot(), closed: false };
      },
    });
    expect(out).toBe('SUBMITTED');
    expect(h.clicks).toBe(0);
    expect((await getApp(s.id)).status).toBe('SUBMITTED');
    const atts = await attemptsOf(s.id);
    expect(atts).toHaveLength(2);
    expect(atts[1]!.result).toBe('submitted');
    const [t] = await db.select().from(humanTasks).where(eq(humanTasks.dedupeKey, `finish:${s.id}`));
    expect(t!.status).toBe('done');
  });

  it('window closed with no evidence and the human says they submitted → SUBMISSION_UNCONFIRMED', async () => {
    const h = harness();
    const s = await blocked();
    const out = await finishInBrowser({
      db, rootDir: root, applicationId: s.id, adapters: adaptersOf(h), openPage: h.openPage, allowedProtocols: ['file:'],
      confirm: async () => true, log: () => undefined,
      waitForHuman: async () => ({ evidence: null, screenshot: null, closed: true }),
    });
    expect(out).toBe('SUBMISSION_UNCONFIRMED');
    expect((await getApp(s.id)).status).toBe('SUBMISSION_UNCONFIRMED');
    expect(h.clicks).toBe(0);
  });

  it('human did not submit → nothing recorded', async () => {
    const h = harness();
    const s = await blocked();
    const out = await finishInBrowser({
      db, rootDir: root, applicationId: s.id, adapters: adaptersOf(h), openPage: h.openPage, allowedProtocols: ['file:'],
      confirm: async () => false, log: () => undefined,
      waitForHuman: async () => ({ evidence: null, screenshot: null, closed: true }),
    });
    expect(out).toBe('UNCHANGED');
    expect((await getApp(s.id)).status).toBe('BLOCKED_CAPTCHA');
  });

  it('refuses applications that are not BLOCKED_CAPTCHA', async () => {
    const h = harness();
    const s = await seed();
    await expect(
      finishInBrowser({ db, rootDir: root, applicationId: s.id, adapters: adaptersOf(h), openPage: h.openPage, confirm: async () => true, log: () => undefined }),
    ).rejects.toThrow(/BLOCKED_CAPTCHA/);
    expect(h.opens).toBe(0);
  });
});
