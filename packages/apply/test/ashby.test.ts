import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseProfile, type ResolvedField } from '@career-ops/core';
import { classifyField } from '../src/classify.ts';
import { ashbyAdapter, ashbyApplyUrl, mapAshbyPosting, matchSchoolOption, parseAshbyRef, schoolName, type AshbyPosting } from '../src/ashby.ts';
import { guardSubmit, SubmitGuardError } from '../src/greenhouse.ts';
import { resolveFields, type ResolveContext } from '../src/resolve.ts';

const REC = fileURLToPath(new URL('./fixtures/', import.meta.url));
const FX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const posting = (slug: string) => JSON.parse(readFileSync(join(REC, `ashby-${slug}.json`), 'utf-8')) as AshbyPosting;
const fileUrl = (n: string) => pathToFileURL(join(FX, n)).href;
const ID = 'd270d613-30b8-4fdc-96e0-514993ca7a82';
const APPLY = `https://jobs.ashbyhq.com/vapi/${ID}/application`;

describe('ashby mapAshbyPosting (recorded real ApiJobPosting payloads)', () => {
  it('Vapi: system fields, Phone/Location/File, required Boolean yes/no questions', () => {
    const s = mapAshbyPosting(posting('vapi'), 'https://jobs.ashbyhq.com/vapi/x', APPLY);
    expect(s.ats).toBe('ashby');
    expect(s.source).toBe('api');
    const by = (id: string) => s.fields.find((f) => f.id === id)!;
    expect(by('_systemfield_name')).toMatchObject({ type: 'text', required: true, label: 'Name' });
    expect(by('_systemfield_email')).toMatchObject({ type: 'email', required: true });
    expect(by('_systemfield_resume')).toMatchObject({ type: 'file', required: true });
    expect(by('_systemfield_location')).toMatchObject({ type: 'text', required: true });
    expect(s.fields.find((f) => f.type === 'tel')).toMatchObject({ required: true, label: 'Phone Number' });
    const auth = s.fields.find((f) => /authorized to work in the US/.test(f.label))!;
    expect(auth).toMatchObject({ type: 'radio', required: true });
    expect(auth.options).toEqual([{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }]);
    expect(classifyField(auth).fieldClass).toBe('LEGAL');
    const spons = s.fields.find((f) => /visa sponsorship/.test(f.label))!;
    expect(classifyField(spons).fieldClass).toBe('LEGAL');
    expect(s.fields.filter((f) => /linkedin|github/i.test(f.label)).map((f) => classifyField(f).fieldClass)).toEqual(['SAFE_AUTOFILL', 'SAFE_AUTOFILL']);
    expect(new Set(s.fields.map((f) => f.id)).size).toBe(s.fields.length);
  });

  it('Sierra: ValueSelect options (label+value), LongText, voluntary diversity survey classified DEMOGRAPHIC', () => {
    const s = mapAshbyPosting(posting('sierra'), 'u', APPLY);
    const hear = s.fields.find((f) => /how did you hear/i.test(f.label))!;
    expect(hear).toMatchObject({ type: 'select', required: true });
    expect(hear.options).toHaveLength(8);
    expect(hear.options.every((o) => o.label !== '' && o.value !== '')).toBe(true);
    expect(s.fields.find((f) => f.type === 'textarea')).toBeDefined();
    expect(s.fields.find((f) => f.id === '_systemfield_resume')!.required).toBe(false);
    const age = s.fields.find((f) => /current age/i.test(f.label))!;
    expect(age.options.map((o) => o.label)).toContain('Under 30');
    expect(age.options.find((o) => o.label === 'Under 30')!.value).toBe('age_under_30');
    expect(age.required).toBe(false);
    const survey = s.fields.filter((f) => /self-identification survey/.test(f.label));
    expect(survey.length).toBeGreaterThanOrEqual(3);
    for (const f of survey) expect(classifyField(f).fieldClass).toBe('DEMOGRAPHIC');
    // legal first/last name, preferred name (system field)
    expect(classifyField(s.fields.find((f) => f.label === 'Legal First Name')!).key).toBe('first_name');
  });

  it('ElevenLabs: a "hear about" select followed by a conditional text, links, long-form questions', () => {
    const s = mapAshbyPosting(posting('elevenlabs'), 'u', APPLY);
    expect(s.fields.filter((f) => f.type === 'textarea').length).toBeGreaterThanOrEqual(4);
    expect(s.fields.find((f) => /Github/i.test(f.label))).toMatchObject({ required: true, type: 'text' });
    expect(s.fields.every((f) => f.options.every((o) => typeof o.value === 'string'))).toBe(true);
    expect(s.fields.find((f) => f.id === '_systemfield_location')).toBeUndefined(); // this board's location is a custom Location field
    expect(s.fields.find((f) => f.label === 'Location')).toMatchObject({ type: 'text', required: true });
  });

  it('n8n: MultiValueSelect, optional File, Boolean, many ValueSelects, salary USER_DECISION', () => {
    const s = mapAshbyPosting(posting('n8n'), 'u', APPLY);
    const multi = s.fields.filter((f) => f.type === 'multiselect');
    expect(multi.length).toBeGreaterThanOrEqual(3);
    expect(multi.every((f) => f.options.length >= 1)).toBe(true);
    // the survey's "future contact consent" has an empty title: falls back to humanReadablePath, stays LEGAL (never a survey/decline answer)
    const consent = s.fields.find((f) => f.id === '_systemfield_data_consent_ack')!;
    expect(consent.label).toBe('Future Contact Consent');
    expect(consent.description).toMatch(/contact you about job opportunities/);
    expect(classifyField(consent).fieldClass).toBe('LEGAL');
    const files = s.fields.filter((f) => f.type === 'file');
    expect(files).toHaveLength(2);
    expect(files.find((f) => f.id !== '_systemfield_resume')!.required).toBe(false);
    expect(classifyField(files.find((f) => f.id !== '_systemfield_resume')!).fieldClass).toBe('UNKNOWN'); // unrecognised upload: never auto
    expect(s.fields.filter((f) => f.type === 'select').length).toBeGreaterThanOrEqual(4);
    expect(classifyField(s.fields.find((f) => /expected yearly salary/.test(f.label))!).fieldClass).toBe('USER_DECISION');
    expect(classifyField(s.fields.find((f) => /Notice period/.test(f.label))!).fieldClass).toBe('USER_DECISION');
    // two survey forms were recorded for this posting
    expect(s.fields.length).toBeGreaterThan(18);
  });

  it('edge cases: deactivated fields skipped, archived options dropped, unknown types become text, duplicate paths ignored', () => {
    const p: AshbyPosting = {
      applicationForm: {
        sections: [
          {
            fieldEntries: [
              { field: { path: 'a', title: 'Dead', type: 'String', isDeactivated: true }, isRequired: true },
              { field: { path: 'b', title: 'Pick', type: 'ValueSelect', selectableValues: [{ label: 'One', value: '1' }, { label: 'Old', value: '2', isArchived: true }] }, isRequired: false },
              { field: { path: 'c', title: 'Odd', type: 'SomethingNew' }, isRequired: false, descriptionHtml: '<p>Hello&nbsp;<b>there</b></p>' },
              { field: { path: 'c', title: 'Odd again', type: 'String' }, isRequired: true },
              { field: { path: 'd', title: 'When', type: 'Date' }, isRequired: false },
            ],
          },
        ],
      },
      surveyForms: [],
    };
    const s = mapAshbyPosting(p, 'u', APPLY);
    expect(s.fields.map((f) => f.id)).toEqual(['b', 'c', 'd']);
    expect(s.fields[0]!.options).toEqual([{ label: 'One', value: '1' }]);
    expect(s.fields[1]).toMatchObject({ type: 'text', description: 'Hello there' });
    expect(s.fields[2]!.type).toBe('date');
  });
});

describe('ashby refs and matching', () => {
  it('parseAshbyRef from an applicationUrl alone, ashby_jid links, config + stored id', () => {
    expect(parseAshbyRef(APPLY, {}, 'jsearch:1')).toEqual({ slug: 'vapi', id: ID });
    expect(parseAshbyRef(`https://jobs.ashbyhq.com/vapi/${ID}`, {}, '')).toEqual({ slug: 'vapi', id: ID });
    expect(parseAshbyRef(`https://jobs.ashbyhq.com/vapi?ashby_jid=${ID}`, {}, '')).toEqual({ slug: 'vapi', id: ID });
    expect(parseAshbyRef(`https://careers.vapi.ai/open?ashby_jid=${ID}`, { slug: 'vapi' }, '')).toEqual({ slug: 'vapi', id: ID });
    expect(parseAshbyRef('https://careers.vapi.ai/job/9', { slug: 'vapi' }, ID)).toEqual({ slug: 'vapi', id: ID });
    expect(() => parseAshbyRef('https://careers.vapi.ai/open', {}, ID)).toThrow(/cannot derive Ashby/);
    expect(() => parseAshbyRef('https://jobs.ashbyhq.com/vapi/not-a-uuid', {}, 'x')).toThrow(/cannot derive Ashby/);
    expect(ashbyApplyUrl('v p', ID)).toBe(`https://jobs.ashbyhq.com/v%20p/${ID}/application`);
  });
  it('matches() recognises ashby hosts only', () => {
    expect(ashbyAdapter.matches(APPLY)).toBe(true);
    expect(ashbyAdapter.matches('https://jobs.lever.co/x/1')).toBe(false);
    expect(ashbyAdapter.matches('https://careers.example.com/?ashby_jid=1')).toBe(false);
  });
});

describe('ashby extractForm (GraphQL path)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const job = { url: `https://jobs.ashbyhq.com/vapi/${ID}`, applicationUrl: APPLY, sourceConfig: {}, sourceJobId: 'jsearch:xyz' };
  it('POSTs ApiJobPosting for the slug/id parsed from the applicationUrl and maps the result', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', async (u: string, init: { body: string }) => {
      calls.push({ url: String(u), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ data: { jobPosting: posting('vapi') } }), { status: 200 });
    });
    const s = await ashbyAdapter.extractForm(job);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/jobs\.ashbyhq\.com\/api\/non-user-graphql\?op=ApiJobPosting/);
    expect(calls[0]!.body.variables).toEqual({ organizationHostedJobsPageName: 'vapi', jobPostingId: ID });
    expect(s.applyUrl).toBe(APPLY);
    expect(s.fields.length).toBeGreaterThan(8);
  });
  it('closed posting / GraphQL errors / HTTP errors throw', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: { jobPosting: null } }), { status: 200 }));
    await expect(ashbyAdapter.extractForm(job)).rejects.toThrow(/not found/);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status: 200 }));
    await expect(ashbyAdapter.extractForm(job)).rejects.toThrow(/boom/);
    vi.stubGlobal('fetch', async () => new Response('x', { status: 503 }));
    await expect(ashbyAdapter.extractForm(job)).rejects.toThrow(/503/);
  });
});

// ── fill / submit against the local fixture ─────────────────────────────────

const P = (n: number) => `aaaa1111-0000-0000-0000-00000000000${n}`;
const FIXTURE_POSTING: AshbyPosting = {
  applicationForm: {
    sections: [
      {
        fieldEntries: [
          { field: { path: '_systemfield_name', title: 'Name', type: 'String' }, isRequired: true },
          { field: { path: '_systemfield_email', title: 'Email', type: 'Email' }, isRequired: true },
          { field: { path: P(1), title: 'Phone', type: 'Phone' }, isRequired: false },
          { field: { path: '_systemfield_location', title: 'Location', type: 'Location' }, isRequired: true },
          { field: { path: '_systemfield_resume', title: 'Resume', type: 'File' }, isRequired: true },
          { field: { path: P(2), title: 'LinkedIn', type: 'String' }, isRequired: false },
          { field: { path: P(3), title: 'Are you authorized to work in the US?', type: 'Boolean' }, isRequired: true },
          { field: { path: P(4), title: 'How did you hear about this opportunity?', type: 'ValueSelect', selectableValues: [{ label: 'Company website', value: 'site' }, { label: 'LinkedIn', value: 'li' }] }, isRequired: true },
          { field: { path: P(5), title: 'Which of these have you used?', type: 'MultiValueSelect', selectableValues: [{ label: 'Python', value: 'py' }, { label: 'Go', value: 'go' }] }, isRequired: false },
          { field: { path: P(6), title: 'What is your expected salary?', type: 'String' }, isRequired: false },
          { field: { path: P(7), title: 'Anything else? (Optional)', type: 'LongText' }, isRequired: false },
        ],
      },
    ],
  },
  surveyForms: [
    { sections: [{ fieldEntries: [{ field: { path: 'bbbb2222-0000-0000-0000-000000000001', title: 'What is your gender identity?', type: 'ValueSelect', selectableValues: [{ label: 'Man', value: 'man' }, { label: 'I prefer not to answer', value: 'na' }] }, isRequired: false }] }],
    },
  ],
};

const PROFILE = parseProfile(`
candidate:
  full_name: "Ada Lovelace"
  email: "ada@example.com"
  phone: "+1 (647) 555-0100"
  location: "Markham, ON, Canada"
  linkedin: "https://linkedin.com/in/ada"
`);

describe('ashby fill / verify / submit against the local fixture (Playwright)', () => {
  let browser: Browser;
  let resume: string;
  let dir: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    dir = mkdtempSync(join(tmpdir(), 'ashby-fx-'));
    resume = join(dir, 'resume.pdf');
    writeFileSync(resume, '%PDF-1.4 fixture');
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('formRejected reads the "Your form needs corrections" box (nothing sent); empty without it', async () => {
    const page = await browser.newPage();
    const form = '<button class="ashby-application-form-submit-button">Submit Application</button>';
    await page.setContent(`<div><div>Your form needs corrections</div><ul><li>Missing entry for required field: Are you authorized to work in the country you currently reside in?</li></ul></div>${form}`);
    expect(await ashbyAdapter.formRejected!(page)).toEqual(['Missing entry for required field: Are you authorized to work in the country you currently reside in?']);
    await page.setContent(form);
    expect(await ashbyAdapter.formRejected!(page)).toEqual([]);
    await page.close();
  });

  const schemaFor = (url: string) => mapAshbyPosting(FIXTURE_POSTING, url, url);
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
    const url = fileUrl('ashby-form.html');
    const schema = schemaFor(url);
    const values = [...resolveFields(schema, ctx()).filter((v) => !extra.some((e) => e.fieldId === v.fieldId)), ...extra];
    const out = await ashbyAdapter.fill(page, schema, values, { resumePath: resume });
    return { page, url, schema, values, ...out };
  };

  it('fills text, location combobox (exact entry), file, yes/no, radio group, checkbox group; reads back; never submits', async () => {
    const f = await filled([rvOf(P(4), 'li'), rvOf(P(5), '["py","go"]')]);
    expect(f.blocked).toBeNull();
    const rb = (id: string) => f.results.find((r) => r.fieldId === id)!;
    expect(rb('_systemfield_name')).toMatchObject({ filled: true, readBack: 'Ada Lovelace' });
    expect(rb('_systemfield_email').readBack).toBe('ada@example.com');
    expect(rb(P(1)).readBack).toBe('+1 (647) 555-0100');
    expect(rb('_systemfield_location')).toMatchObject({ filled: true, readBack: 'Markham, ON, Canada' });
    expect(rb('_systemfield_resume')).toMatchObject({ filled: true, readBack: 'resume.pdf' });
    expect(rb(P(2)).readBack).toBe('https://linkedin.com/in/ada');
    expect(rb(P(3))).toMatchObject({ filled: true, readBack: 'Yes' }); // yes/no buttons (standing answer)
    expect(await f.page.locator('[data-option="yes"]').getAttribute('aria-pressed')).toBe('true');
    expect(rb(P(4))).toMatchObject({ filled: true, readBack: 'LinkedIn' }); // radio group, by option label for value "li"
    expect(rb(P(5))).toMatchObject({ filled: true, readBack: '["py","go"]' });
    expect(rb('bbbb2222-0000-0000-0000-000000000001')).toMatchObject({ filled: true, readBack: 'I prefer not to answer' });
    // human-only: salary has no standing answer -> empty
    expect(rb(P(6))).toMatchObject({ filled: false, readBack: null });
    expect(await f.page.locator(`#${P(6)}`).inputValue()).toBe('');
    expect(await f.page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
    expect(f.page.url()).toBe(f.url);
    expect(await guardSubmit(f.page)).toBeNull();
    await f.page.close();
  });

  it('a location with no exact option is cleared and reported, never a first-hit guess', async () => {
    const page = await browser.newPage();
    const url = fileUrl('ashby-form.html');
    const schema = { ...schemaFor(url), fields: schemaFor(url).fields.filter((f) => f.id === '_systemfield_location') };
    const { results } = await ashbyAdapter.fill(page, schema, [rvOf('_systemfield_location', 'Markham, BC, Canada')], { resumePath: resume });
    expect(results[0]).toMatchObject({ filled: false });
    expect(results[0]!.error).toMatch(/no matching location option/);
    expect(await page.locator('[role=combobox]').inputValue()).toBe('');
    await page.close();
  });

  it('M5 path offline: submit() clicks the single submit button; detectOutcome reads the success state; before that it is null', async () => {
    const f = await filled();
    expect(await ashbyAdapter.detectOutcome(f.page)).toBeNull();
    await ashbyAdapter.submit(f.page);
    await f.page.locator('.ashby-application-form-success-container').waitFor();
    const ev = await ashbyAdapter.detectOutcome(f.page);
    expect(ev).not.toBeNull();
    expect(ev!.confirmationText).toMatch(/successfully submitted/i);
    await f.page.close();
  });

  it('detectOutcome: success-looking text while the submit button is still there is NOT evidence; foreign host is not evidence', async () => {
    const file = join(dir, 'still.html');
    writeFileSync(file, `<!doctype html><html><body><p>Your application was successfully submitted.</p><button class="ashby-application-form-submit-button">Submit Application</button></body></html>`);
    const page = await browser.newPage();
    await page.goto(pathToFileURL(file).href);
    expect(await ashbyAdapter.detectOutcome(page)).toBeNull();
    await page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: '<html><body><h1>Your application was successfully submitted.</h1></body></html>' }));
    await page.goto('https://evil.example/x');
    expect(await ashbyAdapter.detectOutcome(page)).toBeNull();
    await page.close();
  });

  it('stops on a visible CAPTCHA instead of filling; an invisible reCAPTCHA iframe does not block', async () => {
    const cap = join(dir, 'cap.html');
    writeFileSync(cap, `<!doctype html><html><head><title>Apply</title></head><body><div data-field-path="_systemfield_name"><input id="_systemfield_name"></div><div class="h-captcha" style="width:300px;height:80px"></div></body></html>`);
    const inv = join(dir, 'inv.html');
    writeFileSync(inv, `<!doctype html><html><head><title>Apply</title></head><body><div id="form"><div data-field-path="_systemfield_name"><input id="_systemfield_name" name="_systemfield_name"></div><button class="ashby-application-form-submit-button">Submit</button></div><iframe title="reCAPTCHA" width="256" height="60" src="about:blank?size=invisible"></iframe></body></html>`);
    const mk = (u: string) => ({ ats: 'ashby' as const, jobUrl: u, applyUrl: u, source: 'api' as const, fetchedAt: new Date().toISOString(), fields: [{ id: '_systemfield_name', label: 'Name', description: null, type: 'text' as const, required: true, options: [], group: null }] });
    const page = await browser.newPage();
    const u1 = pathToFileURL(cap).href;
    const r1 = await ashbyAdapter.fill(page, mk(u1), [rvOf('_systemfield_name', 'Ada')], { resumePath: resume });
    expect(r1.blocked?.kind).toBe('captcha');
    expect(r1.results).toHaveLength(0);
    const u2 = pathToFileURL(inv).href;
    const r2 = await ashbyAdapter.fill(page, mk(u2), [rvOf('_systemfield_name', 'Ada')], { resumePath: resume });
    expect(r2.blocked).toBeNull();
    expect(r2.results[0]).toMatchObject({ filled: true, readBack: 'Ada' });
    await page.close();
  });

  describe('submit guard refusals (nothing is clicked)', () => {
    it('never-filled page', async () => {
      const page = await browser.newPage();
      await page.goto(fileUrl('ashby-form.html'));
      await expect(ashbyAdapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
      await page.close();
    });

    it('wrong host after fill', async () => {
      const f = await filled();
      await f.page.route('https://evil.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<html><body><div id="form"><div data-field-path="_systemfield_name"><input value="Ada"></div><button class="ashby-application-form-submit-button" onclick="window.__clicked=1">Go</button></div></body></html>` }));
      await f.page.goto('https://evil.example/apply');
      await expect(ashbyAdapter.submit(f.page)).rejects.toThrow(/unexpected page host/);
      expect(await f.page.evaluate(() => (globalThis as any).__clicked)).toBeUndefined();
      await f.page.close();
    });

    it('page navigated between fill and click', async () => {
      const f = await filled();
      await f.page.goto(fileUrl('lever-no-thanks.html'));
      expect(await guardSubmit(f.page)).toMatch(/navigated between fill and click/);
      await f.page.close();
    });

    it('two submit buttons on the page', async () => {
      const f = await filled();
      await f.page.evaluate(() => {
        const g = globalThis as any;
        const b = g.document.createElement('button');
        b.className = 'ashby-application-form-submit-button';
        b.textContent = 'Submit Application';
        b.onclick = () => (g.__clicked = 1);
        g.document.getElementById('form').appendChild(b);
      });
      expect(await guardSubmit(f.page)).toMatch(/exactly one submit button/);
      await expect(ashbyAdapter.submit(f.page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await f.page.evaluate(() => (globalThis as any).__clicked)).toBeUndefined();
      await f.page.close();
    });

    it('an unapproved non-empty control (salary was left to the human, someone else typed it)', async () => {
      const f = await filled();
      await f.page.locator(`#${P(6)}`).fill('$999,999');
      expect(await guardSubmit(f.page)).toMatch(/unexpected pre-filled field\(s\).*aaaa1111-0000-0000-0000-000000000006/);
      await expect(ashbyAdapter.submit(f.page)).rejects.toBeInstanceOf(SubmitGuardError);
      expect(await f.page.evaluate(() => (globalThis as any).__submitted)).toBeUndefined();
      await f.page.close();
    });

    it('an unapproved checked radio / checkbox group the package did not choose', async () => {
      const page = await browser.newPage();
      const url = fileUrl('ashby-form.html');
      const out = await ashbyAdapter.fill(page, schemaFor(url), [rvOf('_systemfield_name', 'Ada Lovelace')], { resumePath: resume });
      expect(out.blocked).toBeNull();
      expect(await guardSubmit(page)).toBeNull();
      await page.locator(`[data-field-path="${P(5)}"] .ashby-application-form-input-checkbox-group-option-label`).first().click();
      expect(await guardSubmit(page)).toMatch(/unexpected pre-filled field\(s\)/);
      await page.close();
    });
  });
});

describe('Ashby education history', () => {
  it('types only the school and picks the option naming exactly that school', () => {
    expect(schoolName('Ontario Tech University, Oshawa, ON. Bachelor of Science in Computer Science.')).toBe('Ontario Tech University');
    const opts = ['University of Toronto MississaugaCanadautm.utoronto.ca', 'University of TorontoCanadautoronto.ca', 'University of ManchesterUnited Kingdommanchester.ac.uk'];
    expect(matchSchoolOption(opts, 'University of Toronto')).toBe(1);
    expect(matchSchoolOption(opts, 'Ontario Tech University')).toBe(-1);
    expect(matchSchoolOption(['Ontario Tech University'], 'ontario tech university')).toBe(0);
  });
});
