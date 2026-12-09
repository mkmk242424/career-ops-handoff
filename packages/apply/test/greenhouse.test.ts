import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProfile } from '@career-ops/core';
import { detectBlock, enterSecurityCode, formAnchorId, greenhouseAdapter, greenhouseApplyUrl, guardSubmit, hostAllowed, mapGreenhouseJob, matchLocationOption, stripControl, SubmitGuardError, type GhJob } from '../src/greenhouse.ts';
import { resolveFields, type ResolveContext } from '../src/resolve.ts';

const FX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const json = (n: string) => JSON.parse(readFileSync(join(FX, n), 'utf-8')) as GhJob;
const fileUrl = (n: string) => pathToFileURL(join(FX, n)).href;

describe('greenhouse extractForm mapping (recorded real API JSON)', () => {
  it('waits for a field that is always rendered, never the "Enter manually" textarea', () => {
    expect(formAnchorId([{ id: 'cover_letter_text', type: 'textarea' }, { id: 'cover_letter', type: 'file' }, { id: 'first_name', type: 'text' }])).toBe('first_name');
    expect(formAnchorId([{ id: 'resume_text', type: 'textarea' }, { id: 'question_1', type: 'text' }])).toBe('question_1');
  });
  it('adds the hosted form School / Degree boxes when the job asks for education', () => {
    const s = mapGreenhouseJob({ questions: [], education: 'education_required' } as GhJob, 'u', 'https://job-boards.greenhouse.io/stripe/jobs/1');
    expect(s.fields.map((f) => `${f.id}:${f.type}:${f.required}`)).toEqual(['school--0:select:true', 'degree--0:select:true']);
    expect(s.fields[1]!.options.map((o) => o.label)).toContain("Bachelor's Degree");
    expect(mapGreenhouseJob({ questions: [], education: 'education_hidden' } as GhJob, 'u', 'a').fields).toEqual([]);
  });
  it('maps the PolyAI job: ids = API names, hidden lat/long skipped, groups set', () => {
    const s = mapGreenhouseJob(json('greenhouse-api-polyai-4965884101.json'), 'u', 'https://job-boards.eu.greenhouse.io/polyai/jobs/4965884101');
    const ids = s.fields.map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(['first_name', 'last_name', 'email', 'phone', 'resume', 'resume_text', 'cover_letter', 'cover_letter_text', 'question_9577455101', 'location']));
    expect(ids).not.toContain('latitude');
    expect(ids).not.toContain('longitude');
    const resume = s.fields.find((f) => f.id === 'resume')!;
    expect(resume).toMatchObject({ type: 'file', required: true, group: 'resume' });
    expect(s.fields.find((f) => f.id === 'resume_text')).toMatchObject({ type: 'textarea', group: 'resume' });
    const auth = s.fields.find((f) => f.id === 'question_9577454101')!;
    expect(auth.type).toBe('select');
    expect(auth.options.map((o) => o.label)).toEqual(['Yes', 'No']);
    expect(s.fields.find((f) => f.id === 'email')!.type).toBe('email');
  });

  it('maps the Anthropic job selects and optional fields', () => {
    const s = mapGreenhouseJob(json('greenhouse-api-anthropic-5390799008.json'), 'u', 'https://job-boards.greenhouse.io/anthropic/jobs/5390799008');
    expect(s.fields.filter((f) => f.type === 'select').length).toBeGreaterThanOrEqual(8);
    expect(s.fields.find((f) => f.id === 'phone')!.required).toBe(false);
    expect(s.fields.every((f) => f.options.every((o) => typeof o.value === 'string'))).toBe(true);
  });

  it('matches() recognises greenhouse hosts only', () => {
    expect(greenhouseAdapter.matches('https://job-boards.greenhouse.io/anthropic/jobs/1')).toBe(true);
    expect(greenhouseAdapter.matches('https://jobs.lever.co/x/1')).toBe(false);
  });
});

const PROFILE = parseProfile(`
candidate:
  full_name: "Ada Lovelace"
  email: "ada@example.com"
  phone: "+1 (647) 555-0100"
  location: "Markham, ON, Canada"
  linkedin: "https://linkedin.com/in/ada"
`);

describe('greenhouse fill against the local fixture (Playwright)', () => {
  let browser: Browser;
  let resume: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    const dir = mkdtempSync(join(tmpdir(), 'gh-fx-'));
    resume = join(dir, 'resume.pdf');
    writeFileSync(resume, '%PDF-1.4 fixture');
  });
  afterAll(async () => {
    await browser?.close();
  });

  const schemaFor = (url: string) => mapGreenhouseJob(json('greenhouse-form-api.json'), url, url);
  const ctx = (): ResolveContext => ({
    profile: PROFILE as Record<string, unknown>,
    cvText: '',
    digestText: '',
    standingAnswers: new Map([
      ['work_authorization_us', { answer: 'Yes', fieldClass: 'LEGAL' }],
      ['are you open to relocation', { answer: 'No', fieldClass: 'USER_DECISION' }],
      ['demographic_policy', { answer: 'decline', fieldClass: 'DEMOGRAPHIC' }],
    ]),
    resumePath: resume,
  });

  it('fills, reads back, leaves human fields empty, and NEVER submits', async () => {
    const page = await browser.newPage();
    const url = fileUrl('greenhouse-form.html');
    const schema = schemaFor(url);
    const values = resolveFields(schema, ctx());
    const { results, blocked } = await greenhouseAdapter.fill(page, schema, values, { resumePath: resume });
    expect(blocked).toBeNull();
    const rb = (id: string) => results.find((r) => r.fieldId === id)!;
    expect(rb('first_name')).toMatchObject({ filled: true, readBack: 'Ada' });
    expect(rb('last_name').readBack).toBe('Lovelace');
    expect(rb('email').readBack).toBe('ada@example.com');
    expect(rb('phone').readBack).toBe('+1 (647) 555-0100');
    expect(rb('resume')).toMatchObject({ filled: true, readBack: 'resume.pdf' });
    expect(rb('question_3')).toMatchObject({ filled: true, readBack: 'Yes' }); // react-like combobox
    expect(rb('question_4')).toMatchObject({ filled: true, readBack: 'No' }); // native select
    expect(rb('question_5')).toMatchObject({ filled: true, readBack: 'Decline To Self Identify' });
    expect(rb('location').readBack).toBe('Markham, ON, Canada');
    // salary has no standing answer: left empty
    expect(rb('question_2')).toMatchObject({ filled: false, readBack: null });
    expect(await page.locator('#question_2').inputValue()).toBe('');
    // submit never clicked
    expect(await page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
    expect(page.url()).toBe(url);
    await page.close();
  });

  it('treats the emailed security-code prompt as a human check', async () => {
    const page = await browser.newPage();
    await page.goto(fileUrl('greenhouse-security-code.html'));
    expect(await detectBlock(page)).toEqual({ kind: 'captcha', detail: 'emailed security code to confirm a human is applying' });
    await page.close();
  });

  it('types a code the candidate pasted into the 8 security-code boxes and re-submits', async () => {
    const page = await browser.newPage();
    await page.goto(fileUrl('greenhouse-security-code-boxes.html'));
    expect(await enterSecurityCode(page, ' AB12 CD34 ')).toBe(true);
    await page.waitForSelector('text=Thank you for applying');
    await page.goto(fileUrl('greenhouse-captcha.html'));
    expect(await enterSecurityCode(page, 'AB12CD34')).toBe(false); // no code boxes on the page
    await page.close();
  });

  it('stops on a visible CAPTCHA instead of filling', async () => {
    const page = await browser.newPage();
    const url = fileUrl('greenhouse-captcha.html');
    const schema = { ...schemaFor(url), fields: schemaFor(url).fields.slice(0, 1) };
    const { results, blocked } = await greenhouseAdapter.fill(page, schema, resolveFields(schema, ctx()), { resumePath: resume });
    expect(blocked?.kind).toBe('captcha');
    expect(results).toHaveLength(0);
    expect(await page.locator('#first_name').inputValue()).toBe('');
    await page.close();
  });

  it('M5 path offline: submit() on the fixture is detected by detectOutcome()', async () => {
    const page = await browser.newPage();
    const url = fileUrl('greenhouse-form.html');
    const schema = schemaFor(url);
    await greenhouseAdapter.fill(page, schema, resolveFields(schema, ctx()), { resumePath: resume });
    expect(await greenhouseAdapter.detectOutcome(page)).toBeNull(); // not submitted yet
    await greenhouseAdapter.submit(page);
    await page.waitForURL(/greenhouse-confirmation/);
    const ev = await greenhouseAdapter.detectOutcome(page);
    expect(ev).not.toBeNull();
    expect(ev!.confirmationText).toMatch(/thank you for applying/i);
    expect(ev!.referenceNumber).toBe('GH-FIXTURE-1234');
    await page.close();
  });
});

describe('greenhouse location autocomplete + late challenge', () => {
  let browser: Browser;
  let dir: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    dir = mkdtempSync(join(tmpdir(), 'gh-loc-'));
  });
  afterAll(async () => {
    await browser?.close();
  });

  const page$ = (options: string[], extra = '') => {
    const file = join(dir, `loc-${Math.random().toString(36).slice(2)}.html`);
    writeFileSync(
      file,
      `<!doctype html><html><head><title>Apply</title></head><body>
<input type="text" id="first_name"><input type="text" id="location" role="combobox" aria-controls="lb">
<ul id="lb" role="listbox">${options.map((o) => `<li role="option">${o}</li>`).join('')}</ul>
<script>document.querySelectorAll('[role=option]').forEach(function(o){o.addEventListener('click',function(){document.getElementById('location').value=o.textContent;});});${extra}</script>
</body></html>`,
    );
    return pathToFileURL(file).href;
  };
  const fieldsFor = (url: string, ids: string[]) => {
    const s = mapGreenhouseJob(json('greenhouse-form-api.json'), url, url);
    return { ...s, fields: s.fields.filter((f) => ids.includes(f.id)) };
  };
  const run = async (url: string, ids: string[]) => {
    const page = await browser.newPage();
    const schema = fieldsFor(url, ids);
    const c: ResolveContext = { profile: PROFILE as Record<string, unknown>, cvText: '', digestText: '', standingAnswers: new Map(), resumePath: null };
    const out = await greenhouseAdapter.fill(page, schema, resolveFields(schema, c), { resumePath: '' });
    const loc = await page.locator('#location').inputValue();
    await page.close();
    return { ...out, loc };
  };

  it('matchLocationOption: exact or same city+region (abbreviations expanded)', () => {
    expect(matchLocationOption(['Markham, Ontario, Canada', 'MARKHAM, ON, CANADA'], 'Markham, ON, Canada')).toBe(1);
    expect(matchLocationOption(['Markham, ON, CA'], 'Markham, ON, Canada')).toBe(0);
    expect(matchLocationOption(['Markham, Ontario, Canada', 'Toronto, ON, Canada'], 'Markham, ON, Canada')).toBe(0);
    expect(matchLocationOption(['Markhamville, ON, Canada'], 'Markham, ON')).toBe(-1);
  });

  it('selects the exact matching option', async () => {
    const r = await run(page$(['Markham, Ontario, Canada', 'Markham, ON, Canada']), ['location']);
    expect(r.results[0]).toMatchObject({ fieldId: 'location', filled: true, readBack: 'Markham, ON, Canada' });
    expect(r.loc).toBe('Markham, ON, Canada');
  });

  it('does NOT click the first option when nothing matches: field cleared, error reported', async () => {
    const r = await run(page$(['Toronto, ON, Canada', 'Ontario, Canada']), ['location']);
    expect(r.results[0]).toMatchObject({ fieldId: 'location', filled: false });
    expect(r.results[0]!.error).toMatch(/no matching location option/);
    expect(r.loc).toBe('');
  });

  it('reports blocked when a CAPTCHA appears during the fill loop', async () => {
    const extra = `document.getElementById('first_name').addEventListener('input',function(){var d=document.createElement('div');d.className='h-captcha';d.style.cssText='width:300px;height:80px;display:block';document.body.appendChild(d);});`;
    const r = await run(page$(['Markham, ON, Canada'], extra), ['first_name', 'location']);
    expect(r.blocked?.kind).toBe('captcha');
  });
});

describe('submit-time safety (F2 host/navigation, F7 control characters)', () => {
  let browser: Browser;
  let dir: string;
  let resume: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    dir = mkdtempSync(join(tmpdir(), 'gh-guard-'));
    resume = join(dir, 'resume.pdf');
    writeFileSync(resume, '%PDF-1.4 fixture');
  });
  afterAll(async () => {
    await browser?.close();
  });

  const values = (ids: Array<[string, string]>) =>
    ids.map(([fieldId, value]) => ({ fieldId, fieldClass: 'SAFE_AUTOFILL', value, valueSource: null, citation: null, confidence: 1, needsHuman: false, suggestion: null, reason: 't' }) as never);
  const textField = (id: string) => ({ id, label: id, description: null, type: 'text' as const, required: false, options: [], group: null });

  it('stripControl removes every C0 character (keeping newlines only when asked)', () => {
    expect(stripControl('Ye\ns\r\t\u0000\u001b!')).toBe('Yes!');
    expect(stripControl('a\nb\tc', true)).toBe('a\nbc');
  });

  it('hostAllowed: greenhouse application hosts or exactly the approved host', () => {
    const approved = 'https://careers.acme.example/apply/1';
    expect(hostAllowed('https://job-boards.greenhouse.io/x/jobs/1', approved)).toBe(true);
    expect(hostAllowed('https://job-boards.eu.greenhouse.io/x/jobs/1', approved)).toBe(true);
    expect(hostAllowed('https://boards.greenhouse.io/x/jobs/1', approved)).toBe(true);
    expect(hostAllowed('https://careers.acme.example/other', approved)).toBe(true);
    expect(hostAllowed('https://evil.example/apply/1', approved)).toBe(false);
    expect(hostAllowed('https://careers.acme.example.evil.example/', approved)).toBe(false);
    expect(hostAllowed('not a url', approved)).toBe(false);
  });

  it('submit() refuses a page that was never filled by the adapter', async () => {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(join(FX, 'greenhouse-form.html')).href);
    await expect(greenhouseAdapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
    expect(await page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
    await page.close();
  });

  it('a page that redirects to a foreign host during load is blocked before any field is touched', async () => {
    const page = await browser.newPage();
    await page.route('https://jobs.acme.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<html><script>location.replace('https://evil.example/apply')</script></html>` }));
    await page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<html><body><form><input id="first_name"><button type="submit">Go</button></form></body></html>` }));
    const url = 'https://jobs.acme.example/apply';
    const schema = { ats: 'greenhouse' as const, jobUrl: url, applyUrl: url, source: 'api' as const, fetchedAt: new Date().toISOString(), fields: [textField('first_name')] };
    const { results, blocked } = await greenhouseAdapter.fill(page, schema, values([['first_name', 'Ada']]), { resumePath: resume });
    expect(blocked).toMatchObject({ kind: 'unsupported' });
    expect(blocked!.detail).toMatch(/unexpected page host: evil\.example/);
    expect(results).toHaveLength(0);
    expect(await page.locator('#first_name').inputValue()).toBe('');
    await page.close();
  });

  it('page moves to a foreign host or a different path after fill → submit() throws before clicking', async () => {
    const page = await browser.newPage();
    const url = pathToFileURL(join(FX, 'greenhouse-form.html')).href;
    const schema = { ats: 'greenhouse' as const, jobUrl: url, applyUrl: url, source: 'api' as const, fetchedAt: new Date().toISOString(), fields: [textField('first_name'), textField('last_name')] };
    const fill = await greenhouseAdapter.fill(page, schema, values([['first_name', 'Ada'], ['last_name', 'Lovelace']]), { resumePath: resume });
    expect(fill.blocked).toBeNull();
    expect(await guardSubmit(page)).toBeNull();

    // different file on the approved host → "navigated"
    await page.goto(pathToFileURL(join(FX, 'submit-form.html')).href);
    expect(await guardSubmit(page)).toMatch(/navigated between fill and click/);

    // foreign host
    await page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<html><body><form><input id="first_name" value="Ada"><button type="submit" onclick="window.__clicked=1">Go</button></form></body></html>` }));
    await page.goto('https://evil.example/apply');
    await expect(greenhouseAdapter.submit(page)).rejects.toThrow(/unexpected page host/);
    expect(await page.evaluate(() => (globalThis as any).__clicked)).toBeUndefined();
    await page.close();
  });

  it('F7: a newline/tab/CR in an API-provided option label is never typed into a combobox (no Enter pressed)', async () => {
    const file = join(dir, 'combo.html');
    writeFileSync(
      file,
      `<!doctype html><html><head><title>Apply</title></head><body><form>
<input type="text" id="q" role="combobox" aria-controls="lb" autocomplete="off">
<ul id="lb" role="listbox"><li role="option">Yes</li><li role="option">No</li></ul></form>
<script>window.__keys=[];var q=document.getElementById('q');q.addEventListener('keydown',function(e){window.__keys.push(e.key);});
document.querySelectorAll('[role=option]').forEach(function(o){o.addEventListener('click',function(){q.value=o.textContent;});});</script></body></html>`,
    );
    const url = pathToFileURL(file).href;
    const page = await browser.newPage();
    const schema = { ats: 'greenhouse' as const, jobUrl: url, applyUrl: url, source: 'api' as const, fetchedAt: new Date().toISOString(), fields: [{ id: 'q', label: 'q', description: null, type: 'select' as const, required: false, options: [{ label: 'Yes\n\r\t', value: '1' }], group: null }] };
    const { results } = await greenhouseAdapter.fill(page, schema, values([['q', '1']]), { resumePath: resume });
    expect(results[0]).toMatchObject({ fieldId: 'q', filled: true });
    const keys = (await page.evaluate(() => (globalThis as any).__keys)) as string[];
    expect(keys).toEqual(['Y', 'e', 's']);
    await page.close();
  });
});

describe('greenhouseApplyUrl (never fill/submit on a third-party domain)', () => {
  it('keeps Greenhouse-hosted posting URLs', () => {
    const u = 'https://job-boards.greenhouse.io/anthropic/jobs/5390799008';
    expect(greenhouseApplyUrl('anthropic', '5390799008', u)).toBe(u);
  });
  it('uses the Greenhouse embed form for boards hosted on a company site', () => {
    expect(greenhouseApplyUrl('n26', '8239610', 'https://n26.com/en-eu/careers/positions/8239610?gh_jid=8239610')).toBe(
      'https://job-boards.greenhouse.io/embed/job_app?for=n26&token=8239610',
    );
  });
  it('falls back to the embed form when absolute_url is missing or invalid', () => {
    expect(greenhouseApplyUrl('acme', 1, null)).toBe('https://job-boards.greenhouse.io/embed/job_app?for=acme&token=1');
    expect(greenhouseApplyUrl('acme', 1, 'not a url')).toBe('https://job-boards.greenhouse.io/embed/job_app?for=acme&token=1');
  });
  it('the embed URL passes the strict host check', () => {
    const url = greenhouseApplyUrl('n26', '8239610', 'https://n26.com/x');
    expect(hostAllowed(url, url)).toBe(true);
    expect(hostAllowed('https://n26.com/en-eu/careers', url)).toBe(false);
  });
});
