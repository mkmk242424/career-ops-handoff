import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetWorkday, workdayAdapter } from '@career-ops/apply';
import { defaultSettings } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import type { BrowserSessions } from '../src/browser/session.ts';
import { bindWorkday } from '../src/browser/workday.ts';
import { loadCredentialStore } from '../src/browser/credentials.ts';
import type { DocumentService } from '../src/documents/contract.ts';
import { runRowStage } from '../src/runner.ts';
import { createApplicationStages } from '../src/stages/application/index.ts';
import { adapterFor, resolveDeps } from '../src/stages/application/shared.ts';
import { makeCtx } from './helpers.ts';

vi.setConfig({ testTimeout: 120_000 });

const { jobs, jobSources, applications, humanTasks } = schema;
const FIXTURE = readFileSync(fileURLToPath(new URL('../../../packages/apply/test/fixtures/workday/app.html', import.meta.url)), 'utf-8');
const HOST = 'acme.wd3.myworkdayjobs.com';
const BASE = `https://${HOST}/en-US/External`;
const JOB_URL = `${BASE}/job/Toronto/Software-Engineer_R-1001`;
const KEY = 'c'.repeat(64);

let root: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let db: Db;
let closeDb: () => Promise<void>;
let stages: ReturnType<typeof createApplicationStages>;

const sessions = (): BrowserSessions =>
  ({
    async withPage<T>(_key: string, fn: (p: unknown) => Promise<T>) {
      return { value: await fn(page), screenshot: null, trace: null };
    },
    async closeAll() {},
  }) as unknown as BrowserSessions;

beforeAll(async () => {
  browser = await chromium.launch();
  root = mkdtempSync(join(tmpdir(), 'workday-'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'config', 'profile.yml'), 'candidate:\n  full_name: Ada Lovelace\n  email: ada@example.com\n  phone: "+1 647 555 0100"\nlocation:\n  country: Canada\n');
  writeFileSync(join(root, 'cv.md'), '# Ada Lovelace\n\n## Professional Experience\n\n### Globex -- Toronto, ON\n**Engineer**\nJune 2024 – Present\n\n- Built things.\n');
});
afterAll(async () => {
  await browser.close();
  rmSync(root, { recursive: true, force: true });
});

const docs: DocumentService = {
  async prepareDocuments() {
    const p = join(root, 'resume.pdf');
    writeFileSync(p, '%PDF-1.4');
    return { resumePdfPath: p, resumeSha256: 'a'.repeat(64), resumeHtmlPath: p, coverLetterPath: null, coverLetterSha256: null, factGuard: { ok: true, unsupported: [], checkedAt: 'now' }, documentIds: [] } as never;
  },
  async draftAnswer(_c, _j, f) {
    return { fieldId: f.id, answer: null, citations: [], factGuard: { ok: true, unsupported: [], checkedAt: 'now' }, llmCallId: null, reason: 'none' } as never;
  },
};

beforeEach(async () => {
  rmSync(join(root, 'data'), { recursive: true, force: true }); // no stored accounts carry over between tests
  const t = await createTestDb();
  db = t.db;
  closeDb = t.close;
  context = await browser.newContext();
  page = await context.newPage();
  await page.route(`https://${HOST}/**`, (r) => r.fulfill({ contentType: 'text/html', body: FIXTURE }));
  process.env.CREDENTIALS_KEY = KEY;
  stages = createApplicationStages({ adapters: [workdayAdapter], documents: async () => docs, browser: () => sessions() });
  // resolveDeps bound the adapter to the real repo; re-bind to the temp repo so nothing touches data/credentials of the checkout.
  bindWorkday(root, { browser: () => sessions(), env: { CREDENTIALS_KEY: KEY } });
});
afterEach(async () => {
  await context.close();
  await closeDb();
  resetWorkday();
  delete process.env.CREDENTIALS_KEY;
});

async function seedApplication(): Promise<string> {
  await db.insert(jobSources).values({ id: 'src', kind: 'manual', name: 'src' });
  const [j] = await db
    .insert(jobs)
    .values({
      sourceId: 'src', sourceJobId: 'R-1001', company: 'Acme', title: 'Software Engineer', normalizedTitle: 'software engineer', url: JOB_URL, canonicalUrl: JOB_URL,
      applicationUrl: JOB_URL, discoveryMethod: 'api', fingerprint: 'fp1', descHash: 'dh1', descriptionText: 'x', status: 'SHORTLISTED', evaluationScore: 4.2,
    })
    .returning();
  const [a] = await db.insert(applications).values({ jobId: j!.id, ats: 'workday', status: 'DOCS_READY' }).returning();
  return a!.id;
}

const ctxFor = () => {
  const settings = defaultSettings();
  settings.stages.applications = true;
  settings.autoAnswer.enabled = false;
  return makeCtx(db, { rootDir: root, settings });
};
const seed = (cfg: Record<string, unknown>) =>
  context.addInitScript((c) => {
    const g = globalThis as any;
    if (g.localStorage.getItem('wd:init')) return;
    g.localStorage.setItem('wd:init', '1');
    g.localStorage.setItem('wd:cfg', JSON.stringify(c));
  }, cfg);
const openTasks = (type = 'AUTH_REQUIRED') => db.select().from(humanTasks).where(and(eq(humanTasks.type, type), eq(humanTasks.status, 'open')));

describe('workday through the application stages', () => {
  it('is selected by URL for Workday jobs from any source', () => {
    const deps = resolveDeps({ documents: async () => docs, browser: () => sessions() });
    expect(deps.adapters.map((a) => a.ats)).toContain('workday');
    expect(adapterFor(deps, { url: 'https://www.google.com/x', applicationUrl: JOB_URL, sourceId: 'jsearch:1' })?.ats).toBe('workday');
    expect(adapterFor(deps, { url: 'https://evil.example/x', applicationUrl: 'https://evil.example/x', sourceId: 'jsearch:1' })).toBeNull();
  });

  it('unverified account: ONE human task, the application waits (deferred) and later continues on its own; no secret reaches the DB', async () => {
    await seed({ requireVerify: true });
    const appId = await seedApplication();
    const ctx = ctxFor();
    await runRowStage(stages.inspect, ctx, { baseDelayMs: 0 });
    const [a1] = await db.select().from(applications).where(eq(applications.id, appId));
    expect(a1!.status).toBe('DOCS_READY');
    const t1 = await openTasks();
    expect(t1).toHaveLength(1);
    expect(t1[0]!.title).toBe('Verify your Acme Workday account');

    // retry while still unverified: still exactly one task
    await db.update(applications).set({ nextAttemptAt: sql`now()`, leaseOwner: null, leaseUntil: null }).where(eq(applications.id, appId));
    await runRowStage(stages.inspect, ctx, { baseDelayMs: 0 });
    expect(await openTasks()).toHaveLength(1);

    // the human clicks the e-mail link; the next attempt signs in and inspects
    await page.goto(`${BASE}/verify?e=${encodeURIComponent('ada@example.com')}`);
    await db.update(applications).set({ nextAttemptAt: sql`now()`, leaseOwner: null, leaseUntil: null }).where(eq(applications.id, appId));
    await runRowStage(stages.inspect, ctx, { baseDelayMs: 0 });
    const [a2] = await db.select().from(applications).where(eq(applications.id, appId));
    expect(a2!.status).toBe('FORM_INSPECTED');
    expect(await openTasks()).toHaveLength(0);

    // the password exists only in the encrypted file
    const cred = loadCredentialStore(root, { CREDENTIALS_KEY: KEY })!.get(HOST)!;
    expect(cred.verified).toBe(true);
    const dump = JSON.stringify(
      await Promise.all(Object.values(schema).filter((t) => t && typeof t === 'object' && Symbol.for('drizzle:IsDrizzleTable') in t).map((t) => db.select().from(t as never))),
    );
    expect(dump).not.toContain(cred.password);
    expect(dump).not.toContain(KEY);
    expect(readFileSync(join(root, 'data', 'credentials', 'workday.json'), 'utf-8')).not.toContain(cred.password);
    expect(dump.length).toBeGreaterThan(1000);
  });

  it('a CAPTCHA becomes a CAPTCHA task + deferral, never a failure', async () => {
    await seed({ captcha: true });
    const appId = await seedApplication();
    await runRowStage(stages.inspect, ctxFor(), { baseDelayMs: 0 });
    const [a] = await db.select().from(applications).where(eq(applications.id, appId));
    expect(a!.status).toBe('DOCS_READY');
    expect(await openTasks('CAPTCHA')).toHaveLength(1);
  });

  it('an account with an unknown password becomes one task naming the credential command', async () => {
    context.addInitScript(() => {
      const g = globalThis as any;
      if (g.localStorage.getItem('wd:init')) return;
      g.localStorage.setItem('wd:init', '1');
      g.localStorage.setItem('wd:accounts', JSON.stringify({ 'ada@example.com': { password: 'Someone#Else123', verified: true } }));
    });
    await seedApplication();
    await runRowStage(stages.inspect, ctxFor(), { baseDelayMs: 0 });
    const t = await openTasks();
    expect(t).toHaveLength(1);
    expect(t[0]!.question).toContain('npm run workday:credential');
  });
});
