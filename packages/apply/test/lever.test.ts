import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseProfile, type ResolvedField } from '@career-ops/core';
import { classifyField } from '../src/classify.ts';
import { guardSubmit, SubmitGuardError } from '../src/greenhouse.ts';
import { leverAdapter, leverApplyUrl, parseLeverForm, parseLeverRef, tokenize } from '../src/lever.ts';
import { resolveFields, type ResolveContext } from '../src/resolve.ts';

const REC = fileURLToPath(new URL('./fixtures/', import.meta.url));
const FX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const rec = (n: string) => readFileSync(join(REC, n), 'utf-8');
const fileUrl = (n: string) => pathToFileURL(join(FX, n)).href;
const APPLY = 'https://jobs.lever.co/acme/6ed76ce8-4156-4b60-b120-403538bd66cd/apply';

describe('lever parseLeverForm (recorded real apply pages, GET)', () => {
  it('Spotify: contact fields, links, custom cards, EEO survey radios, consent checkbox', () => {
    const s = parseLeverForm(rec('lever-spotify-apply.html'), 'https://jobs.lever.co/spotify/x', APPLY);
    expect(s.ats).toBe('lever');
    const by = (id: string) => s.fields.find((f) => f.id === id)!;
    expect(by('resume')).toMatchObject({ type: 'file', required: true, label: 'Resume/CV' });
    expect(by('name')).toMatchObject({ type: 'text', required: true, label: 'Full name' });
    expect(by('email')).toMatchObject({ type: 'email', required: true });
    expect(by('phone')).toMatchObject({ type: 'text', required: true });
    expect(by('location')).toMatchObject({ required: true, label: 'Current location' });
    expect(by('org').label).toBe('Current company');
    expect(by('urls[LinkedIn]')).toMatchObject({ required: false, label: 'LinkedIn URL' });
    // hidden plumbing never becomes a field
    for (const hidden of ['accountId', 'origin', 'timezone', 'selectedLocation', 'h-captcha-response', 'resumeStorageId', 'source']) expect(s.fields.map((f) => f.id)).not.toContain(hidden);
    expect(s.fields.some((f) => f.id.endsWith('[baseTemplate]'))).toBe(false);
    // select with options
    expect(by('opportunityLocationId')).toMatchObject({ type: 'select', required: false });
    expect(by('opportunityLocationId').options.map((o) => o.label)).toEqual(['London', 'Stockholm']);
    // radio group with labels and values
    const reloc = s.fields.find((f) => /open to relocating/.test(f.label))!;
    expect(reloc).toMatchObject({ type: 'radio', required: true });
    expect(reloc.options.map((o) => o.value).slice(0, 2)).toEqual(['Yes', 'No']);
    // checkbox group (Lever "multiple-select"): one field with all options; the free-text sibling of the pronouns group is dropped
    const pron = by('pronouns');
    expect(pron.type).toBe('multiselect');
    expect(pron.options.map((o) => o.value)).toContain('Use name only');
    expect(pron.options.map((o) => o.value)).not.toContain('Custom');
    // survey (EEO) radios exist and classify as DEMOGRAPHIC
    const gender = s.fields.filter((f) => f.id.startsWith('surveysResponses[') && /gender/i.test(f.label));
    expect(gender.length).toBeGreaterThan(0);
    for (const g of gender) expect(classifyField(g).fieldClass).toBe('DEMOGRAPHIC');
    // consent checkbox is a single checkbox, label from the enclosing <label>; classified LEGAL (never auto)
    const consent = by('consent[marketing]');
    expect(consent.type).toBe('checkbox');
    expect(consent.label).toMatch(/consent to contact me/i);
    expect(classifyField(consent).fieldClass).toBe('LEGAL');
    // unique ids
    expect(new Set(s.fields.map((f) => f.id)).size).toBe(s.fields.length);
  });

  it('Palantir: required multi-select, 20-option dropdown, legal radios, free-text', () => {
    const s = parseLeverForm(rec('lever-palantir-apply.html'), 'https://jobs.lever.co/palantir/x', APPLY);
    const lang = s.fields.find((f) => /Language Skill/.test(f.label))!;
    expect(lang).toMatchObject({ type: 'multiselect', required: true });
    expect(lang.options.length).toBeGreaterThan(20);
    const hear = s.fields.find((f) => /how you heard/i.test(f.label))!;
    expect(hear).toMatchObject({ type: 'select', required: true });
    const auth = s.fields.find((f) => /legally authorized/i.test(f.label))!;
    expect(auth.type).toBe('radio');
    expect(classifyField(auth).fieldClass).toBe('LEGAL');
    const spons = s.fields.find((f) => /require sponsorship/i.test(f.label))!;
    expect(classifyField(spons).fieldClass).toBe('LEGAL');
    expect(s.fields.filter((f) => f.type === 'textarea').length).toBeGreaterThanOrEqual(2);
    expect(s.fields.find((f) => f.id === 'phone')!.required).toBe(false);
    expect(s.fields.find((f) => f.id === 'urls[LinkedIn]')).toBeDefined();
    expect(s.fields.find((f) => f.id === 'resume')!.type).toBe('file');
  });

  it('edge cases: no form throws; entities decoded; script/comment content ignored; description captured', () => {
    expect(() => parseLeverForm('<html><body>nothing</body></html>', 'https://x.example', APPLY)).toThrow(/application-form/);
    const html = `<html><body><script>var a = "<form id=\\"application-form\\">"</script><form id="application-form"><!-- <input name="ghost"> -->
      <ul><li class="application-question"><div class="application-label">R&amp;D experience &#10033;</div><div class="application-field"><textarea name="comments"></textarea><p class="description">Tell&nbsp;us more</p></div></li>
      <li class="application-question"><label><div class="application-label">Notice (weeks)</div><input name="n" type="number" required></label></li>
      <li class="application-question"><label><div class="application-label">Site</div><input name="u" type="url"></label></li>
      <li class="application-question"><label><div class="application-label">Ph</div><input name="t" type="tel"></label></li>
      <li class="application-question"><div class="application-label">No controls here</div></li></ul>
      <input name="outside-li"><button type="button" data-qa="btn-submit">Go</button></form></body></html>`;
    const s = parseLeverForm(html, 'u', APPLY);
    expect(s.fields.map((f) => f.id)).toEqual(['comments', 'n', 'u', 't']);
    expect(s.fields[0]).toMatchObject({ type: 'textarea', label: 'R&D experience', description: 'Tell us more', required: false });
    expect(s.fields[1]).toMatchObject({ type: 'number', required: true });
    expect(s.fields[2]!.type).toBe('url');
    expect(s.fields[3]!.type).toBe('tel');
  });

  it('tokenize keeps > inside quoted attributes', () => {
    const t = tokenize(`<input pattern="a>b" name='x y'>`);
    expect(t[0]).toMatchObject({ k: 'open', name: 'input', attrs: { pattern: 'a>b', name: 'x y' } });
  });
});

describe('lever refs and matching', () => {
  const id = '6ed76ce8-4156-4b60-b120-403538bd66cd';
  it('parseLeverRef from an applicationUrl alone, and with config / stored id', () => {
    expect(parseLeverRef(`https://jobs.lever.co/palantir/${id}/apply`, {}, 'jsearch:abc')).toEqual({ slug: 'palantir', id, host: 'jobs.lever.co' });
    expect(parseLeverRef(`https://jobs.lever.co/palantir/${id}?lever-source=x`, {}, '')).toEqual({ slug: 'palantir', id, host: 'jobs.lever.co' });
    expect(parseLeverRef(`https://jobs.eu.lever.co/acme/${id}`, {}, '').host).toBe('jobs.eu.lever.co');
    expect(parseLeverRef(`https://careers.example.com/job/1`, { slug: 'acme', region: 'eu' }, id)).toEqual({ slug: 'acme', id, host: 'jobs.eu.lever.co' });
    expect(parseLeverRef(`https://api.lever.co/v0/postings/acme/${id}`, {}, '')).toMatchObject({ slug: 'acme', id });
    expect(() => parseLeverRef('https://careers.example.com/job/1', {}, 'nope')).toThrow(/cannot derive Lever/);
    expect(leverApplyUrl({ slug: 'a b', id, host: 'jobs.lever.co' })).toBe(`https://jobs.lever.co/a%20b/${id}/apply`);
  });
  it('matches() recognises lever hosts only', () => {
    expect(leverAdapter.matches(`https://jobs.lever.co/x/${id}`)).toBe(true);
    expect(leverAdapter.matches(`https://jobs.eu.lever.co/x/${id}/apply`)).toBe(true);
    expect(leverAdapter.matches('https://jobs.ashbyhq.com/x/1')).toBe(false);
    expect(leverAdapter.matches('https://job-boards.greenhouse.io/x/jobs/1')).toBe(false);
  });
});

describe('lever extractForm (fetch path)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const id = '2193db3f-77c5-43b8-b030-8f92c9882bf1';
  it('GETs the apply page and parses it, from applicationUrl alone', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      calls.push(String(u));
      return new Response(rec('lever-spotify-apply.html'), { status: 200 });
    });
    const s = await leverAdapter.extractForm({ url: `https://jobs.lever.co/spotify/${id}`, applicationUrl: `https://jobs.lever.co/spotify/${id}/apply`, sourceConfig: {}, sourceJobId: 'jsearch:xyz' });
    expect(calls).toEqual([`https://jobs.lever.co/spotify/${id}/apply`]);
    expect(s.applyUrl).toBe(`https://jobs.lever.co/spotify/${id}/apply`);
    expect(s.source).toBe('html');
    expect(s.fields.length).toBeGreaterThan(15);
  });
  it('a 404 means the posting is closed', async () => {
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 404 }));
    await expect(leverAdapter.extractForm({ url: `https://jobs.lever.co/spotify/${id}`, applicationUrl: null, sourceConfig: {}, sourceJobId: id })).rejects.toThrow(/not found/);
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

describe('lever fill / verify / submit against the local fixture (Playwright)', () => {
  let browser: Browser;
  let resume: string;
  let dir: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    dir = mkdtempSync(join(tmpdir(), 'lever-fx-'));
    resume = join(dir, 'resume.pdf');
    writeFileSync(resume, '%PDF-1.4 fixture');
  });
  afterAll(async () => {
    await browser?.close();
  });

  const schemaFor = (url: string) => parseLeverForm(readFileSync(join(FX, 'lever-form.html'), 'utf-8'), url, url);
  const ctx = (): ResolveContext => ({
    profile: PROFILE as Record<string, unknown>,
    cvText: '',
    digestText: '',
    standingAnswers: new Map([
      ['work_authorization_us', { answer: 'Yes', fieldClass: 'LEGAL' }],
      ['demographic_policy', { answer: 'decline', fieldClass: 'DEMOGRAPHIC' }],
    ]),
    resumePath: resume,
  });
  const rvOf = (fieldId: string, value: string): ResolvedField => ({ fieldId, fieldClass: 'SAFE_AUTOFILL', value, valueSource: 'profile', citation: null, confidence: 1, needsHuman: false, suggestion: null, reason: 't' });
  const filled = async (extra: ResolvedField[] = []) => {
    const page = await browser.newPage();
    const url = fileUrl('lever-form.html');
    const schema = schemaFor(url);
    const values = [...resolveFields(schema, ctx()).filter((v) => !extra.some((e) => e.fieldId === v.fieldId)), ...extra];
    const out = await leverAdapter.fill(page, schema, values, { resumePath: resume });
    return { page, url, schema, values, ...out };
  };

  it('fixture schema classes: resume file, full name, legal radio, demographic survey, consent', () => {
    const s = schemaFor(fileUrl('lever-form.html'));
    const cls = (id: string) => classifyField(s.fields.find((f) => f.id === id)!).fieldClass;
    expect(cls('resume')).toBe('FILE_UPLOAD');
    expect(cls('name')).toBe('SAFE_AUTOFILL');
    expect(cls('cards[aaa][field0]')).toBe('LEGAL');
    expect(cls('cards[aaa][field1]')).toBe('USER_DECISION');
    expect(cls('surveysResponses[s1][responses][field0]')).toBe('DEMOGRAPHIC');
    expect(cls('consent[marketing]')).toBe('LEGAL');
  });

  it('fills, reads back, wipes resume-parser autofill, leaves human fields empty, and NEVER submits', async () => {
    const f = await filled([rvOf('cards[aaa][field2]', 'LinkedIn'), rvOf('cards[aaa][field3]', '["Python","Go"]')]);
    expect(f.blocked).toBeNull();
    const rb = (id: string) => f.results.find((r) => r.fieldId === id)!;
    expect(rb('name')).toMatchObject({ filled: true, readBack: 'Ada Lovelace' });
    expect(rb('email').readBack).toBe('ada@example.com');
    expect(rb('phone').readBack).toBe('+1 (647) 555-0100');
    expect(rb('resume')).toMatchObject({ filled: true, readBack: 'resume.pdf' });
    expect(rb('location')).toMatchObject({ filled: true, readBack: 'Markham, ON, Canada' }); // exact dropdown entry, not the first hit
    expect(await f.page.locator('[name=selectedLocation]').inputValue()).toContain('Markham, ON, Canada');
    expect(rb('urls[LinkedIn]').readBack).toBe('https://linkedin.com/in/ada');
    expect(rb('cards[aaa][field0]')).toMatchObject({ filled: true, readBack: 'Yes' }); // radio, standing answer
    expect(rb('cards[aaa][field2]')).toMatchObject({ filled: true, readBack: 'LinkedIn' }); // select
    expect(rb('cards[aaa][field3]')).toMatchObject({ filled: true, readBack: '["Python","Go"]' }); // checkbox group
    expect(rb('surveysResponses[s1][responses][field0]')).toMatchObject({ filled: true, readBack: 'Prefer not to disclose' });
    // human-only / no value: left empty
    expect(rb('cards[aaa][field1]')).toMatchObject({ filled: false, readBack: null }); // salary
    expect(rb('consent[marketing]')).toMatchObject({ filled: false });
    expect(await f.page.locator('[name="consent[marketing]"][type=checkbox]').isChecked()).toBe(false);
    // the fixture's "resume parser" filled org + GitHub after upload: they are not in the package, so they were cleared
    expect(await f.page.locator('[name=org]').inputValue()).toBe('');
    expect(await f.page.locator('[name="urls[GitHub]"]').inputValue()).toBe('');
    expect(await f.page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
    expect(f.page.url()).toBe(f.url);
    expect(await guardSubmit(f.page)).toBeNull();
    await f.page.close();
  });

  it('a location with no matching dropdown entry keeps the typed text (never clicks the first hit)', async () => {
    const page = await browser.newPage();
    const url = fileUrl('lever-form.html');
    const schema = { ...schemaFor(url), fields: schemaFor(url).fields.filter((f) => f.id === 'location') };
    const { results } = await leverAdapter.fill(page, schema, [rvOf('location', 'Markham, BC, Canada')], { resumePath: resume });
    expect(results[0]).toMatchObject({ filled: true, readBack: 'Markham, BC, Canada' });
    expect(await page.locator('[name=selectedLocation]').inputValue()).toBe('');
    await page.close();
  });

  it('M5 path offline: submit() clicks the one visible submit button, detectOutcome sees the thanks page; unsubmitted form gives null', async () => {
    const f = await filled([rvOf('org', 'Acme Corp')]); // Current company is required: native validation would block the GET otherwise
    expect(await leverAdapter.detectOutcome(f.page)).toBeNull();
    await leverAdapter.submit(f.page);
    await f.page.waitForURL(/lever-thanks/);
    const ev = await leverAdapter.detectOutcome(f.page);
    expect(ev).not.toBeNull();
    expect(ev!.confirmationText).toMatch(/application submitted/i);
    expect(ev!.finalUrl).toMatch(/lever-thanks/);
    await f.page.close();
  });

  it('detectOutcome: confirmation-looking text while the application form is still there is NOT evidence', async () => {
    const file = join(dir, 'still-form.html');
    writeFileSync(file, `<!doctype html><html><body><p>Thank you for applying to jobs like this one!</p><form id="application-form"><input name="name"></form></body></html>`);
    const page = await browser.newPage();
    await page.goto(pathToFileURL(file).href);
    expect(await leverAdapter.detectOutcome(page)).toBeNull();
    await page.close();
  });

  it('detectOutcome: a foreign host is never evidence', async () => {
    const page = await browser.newPage();
    await page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: '<html><body><h1>Application submitted!</h1></body></html>' }));
    await page.goto('https://evil.example/thanks');
    expect(await leverAdapter.detectOutcome(page)).toBeNull();
    await page.close();
  });

  it('stops on a visible CAPTCHA instead of filling', async () => {
    const file = join(dir, 'captcha.html');
    writeFileSync(file, `<!doctype html><html><head><title>Apply</title></head><body><form id="application-form"><input name="name"><div class="h-captcha" style="width:300px;height:80px"></div></form></body></html>`);
    const page = await browser.newPage();
    const url = pathToFileURL(file).href;
    const schema = { ats: 'lever' as const, jobUrl: url, applyUrl: url, source: 'html' as const, fetchedAt: new Date().toISOString(), fields: [{ id: 'name', label: 'Full name', description: null, type: 'text' as const, required: true, options: [], group: null }] };
    const { results, blocked } = await leverAdapter.fill(page, schema, [rvOf('name', 'Ada')], { resumePath: resume });
    expect(blocked?.kind).toBe('captcha');
    expect(results).toHaveLength(0);
    expect(await page.locator('[name=name]').inputValue()).toBe('');
    await page.close();
  });

  describe('submit guard refusals (nothing is clicked)', () => {
    it('never-filled page', async () => {
      const page = await browser.newPage();
      await page.goto(fileUrl('lever-form.html'));
      await expect(leverAdapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
      await page.close();
    });

    it('wrong host after fill', async () => {
      const f = await filled();
      await f.page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<html><body><form id="application-form"><input name="name" value="Ada"><button data-qa="btn-submit" type="submit" onclick="window.__clicked=1">Go</button></form></body></html>` }));
      await f.page.goto('https://evil.example/apply');
      await expect(leverAdapter.submit(f.page)).rejects.toThrow(/unexpected page host/);
      expect(await f.page.evaluate(() => (globalThis as any).__clicked)).toBeUndefined();
      await f.page.close();
    });

    it('page navigated between fill and click', async () => {
      const f = await filled();
      await f.page.goto(fileUrl('lever-no-thanks.html'));
      expect(await guardSubmit(f.page)).toMatch(/navigated between fill and click/);
      await f.page.close();
    });

    it('a second visible submit button in the form', async () => {
      const f = await filled();
      await f.page.evaluate(() => {
        const g = globalThis as any;
        const b = g.document.createElement('button');
        b.type = 'submit';
        b.textContent = 'Apply (extra)';
        b.onclick = () => (g.__clicked = 1);
        g.document.getElementById('application-form').appendChild(b);
      });
      expect(await guardSubmit(f.page)).toMatch(/exactly one submit button/);
      await expect(leverAdapter.submit(f.page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await f.page.evaluate(() => (globalThis as any).__clicked)).toBeUndefined();
      await f.page.close();
    });

    it('two [data-qa=btn-submit] buttons', async () => {
      const f = await filled();
      await f.page.evaluate(() => {
        const g = globalThis as any;
        const b = g.document.createElement('button');
        b.type = 'button';
        b.setAttribute('data-qa', 'btn-submit');
        b.textContent = 'Submit again';
        g.document.getElementById('application-form').appendChild(b);
      });
      expect(await guardSubmit(f.page)).toMatch(/exactly one submit button/);
      await f.page.close();
    });

    it('an unapproved non-empty control (something other than the approved package filled it)', async () => {
      const f = await filled();
      await f.page.locator('[name=org]').fill('Sneaky Corp');
      expect(await guardSubmit(f.page)).toMatch(/unexpected pre-filled field\(s\).*org/);
      await expect(leverAdapter.submit(f.page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await f.page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
      await f.page.close();
    });

    it('an unapproved checked radio the package did not choose', async () => {
      const page = await browser.newPage();
      const url = fileUrl('lever-form.html');
      const schema = schemaFor(url);
      const out = await leverAdapter.fill(page, schema, [rvOf('name', 'Ada Lovelace')], { resumePath: resume });
      expect(out.blocked).toBeNull();
      expect(await guardSubmit(page)).toBeNull();
      await page.locator('[name="cards[aaa][field0]"][value="Yes"]').check();
      expect(await guardSubmit(page)).toMatch(/unexpected pre-filled field.*cards\[aaa\]\[field0\]/);
      await page.close();
    });
  });
});
