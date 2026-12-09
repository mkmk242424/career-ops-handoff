import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { classifyField } from '../src/classify.ts';
import { fillContexts, guardSubmit, SubmitGuardError } from '../src/greenhouse.ts';
import { BoardBudgetError, BoardChallengeError, BoardExternalApplyError, boardRuntime } from '../src/board-apply.ts';
import { INDEED_APPLY_SELECTORS, indeedApplyAdapter as adapter } from '../src/indeed-apply.ts';
import { configureForTests, DAY, fixtureHtml, NIGHT, serve, tempResume, valuesFor } from './board-helpers.ts';

const JOB = 'https://www.indeed.com/viewjob?jk=abc123def456';
const job = (url = JOB) => ({ url, applicationUrl: url, sourceConfig: {}, sourceJobId: 'abc123def456' });
const html = fixtureHtml('indeed-apply.html');

const ANSWERS: Array<[RegExp, string]> = [
  [/first name/i, 'Ada'],
  [/last name/i, 'Lovelace'],
  [/email/i, 'ada@example.com'],
  [/python/i, '7'],
  [/authorized/i, 'Yes'],
];

let browser: Browser;
let context: BrowserContext;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});
beforeEach(async () => {
  context = await browser.newContext();
  page = await context.newPage();
  await serve(page, 'https://www.indeed.com/**', html);
  configureForTests(page);
});
afterEach(async () => {
  await context.close();
});

const flag = (name: string) => page.evaluate((n) => (globalThis as any)[n] as number, name);

describe('indeed apply: inspect', () => {
  it('walks every step without submitting and leaves the wizard', async () => {
    const schema = await adapter.extractForm(job());
    expect(schema.ats).toBe('indeed');
    expect(schema.fields.map((f) => f.label)).toEqual(['First name', 'Last name', 'Email', 'Upload a resume', 'How many years of Python experience do you have?', 'Are you authorized to work in Canada?']);
    const by = (re: RegExp) => schema.fields.find((f) => re.test(f.label))!;
    expect(by(/first/i)).toMatchObject({ type: 'text', required: true });
    expect(by(/email/i)).toMatchObject({ type: 'email', required: true });
    expect(by(/resume/i)).toMatchObject({ id: 'resume', type: 'file' });
    expect(by(/python/i)).toMatchObject({ type: 'number', required: true });
    expect(by(/authorized/i)).toMatchObject({ type: 'radio' });
    expect(by(/authorized/i).options.map((o) => o.label)).toEqual(['Yes', 'No']);
    expect(classifyField(by(/first/i)).key).toBe('first_name');
    expect(classifyField(by(/authorized/i)).fieldClass).toBe('LEGAL');
    expect(new Set(schema.fields.map((f) => f.id)).size).toBe(schema.fields.length);
    expect(page.url()).toBe('about:blank'); // left the wizard

    const again = await adapter.extractForm(job());
    expect(again.fields.map((f) => f.id)).toEqual(schema.fields.map((f) => f.id));
    const { config } = await boardRuntime().store.read('indeed', {});
    expect((config.guard as { views: number }).views).toBe(2);
  });

  it('defers outside hours and refuses foreign hosts', async () => {
    await expect(adapter.extractForm(job('https://evil.example/viewjob?jk=1'))).rejects.toThrow(/not on/);
    configureForTests(page, NIGHT);
    await expect(adapter.extractForm(job())).rejects.toBeInstanceOf(BoardBudgetError);
  });

  it('a CAPTCHA mid-wizard stops the walk and pauses the platform', async () => {
    await expect(adapter.extractForm(job(`${JOB}&captcha=3`))).rejects.toBeInstanceOf(BoardChallengeError);
    expect((await boardRuntime().store.read('indeed', {})).blockedUntil).not.toBeNull();
    expect(await flag('__submitted')).toBe(0);
  });

  it('a posting with no Indeed Apply form reports the employer site (never loops on "no button")', async () => {
    const external = 'https://job-boards.greenhouse.io/acme/jobs/123456';
    await page.unroute('https://www.indeed.com/**');
    await serve(page, 'https://www.indeed.com/**', html.replace('<button id="indeedApplyButton">Apply now</button>', `<a href="${external}">Apply on company site</a>`));
    const err = (await adapter.extractForm(job()).catch((e) => e)) as BoardExternalApplyError;
    expect(err).toBeInstanceOf(BoardExternalApplyError);
    expect(err.externalUrl).toBe(external);
    expect(await flag('__submitted')).toBe(0);
  });
});

describe('indeed apply: fill + submit', () => {
  async function walkAndFill(url = JOB) {
    const schema = await adapter.extractForm(job(url));
    const resume = tempResume();
    const out = await adapter.fill(page, schema, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    return { schema, ...out };
  }

  it('fills, reads back, stops on Review; submit + detectOutcome', async () => {
    const { schema, results, blocked } = await walkAndFill();
    expect(blocked).toBeNull();
    const rb = (re: RegExp) => results.find((r) => r.fieldId === schema.fields.find((f) => re.test(f.label))!.id)!;
    expect(rb(/first/i)).toMatchObject({ filled: true, readBack: 'Ada' });
    expect(rb(/email/i)).toMatchObject({ filled: true, readBack: 'ada@example.com' });
    expect(rb(/resume/i)).toMatchObject({ filled: true, readBack: 'resume.pdf' });
    expect(rb(/python/i)).toMatchObject({ filled: true, readBack: '7' });
    expect(rb(/authorized/i)).toMatchObject({ filled: true, readBack: 'Yes' });
    expect(await flag('__submitted')).toBe(0);
    expect(await guardSubmit(page)).toBeNull();
    expect(await adapter.detectOutcome(page)).toBeNull();

    await adapter.submit(page);
    expect(await flag('__submitted')).toBe(1);
    const ev = await adapter.detectOutcome(page);
    expect(ev?.confirmationText).toMatch(/your application has been submitted/i);
    expect((await boardRuntime().store.read('indeed', {})).config.applyCounter).toEqual({ day: DAY, count: 1 });
  });

  it('refuses two Submit buttons', async () => {
    await walkAndFill(`${JOB}&two=1`);
    expect(await guardSubmit(page)).toMatch(/exactly one Submit application button.*found 2/);
    await expect(adapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
    expect(await flag('__submitted')).toBe(0);
  });

  it('refuses an unexpected filled field', async () => {
    await walkAndFill();
    await page.evaluate(() => {
      const d = (globalThis as any).document;
      const i = d.createElement('input');
      i.type = 'text';
      i.name = 'surprise';
      i.value = 'unapproved';
      d.getElementById('body').appendChild(i);
    });
    expect(await guardSubmit(page)).toMatch(/unexpected pre-filled field.*surprise/);
  });

  it('refuses a wrong host and an unfilled page', async () => {
    await walkAndFill();
    const ctx = fillContexts.get(page)!;
    ctx.hosts = ['jobs.lever.co'];
    ctx.applyUrl = 'https://jobs.lever.co/acme/1/apply';
    expect(await guardSubmit(page)).toMatch(/unexpected page host/);
    expect(await guardSubmit(await context.newPage())).toMatch(/not filled by this adapter/);
  });

  it('enforces the daily in-platform cap (default 5) before the click', async () => {
    await walkAndFill();
    await boardRuntime().store.bump('indeed', { day: DAY, applies: 5 });
    await expect(adapter.submit(page)).rejects.toThrow(/cap reached for indeed \(5\/5\)/);
    expect(await flag('__submitted')).toBe(0);
  });

  it('a CAPTCHA mid-fill returns blocked=captcha', async () => {
    const schema = await adapter.extractForm(job());
    const resume = tempResume();
    const out = await adapter.fill(page, { ...schema, applyUrl: `${JOB}&captcha=3` }, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    expect(out.blocked?.kind).toBe('captcha');
    expect(fillContexts.get(page)).toBeUndefined();
    expect(await flag('__submitted')).toBe(0);
  });
});

describe('indeed apply: wiring', () => {
  it('matches Indeed hosts only', () => {
    expect(adapter.ats).toBe('indeed');
    expect(adapter.matches(JOB)).toBe(true);
    expect(adapter.matches('https://ca.indeed.com/viewjob?jk=1')).toBe(true);
    expect(adapter.matches('https://jobs.lever.co/a/b')).toBe(false);
    expect(INDEED_APPLY_SELECTORS.submitName.test('Submit your application')).toBe(true);
  });
});
