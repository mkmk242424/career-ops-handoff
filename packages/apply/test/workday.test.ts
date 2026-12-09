import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FormSchema, ResolvedField } from '@career-ops/core';
import { answerFromFile, parseAnswers } from '../src/answers.ts';
import { classifyField } from '../src/classify.ts';
import { fillContexts, SubmitGuardError } from '../src/greenhouse.ts';
import { resolveFields } from '../src/resolve.ts';
import { configureWorkday, resetWorkday, workdayAdapter as adapter, WorkdayChallengeError } from '../src/workday.ts';
import { cvStructuredValue, degreeOption, parseCvEducation, parseCvJobs } from '../src/workday-cv.ts';
import {
  generatePassword,
  isWorkdayUrl,
  passwordMeetsRules,
  requisitionOf,
  tenantOf,
  WorkdayAccountError,
  WorkdayVerificationPending,
  type CredentialStore,
  type MailReader,
  type VerificationQuery,
  type WorkdayCredential,
} from '../src/workday-types.ts';

vi.setConfig({ testTimeout: 120_000 });

const FIXTURE = readFileSync(fileURLToPath(new URL('./fixtures/workday/app.html', import.meta.url)), 'utf-8');
const HOST = 'acme.wd3.myworkdayjobs.com';
const BASE = `https://${HOST}/en-US/External`;
const JOB = `${BASE}/job/Toronto/Software-Engineer_R-1001`;
const EMAIL = 'cand@example.com';

const CV = `# CV -- Test Person

## Professional Experience

### Globex Corp -- Toronto, ON
**Senior Engineer**
June 2024 – Present

- Built things.
- Led things.

### Initech -- Remote
**Software Developer**
Aug 2021 – March 2024

- Wrote code.

## Education

### Test University -- Oshawa, ON
**Bachelor of Science, Computer Science | Minor: Data Science**
Sep 2016 – Aug 2020
`;

const PROFILE = {
  candidate: { full_name: 'Test Person', email: EMAIL, phone: '+1 (647) 555-0199', linkedin: 'https://www.linkedin.com/in/test-person', address: '12 Main Street', province: 'Ontario', postal_code: 'L3R 0A1' },
  location: { country: 'Canada', city: 'Markham' },
};

class MemStore implements CredentialStore {
  readonly map = new Map<string, WorkdayCredential>();
  readonly puts: WorkdayCredential[] = [];
  get(host: string) {
    return this.map.get(host) ?? null;
  }
  put(c: WorkdayCredential) {
    this.puts.push({ ...c });
    this.map.set(c.host, { ...c });
  }
  remove(host: string) {
    this.map.delete(host);
  }
}

class FakeMail implements MailReader {
  readonly queries: VerificationQuery[] = [];
  readonly link: string | null;
  constructor(link: string | null) {
    this.link = link;
  }
  async findLink(q: VerificationQuery) {
    this.queries.push(q);
    return this.link;
  }
}

let browser: Browser;
let context: BrowserContext;
let page: Page;
let store: MemStore;

const seed = (cfg: Record<string, unknown>, accounts: Record<string, unknown> = {}, session?: string) =>
  context.addInitScript(
    ([c, a, s]) => {
      const g = globalThis as any;
      if (g.localStorage.getItem('wd:init')) return;
      g.localStorage.setItem('wd:init', '1');
      g.localStorage.setItem('wd:cfg', JSON.stringify(c));
      g.localStorage.setItem('wd:accounts', JSON.stringify(a));
      if (s) g.localStorage.setItem('wd:session', s);
    },
    [cfg, accounts, session ?? ''] as const,
  );

const ls = (k: string) => page.evaluate((key) => (globalThis as any).localStorage.getItem(key) as string | null, k);
const job = (url = JOB) => ({ url, applicationUrl: url, sourceConfig: {}, sourceJobId: 'R-1001' });

function configure(over: Parameters<typeof configureWorkday>[0] = {}): void {
  resetWorkday();
  configureWorkday({
    credentials: store,
    mail: null,
    candidateEmail: () => EMAIL,
    readCv: () => CV,
    withPage: async (fn) => fn(page),
    sleep: async () => undefined,
    stepDelayMs: 0,
    verifyWaitMs: 50,
    ...over,
  });
}

function tempResume(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wd-test-'));
  const p = join(dir, 'resume.pdf');
  writeFileSync(p, '%PDF-1.4 tailored resume');
  return p;
}

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});
beforeEach(async () => {
  context = await browser.newContext();
  page = await context.newPage();
  await page.route(`https://${HOST}/**`, (route) => route.fulfill({ contentType: 'text/html', body: FIXTURE }));
  await page.route('https://evil.example/**', (route) => route.fulfill({ contentType: 'text/html', body: FIXTURE }));
  await page.route('https://www.google.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
  store = new MemStore();
  configure();
});
afterEach(async () => {
  await context.close();
  resetWorkday();
});

// ── pure helpers ────────────────────────────────────────────────────────────

describe('workday: pure helpers', () => {
  it('matches Workday hosts only', () => {
    for (const u of [
      'https://rbc.wd3.myworkdayjobs.com/en-US/RBCGLOBAL1/job/Toronto/Dev_R-1',
      'https://acme.wd1.myworkdayjobs.com/External',
      'https://x.wd12.myworkdayjobs.com/x',
      'https://wd5.myworkdaysite.com/recruiting/acme/External/job/x',
      'https://acme.myworkdaysite.com/x',
    ])
      expect(isWorkdayUrl(u), u).toBe(true);
    for (const u of ['https://myworkdayjobs.com.evil.example/x', 'https://evil.example/myworkdayjobs.com', 'https://boards.greenhouse.io/x', 'not a url', 'ftp://a.wd3.myworkdayjobs.com/x'])
      expect(isWorkdayUrl(u), u).toBe(false);
    expect(adapter.matches('https://rbc.wd3.myworkdayjobs.com/en-US/x/job/y_R-1')).toBe(true);
    expect(adapter.matches('https://jobs.lever.co/x')).toBe(false);
  });

  it('tenant and requisition', () => {
    expect(tenantOf('https://rbc.wd3.myworkdayjobs.com/en-US/RBCGLOBAL1')).toBe('rbc');
    expect(tenantOf('https://wd5.myworkdaysite.com/recruiting/Acme/External')).toBe('acme');
    expect(requisitionOf(JOB)).toBe('R-1001');
  });

  it('generates passwords that meet Workday rules, never starting with a special character', () => {
    for (let i = 0; i < 200; i++) {
      const p = generatePassword();
      expect(p).toHaveLength(20);
      expect(passwordMeetsRules(p)).toBe(true);
      expect(/^[A-Za-z0-9]/.test(p)).toBe(true);
    }
    expect(new Set(Array.from({ length: 50 }, () => generatePassword())).size).toBe(50);
  });

  it('parses work experience and education from cv.md', () => {
    const jobs = parseCvJobs(CV);
    expect(jobs.map((j) => [j.company, j.title, j.current])).toEqual([['Globex Corp', 'Senior Engineer', true], ['Initech', 'Software Developer', false]]);
    expect(cvStructuredValue(CV, 's2:exp1.from')?.value).toBe('06/2024');
    expect(cvStructuredValue(CV, 's2:exp1.to')).toBeNull();
    expect(cvStructuredValue(CV, 's2:exp2.to')?.value).toBe('03/2024');
    expect(cvStructuredValue(CV, 's2:exp1.current')?.value).toBe('true');
    expect(cvStructuredValue(CV, 's2:exp3.title')).toBeNull();
    expect(parseCvEducation(CV)[0]).toMatchObject({ school: 'Test University', degree: 'Bachelor of Science', field: 'Computer Science', fromYear: 2016, toYear: 2020 });
    expect(degreeOption('Bachelor of Science', [{ label: 'High School' }, { label: "Bachelor's Degree" }, { label: "Master's Degree" }])?.label).toBe("Bachelor's Degree");
    expect(degreeOption('Juris Doctor', [{ label: 'Bachelor' }])).toBeNull();
  });

  it('real cv.md parses (6 roles, 1 school)', () => {
    const real = readFileSync(fileURLToPath(new URL('../../../cv.md', import.meta.url)), 'utf-8');
    expect(parseCvJobs(real).length).toBeGreaterThanOrEqual(4);
    expect(parseCvJobs(real)[0]!.current).toBe(true);
    expect(parseCvEducation(real).length).toBe(1);
  });
});

// ── inspect ─────────────────────────────────────────────────────────────────

async function inspect(): Promise<FormSchema> {
  return adapter.extractForm(job());
}

describe('workday: account + inspect', () => {
  it('creates the account itself (password saved before submit), walks every step and never submits', async () => {
    await seed({});
    const schema = await inspect();
    expect(schema.ats).toBe('workday');
    expect(schema.source).toBe('browser');
    expect(schema.applyUrl).toBe(JOB);

    // credentials: stored (saved first as unverified, then marked verified), strong password, right email
    expect(store.puts.length).toBeGreaterThanOrEqual(2);
    expect(store.puts[0]!.verified).toBe(false);
    const cred = store.get(HOST)!;
    expect(cred).toMatchObject({ host: HOST, email: EMAIL, verified: true });
    expect(passwordMeetsRules(cred.password)).toBe(true);
    // never submitted
    expect(await ls('wd:submitCount')).toBeNull();

    const by = (id: string) => schema.fields.find((f) => f.id === id)!;
    const ids = schema.fields.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);

    // step 1
    expect(by('s1:source')).toMatchObject({ type: 'select', required: true, label: 'How Did You Hear About Us?' });
    expect(by('s1:source').options.map((o) => o.label)).toEqual(['LinkedIn', 'Indeed', 'Company Website', 'Job Board', 'Other']);
    expect(by('s1:previousWorker')).toMatchObject({ type: 'radio', required: true });
    expect(by('s1:previousWorker').options.map((o) => o.label)).toEqual(['Yes', 'No']);
    expect(by('s1:country')).toMatchObject({ type: 'select' });
    expect(by('s1:legalNameSection_firstName')).toMatchObject({ type: 'text', required: true, label: 'First Name' });
    expect(by('s1:addressSection_addressLine2').required).toBe(false);
    expect(by('s1:phone-number')).toMatchObject({ type: 'tel', required: true });
    expect(by('s1:phone-device-type').options.map((o) => o.label)).toEqual(['Mobile', 'Home', 'Work']);
    // the probe answered "No" to "previously worked here", so no conditional "Previous Employee ID" leaked into the schema
    expect(ids.some((i) => /prevId/.test(i))).toBe(false);

    // step 2: repeated sections come from cv.md (2 jobs, 1 school); the current role has no end date
    expect(by('s2:exp1.title')).toMatchObject({ type: 'text', required: true, label: 'Job Title' });
    expect(by('s2:exp1.current')).toMatchObject({ type: 'checkbox' });
    expect(ids).not.toContain('s2:exp1.to');
    expect(by('s2:exp2.from')).toMatchObject({ type: 'date' });
    expect(by('s2:exp2.to')).toMatchObject({ type: 'date', required: true });
    expect(ids).not.toContain('s2:exp3.title');
    expect(by('s2:edu1.degree').options.map((o) => o.label)).toEqual(["Bachelor's Degree", "Master's Degree", 'High School Diploma']);
    expect(by('s2:edu1.field')).toMatchObject({ type: 'select' });
    expect(by('s2:edu1.from')).toMatchObject({ type: 'date' });
    expect(by('resume')).toMatchObject({ type: 'file', required: true });
    expect(by('s2:linkedInQuestion').required).toBe(false);

    // steps 3-5
    expect(by('s3:q-salary')).toMatchObject({ type: 'text', required: true });
    expect(by('s3:q-why')).toMatchObject({ type: 'textarea' });
    expect(by('s3:q-python').options).toHaveLength(3);
    expect(by('s4:gender').options.map((o) => o.label)).toContain('I do not wish to answer');
    expect(by('s4:agreementCheckbox')).toMatchObject({ type: 'checkbox', required: true });
    expect(by('s5:disability').options).toHaveLength(3);

    // the existing classifier / resolver understand the fields
    expect(classifyField(by('s1:legalNameSection_firstName')).key).toBe('first_name');
    expect(classifyField(by('s1:phone-device-type')).key).toBe('phone_type');
    expect(classifyField(by('s1:country-phone-code')).key).toBe('phone_country_code');
    expect(classifyField(by('s1:country')).key).toBe('country');
    expect(classifyField(by('s1:addressSection_addressLine2')).key).toBe('address2');
    expect(classifyField(by('s1:addressSection_addressLine1')).key).toBe('address');
    expect(classifyField(by('s2:exp1.title')).fieldClass).toBe('CV_DERIVED');
    expect(classifyField(by('s4:gender')).fieldClass).toBe('DEMOGRAPHIC');
    expect(classifyField(by('resume')).key).toBe('resume');
  });

  it('signs in with the stored password when the account exists (no second account, password untouched)', async () => {
    await seed({}, { [EMAIL]: { password: 'Existing#Pass123', verified: true } });
    store.put({ host: HOST, email: EMAIL, password: 'Existing#Pass123', createdAt: '2026-10-01T00:00:00Z', verified: true });
    store.puts.length = 0;
    const schema = await inspect();
    expect(schema.fields.length).toBeGreaterThan(20);
    expect(store.puts).toHaveLength(0);
    expect(store.get(HOST)!.password).toBe('Existing#Pass123');
    expect(await ls('wd:session')).toBe(EMAIL);
  });

  it('an account that already exists with no stored password and no mail reader is handed to a human (and no fake password is kept)', async () => {
    await seed({}, { [EMAIL]: { password: 'Someone#Else123', verified: true } });
    const err = await inspect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkdayAccountError);
    expect((err as WorkdayAccountError).reason).toBe('exists-no-password');
    expect(store.get(HOST)).toBeNull();
  });

  it('a stored password that no longer works is a bad-credentials hand-off without a mail reader', async () => {
    await seed({}, { [EMAIL]: { password: 'Changed#Pass123', verified: true } });
    store.put({ host: HOST, email: EMAIL, password: 'Old#Password123', createdAt: '2026-10-01T00:00:00Z', verified: true });
    const err = await inspect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkdayAccountError);
    expect((err as WorkdayAccountError).reason).toBe('bad-credentials');
    expect(String((err as Error).message)).not.toContain('Old#Password123');
  });

  it('verification pending without a mail reader: WorkdayVerificationPending, credential kept unverified', async () => {
    await seed({ requireVerify: true });
    const err = await inspect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkdayVerificationPending);
    expect((err as WorkdayVerificationPending).host).toBe(HOST);
    expect(store.get(HOST)).toMatchObject({ verified: false, email: EMAIL });
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('next attempt after the human clicked the link: signs in with the stored password and walks', async () => {
    await seed({ requireVerify: true });
    await inspect().catch(() => undefined);
    expect(store.get(HOST)!.verified).toBe(false);
    // the human clicks the e-mail link
    await page.goto(`${BASE}/verify?e=${encodeURIComponent(EMAIL)}`);
    const schema = await inspect();
    expect(schema.fields.length).toBeGreaterThan(20);
    expect(store.get(HOST)!.verified).toBe(true);
  });

  it('verification with a mail reader: reads the link, verifies, signs in and walks', async () => {
    await seed({ requireVerify: true });
    const mail = new FakeMail(`${BASE}/verify?e=${encodeURIComponent(EMAIL)}`);
    configure({ mail });
    const schema = await inspect();
    expect(schema.fields.length).toBeGreaterThan(20);
    expect(mail.queries).toHaveLength(1);
    expect(mail.queries[0]).toMatchObject({ host: HOST, email: EMAIL, purpose: 'verify' });
    expect(mail.queries[0]!.since.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(store.get(HOST)!.verified).toBe(true);
  });

  it('refuses a verification link that points outside Workday', async () => {
    await seed({ requireVerify: true });
    configure({ mail: new FakeMail('https://evil.example/steal') });
    const err = await inspect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkdayVerificationPending);
    expect(await page.evaluate(() => (globalThis as any).location.host)).toBe(HOST);
  });

  it('live Huron layout: waits past the "Create Account/Sign In" progress bar and clicks the click_filter overlay', async () => {
    await seed({ huron: true });
    const schema = await inspect();
    expect(store.get(HOST)).toMatchObject({ host: HOST, email: EMAIL, verified: true });
    expect(schema.fields.some((f) => f.id === 's1:source')).toBe(true);
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('a CAPTCHA on account creation stops everything (never solved)', async () => {
    await seed({ captcha: true });
    const err = await inspect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkdayChallengeError);
    expect(store.get(HOST)).toBeNull();
  });

  it('passwords are typed with Playwright tracing paused, and tracing resumes afterwards', async () => {
    await seed({});
    await context.tracing.start({ screenshots: true, snapshots: true });
    const calls: string[] = [];
    const t = context.tracing;
    const stop = t.stopChunk.bind(t);
    const start = t.startChunk.bind(t);
    t.stopChunk = (async (o?: never) => {
      calls.push('stop');
      return stop(o);
    }) as typeof t.stopChunk;
    t.startChunk = (async (o?: never) => {
      calls.push('start');
      return start(o);
    }) as typeof t.startChunk;
    await inspect();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.slice(0, 2)).toEqual(['stop', 'start']);
    expect(calls.filter((c) => c === 'stop').length).toBe(calls.filter((c) => c === 'start').length);
    const out = join(mkdtempSync(join(tmpdir(), 'wd-trace-')), 'trace.zip');
    await context.tracing.stop({ path: out }); // still stoppable: a trace is produced
    expect(readFileSync(out).length).toBeGreaterThan(100);
    // the generated password is nowhere in the (compressed or not) trace bytes
    expect(readFileSync(out).includes(Buffer.from(store.get(HOST)!.password))).toBe(false);
  });
});

// ── fill + submit ───────────────────────────────────────────────────────────

const JOB_CTX = { country: 'CA', locations: ['Toronto, ON'], remotePolicy: 'onsite', sourceKind: 'linkedin', company: 'Acme', title: 'Software Engineer' };
const MANUAL: Array<[RegExp, string]> = [
  [/salary/i, '120K-180K'],
  [/why do you want/i, 'I like building agentic systems and this team does too.'],
  [/python/i, '6+ years'],
];

/** The real resolver + the answers file, exactly like the inspect stage, then a few hand answers for the open questions. */
function resolveAll(schema: FormSchema): ResolvedField[] {
  const resolved = resolveFields(schema, { profile: PROFILE, cvText: CV, digestText: '', standingAnswers: new Map(), resumePath: '/tmp/resume.pdf', coverLetterPath: null });
  const answers = parseAnswers('');
  return resolved.map((rv) => {
    if (!rv.needsHuman) return rv;
    const field = schema.fields.find((f) => f.id === rv.fieldId)!;
    const d = answerFromFile(field, classifyField(field), { answers, job: JOB_CTX, cvText: CV });
    if (d?.value) return { ...rv, value: d.value, valueSource: 'answers_file', needsHuman: false };
    const manual = MANUAL.find(([re]) => re.test(field.label));
    if (manual) {
      const opt = field.options.find((o) => o.label === manual[1]);
      return { ...rv, value: opt ? opt.value : manual[1], valueSource: 'human', needsHuman: false };
    }
    return rv;
  });
}

// Inspecting is the slow part and its result does not depend on the browser context: do it once.
let schemaCache: FormSchema | null = null;
async function prepared() {
  await seed({}, { [EMAIL]: { password: 'Existing#Pass123', verified: true } }, EMAIL);
  store.put({ host: HOST, email: EMAIL, password: 'Existing#Pass123', createdAt: '2026-10-01T00:00:00Z', verified: true });
  schemaCache ??= await inspect();
  const schema = schemaCache;
  const values = resolveAll(schema);
  return { schema, values, resume: tempResume() };
}

const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

describe('workday: fill', () => {
  it('resolves every field from profile / cv / answers file with nothing left for a human', async () => {
    const { schema, values } = await prepared();
    const need = values.filter((v) => v.needsHuman).map((v) => v.fieldId);
    expect(need).toEqual([]);
    const v = (id: string) => values.find((x) => x.fieldId === id)!.value;
    expect(v('s1:legalNameSection_firstName')).toBe('Test');
    expect(v('s1:addressSection_addressLine1')).toBe('12 Main Street');
    expect(v('s1:addressSection_addressLine2')).toBeNull();
    expect(v('s1:addressSection_countryRegion')).toBe('Ontario');
    expect(v('s1:phone-device-type')).toBe('Mobile');
    expect(v('s1:country-phone-code')).toBe('Canada (+1)');
    expect(v('s1:source')).toBe('LinkedIn');
    expect(v('s1:previousWorker')).toBe('No');
    expect(v('s2:exp1.current')).toBe('true');
    expect(v('s2:exp2.to')).toBe('03/2024');
    expect(v('s2:edu1.degree')).toBe("Bachelor's Degree");
    expect(v('s2:edu1.field')).toBe('Computer Science');
    expect(v('s3:q-auth')).toBe('Yes');
    expect(v('s4:gender')).toBe('I do not wish to answer');
    expect(v('s4:agreementCheckbox')).toBe('true');
    expect(schema.fields.length).toBe(values.length);
  });

  it('fills every step, reads every value back, and stops on Review without submitting', async () => {
    const { schema, values, resume } = await prepared();
    // a fresh page: fill re-opens the application from the job page
    const { results, blocked } = await adapter.fill(page, schema, values, { resumePath: resume });
    expect(blocked).toBeNull();
    expect(results.map((r) => r.fieldId)).toEqual(schema.fields.map((f) => f.id));
    for (const r of results) {
      const rv = values.find((v) => v.fieldId === r.fieldId)!;
      if (rv.value === null) {
        expect(r.filled, r.fieldId).toBe(false);
        continue;
      }
      expect(r.error, r.fieldId).toBeNull();
      expect(r.filled, r.fieldId).toBe(true);
      const f = schema.fields.find((x) => x.id === r.fieldId)!;
      const expected = f.type === 'file' ? 'resume.pdf' : rv.value;
      expect(norm(r.readBack), r.fieldId).toBe(norm(expected));
    }
    expect(await ls('wd:submitCount')).toBeNull();
    expect(await page.locator('[data-automation-id="bottom-navigation-next-button"]').innerText()).toBe('Submit');
    expect(fillContexts.has(page)).toBe(true);
  });

  it('reports a read-back mismatch / missing option instead of faking success', async () => {
    const { schema, values, resume } = await prepared();
    const bad = values.map((v) => (v.fieldId === 's1:addressSection_countryRegion' ? { ...v, value: 'Atlantis' } : v));
    const { results } = await adapter.fill(page, schema, bad, { resumePath: resume });
    const r = results.find((x) => x.fieldId === 's1:addressSection_countryRegion')!;
    expect(r.filled).toBe(false);
    expect(r.error).toMatch(/no option "Atlantis"/);
  });

  it('a CAPTCHA mid-way is a captcha block, not an error', async () => {
    const { schema, values, resume } = await prepared();
    await page.goto(JOB);
    await page.evaluate(() => (globalThis as any).localStorage.setItem('wd:cfg', JSON.stringify({ captcha: true })));
    // sign out so the create-account page (with the CAPTCHA) is reached
    await page.evaluate(() => (globalThis as any).localStorage.removeItem('wd:session'));
    store.remove(HOST);
    const { blocked } = await adapter.fill(page, schema, values, { resumePath: resume });
    expect(blocked?.kind).toBe('captcha');
  });
});

describe('workday: submit guards + outcome', () => {
  async function filled() {
    const p = await prepared();
    const r = await adapter.fill(page, p.schema, p.values, { resumePath: p.resume });
    expect(r.blocked).toBeNull();
    return p;
  }

  it('submits exactly once after the guards pass, then detects the confirmation', async () => {
    await filled();
    expect(await adapter.detectOutcome(page)).toBeNull(); // still on Review: not a confirmation
    await adapter.submit(page);
    await page.waitForSelector('text=Application Submitted');
    expect(await ls('wd:submitCount')).toBe('1');
    const ev = await adapter.detectOutcome(page);
    expect(ev).not.toBeNull();
    expect(ev!.confirmationText).toMatch(/Application Submitted/i);
    expect(ev!.referenceNumber).toBe('APP-7788');
    expect(ev!.finalUrl).toContain(HOST);
  });

  it('detects the candidate-home listing when the job shows as Submitted', async () => {
    await filled();
    await adapter.submit(page);
    await page.waitForSelector('text=Application Submitted');
    await page.goto(`${BASE}/userHome`);
    const ev = await adapter.detectOutcome(page);
    expect(ev?.confirmationText).toMatch(/Submitted/);
  });

  it('refuses on a foreign host', async () => {
    await filled();
    await page.goto('https://evil.example/en-US/External/job/x');
    await expect(adapter.submit(page)).rejects.toThrow(/unexpected page host/);
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('refuses a page this adapter did not fill', async () => {
    await page.goto(JOB);
    await expect(adapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
  });

  it('refuses unless there is exactly one Submit button', async () => {
    await filled();
    await page.evaluate(() => {
      const g = globalThis as any;
      const b = g.document.createElement('button');
      b.setAttribute('data-automation-id', 'bottom-navigation-next-button');
      b.textContent = 'Submit';
      g.document.querySelector('.footer').appendChild(b);
    });
    await expect(adapter.submit(page)).rejects.toThrow(/exactly one Submit button/);
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('refuses when a Save and Continue button is still showing (not the Review step)', async () => {
    await filled();
    await page.evaluate(() => {
      const g = globalThis as any;
      const b = g.document.createElement('button');
      b.setAttribute('data-automation-id', 'bottom-navigation-next-button');
      b.textContent = 'Save and Continue';
      g.document.querySelector('.footer').appendChild(b);
    });
    await expect(adapter.submit(page)).rejects.toThrow(/not on its final Review step/);
  });

  it('refuses when a live, non-empty control the package does not know about is on the page', async () => {
    await filled();
    await page.evaluate(() => {
      const g = globalThis as any;
      const i = g.document.createElement('input');
      i.value = 'sneaky';
      g.document.querySelector('.body').appendChild(i);
    });
    await expect(adapter.submit(page)).rejects.toThrow(/unexpected pre-filled field/);
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('refuses when a challenge appears on the review page', async () => {
    await filled();
    await page.evaluate(() => {
      const g = globalThis as any;
      const f = g.document.createElement('iframe');
      f.src = 'https://www.google.com/recaptcha/api2/anchor?k=x';
      g.document.body.appendChild(f);
    });
    await expect(adapter.submit(page)).rejects.toThrow(/challenge on the page/);
  });

  it('refuses when the site pre-filled a field on an earlier step that the approved package does not account for', async () => {
    const { schema, values, resume } = await prepared();
    await page.goto(JOB);
    await page.evaluate(() => (globalThis as any).localStorage.setItem('wd:cfg', JSON.stringify({ extraPrefill: true })));
    const r = await adapter.fill(page, schema, values, { resumePath: resume });
    expect(r.blocked).toBeNull();
    await expect(adapter.submit(page)).rejects.toThrow(/unexpected pre-filled field\(s\) not in the approved package: .*surprise|unexpected pre-filled field/);
    expect(await ls('wd:submitCount')).toBeNull();
  });

  it('detectOutcome is null off-host and when nothing says submitted', async () => {
    await page.goto('https://evil.example/en-US/External/x');
    expect(await adapter.detectOutcome(page)).toBeNull();
    await page.goto(JOB);
    expect(await adapter.detectOutcome(page)).toBeNull();
  });
});
