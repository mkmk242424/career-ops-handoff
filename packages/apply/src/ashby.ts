import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectAts } from '@career-ops/core';
import { detectBlock, fillContexts, hostAllowed, matchLocationOption, normText, pathKey, stripControl, SubmitGuardError, verifySubmittable } from './greenhouse.ts';

// Ashby application adapter. The application page (https://jobs.ashbyhq.com/<slug>/<id>/application) is a React
// app with no <form>. Its form definition is served by the same non-user GraphQL query the page itself calls
// (ApiJobPosting: applicationForm + surveyForms), which is public and needs no browser. Field ids are the Ashby
// field `path` (`_systemfield_name`, `_systemfield_email`, `_systemfield_resume`, `_systemfield_location`, or a UUID);
// every control lives inside a `[data-field-path="<path>"]` wrapper. fill() NEVER touches the submit button.

export const ASHBY_APPLY_HOSTS: readonly string[] = ['jobs.ashbyhq.com'];
const GRAPHQL = 'https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting';

const QUERY = `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
  jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
    id title
    applicationForm { id sections { title descriptionHtml fieldEntries { id field isRequired descriptionHtml } } }
    surveyForms { id sections { title fieldEntries { id field isRequired descriptionHtml } } }
  }
}`;

interface AshbyFieldDef {
  path: string;
  title?: string;
  humanReadablePath?: string;
  type: string;
  isDeactivated?: boolean;
  isPrivate?: boolean;
  isMany?: boolean;
  selectableValues?: Array<{ label: string; value: string; isArchived?: boolean }>;
}
interface AshbyEntry {
  field: AshbyFieldDef;
  isRequired?: boolean;
  descriptionHtml?: string | null;
}
interface AshbySection {
  title?: string | null;
  fieldEntries?: AshbyEntry[];
}
export interface AshbyPosting {
  id?: string;
  title?: string;
  applicationForm?: { sections?: AshbySection[] } | null;
  surveyForms?: Array<{ sections?: AshbySection[] }> | null;
}

function stripHtml(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

const YES_NO = [
  { label: 'Yes', value: 'Yes' },
  { label: 'No', value: 'No' },
];

function mapEntry(e: AshbyEntry, survey: boolean): FormField | null {
  const f = e.field;
  if (f.isDeactivated) return null;
  let type: FormField['type'];
  let options: FormField['options'] = [];
  switch (f.type) {
    case 'Email': type = 'email'; break;
    case 'Phone': type = 'tel'; break;
    case 'LongText': type = 'textarea'; break;
    case 'File': type = 'file'; break;
    case 'Number': type = 'number'; break;
    case 'Date': type = 'date'; break;
    case 'Boolean': type = 'radio'; options = YES_NO; break;
    case 'ValueSelect':
      type = 'select';
      options = (f.selectableValues ?? []).filter((v) => !v.isArchived).map((v) => ({ label: v.label, value: v.value }));
      break;
    case 'MultiValueSelect':
      type = 'multiselect';
      options = (f.selectableValues ?? []).filter((v) => !v.isArchived).map((v) => ({ label: v.label, value: v.value }));
      break;
    default: type = 'text'; // String, Location (autocomplete combobox), and anything unknown
  }
  const title = ((f.title ?? '').trim() || (f.humanReadablePath ?? '').trim() || f.path).replace(/\s+/g, ' ').trim();
  return {
    id: f.path,
    // The diversity survey is voluntary self-identification: label it so the classifier files it under DEMOGRAPHIC
    // (blank / "decline" policy) instead of asking the human to answer each survey question.
    label: survey && !f.path.startsWith('_systemfield_') ? `${title} (optional self-identification survey)` : title,
    description: stripHtml(e.descriptionHtml) ?? (f.type === 'Location' ? 'Location autocomplete' : null),
    type,
    required: e.isRequired === true,
    options,
    group: null,
  };
}

/** Pure mapping of the ApiJobPosting payload to a FormSchema. Exported for tests. */
export function mapAshbyPosting(p: AshbyPosting, jobUrl: string, applyUrl: string, fetchedAt = new Date().toISOString()): FormSchema {
  const fields: FormField[] = [];
  const seen = new Set<string>();
  const add = (sections: AshbySection[] | undefined, survey: boolean) => {
    for (const s of sections ?? []) {
      for (const e of s.fieldEntries ?? []) {
        const m = mapEntry(e, survey);
        if (m && !seen.has(m.id)) {
          seen.add(m.id);
          fields.push(m);
        }
      }
    }
  };
  add(p.applicationForm?.sections, false);
  for (const sf of p.surveyForms ?? []) add(sf.sections, true);
  return { ats: 'ashby', jobUrl, applyUrl, source: 'api', fetchedAt, fields };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** slug + posting id from an Ashby URL (jobs.ashbyhq.com/<slug>/<id>[/application], ?ashby_jid=), the config and the stored id. */
export function parseAshbyRef(url: string, cfg: Record<string, unknown>, sourceJobId: string): { slug: string; id: string } {
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  const info = detectAts(url);
  const segs = (u?.pathname ?? '').split('/').filter(Boolean);
  const hosted = u?.host === 'jobs.ashbyhq.com';
  const slug = (info.kind === 'ashby' ? info.slug : undefined) ?? (typeof cfg.slug === 'string' ? cfg.slug : undefined);
  const candidates = [hosted ? segs[1] : undefined, u?.searchParams.get('ashby_jid') ?? undefined, sourceJobId];
  const id = candidates.find((c): c is string => typeof c === 'string' && UUID.test(c));
  if (!slug || !id) throw new Error(`cannot derive Ashby board/posting id from ${url}`);
  return { slug, id };
}

export function ashbyApplyUrl(slug: string, id: string): string {
  return `https://jobs.ashbyhq.com/${encodeURIComponent(slug)}/${id}/application`;
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

const wrapper = (page: Page, path: string): Locator => page.locator(`[data-field-path="${path.replace(/(["\\])/g, '\\$1')}"]`).first();
const SUBMIT = 'button.ashby-application-form-submit-button';

/** The application root (#form tab panel) holding the anchor field and its ONE submit button. Ashby renders no <form>. */
async function ashbyForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  const form = page.locator('#form').filter({ has: wrapper(page, anchorId) });
  const roots = await form.count();
  if (roots !== 1) throw new SubmitGuardError(`expected exactly one application form containing field ${anchorId}, found ${roots}`);
  const total = await page.locator(SUBMIT).count();
  const inside = await form.locator(SUBMIT).count();
  if (inside !== 1 || total !== 1) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${inside} (page: ${total})`);
  return { form, button: form.locator(SUBMIT) };
}

async function pickOptionByText(scope: Locator, selector: string, label: string): Promise<Locator> {
  const items = scope.locator(selector);
  const texts = (await items.allTextContents()).map((t) => normText(t));
  const idx = texts.findIndex((t) => t === normText(label));
  if (idx < 0) throw new Error(`no option "${label}" in [${texts.slice(0, 8).join(' | ')}]`);
  return items.nth(idx);
}

async function readField(w: Locator, field: FormField): Promise<string | null> {
  if (field.type === 'file') {
    const fromInput = await w.locator('input[type="file"]').first().evaluate((n) => (n as any).files?.[0]?.name ?? null).catch(() => null);
    return fromInput;
  }
  if (field.type === 'radio' || field.type === 'select') {
    const pressed = w.locator('.ashby-application-form-input-yesno-option[aria-pressed="true"]');
    if ((await pressed.count()) > 0) return ((await pressed.first().textContent()) ?? '').trim();
    const radios = w.locator('.ashby-application-form-input-radio-group-option');
    if ((await radios.count()) > 0) {
      const labels = await radios.evaluateAll((nodes) =>
        nodes.filter((n: any) => n.querySelector('input')?.checked).map((n: any) => String(n.querySelector('label')?.textContent ?? '').trim()),
      );
      return labels[0] ?? null;
    }
    const sel = w.locator('select');
    if ((await sel.count()) > 0) return sel.first().evaluate((n) => ((n as any).selectedOptions?.[0]?.text ?? null));
    return w.locator('input[role="combobox"]').first().inputValue().catch(() => null);
  }
  if (field.type === 'multiselect') {
    const opts = w.locator('.ashby-application-form-input-checkbox-group-option');
    return (
      await opts.evaluateAll((nodes) =>
        nodes.filter((n: any) => n.querySelector('input')?.checked).map((n: any) => String(n.querySelector('label')?.textContent ?? '').trim()),
      )
    ).join(' | ');
  }
  return w.locator('input:not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea').first().inputValue();
}

function parseMulti(value: string): string[] {
  const v = value.trim();
  if (v.startsWith('[')) {
    try {
      const a = JSON.parse(v) as unknown;
      if (Array.isArray(a)) return a.map(String);
    } catch {
      // single value
    }
  }
  return [value];
}

async function fillLocation(page: Page, input: Locator, wanted: string): Promise<void> {
  await input.scrollIntoViewIfNeeded();
  await input.click();
  await input.fill('');
  await input.pressSequentially(stripControl(wanted), { delay: 15 });
  const options = page.locator('[role="listbox"] [role="option"], [role="option"]');
  const shown = await options.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
  const texts = shown ? (await options.allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()) : [];
  const idx = matchLocationOption(texts, wanted);
  if (idx < 0) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await input.fill('');
    throw new Error(`no matching location option for "${wanted}" in [${texts.slice(0, 6).join(' | ')}]`);
  }
  await options.nth(idx).click();
}

/** The school in an education line ("Ontario Tech University, Oshawa, ON. B.Sc. ..." -> "Ontario Tech University"). */
export function schoolName(value: string): string {
  return (value.split(/[,\n]/)[0] ?? '').replace(/\.$/, '').replace(/\s+/g, ' ').trim();
}

/**
 * Index of the Education History option naming exactly this school, or -1. Options render name, country and domain
 * run together ("University of ManchesterUnited Kingdommanchester.ac.uk"), so the name must be followed by nothing
 * or a capital letter; "University of Toronto Mississauga" never matches "University of Toronto".
 */
export function matchSchoolOption(texts: string[], school: string): number {
  const want = school.toLowerCase();
  if (!want) return -1;
  return texts.findIndex((t) => {
    if (!t.toLowerCase().startsWith(want)) return false;
    const rest = t.slice(want.length);
    return rest === '' || /^[A-Z]/.test(rest);
  });
}

async function fillSchool(page: Page, w: Locator, input: Locator, school: string): Promise<void> {
  await input.scrollIntoViewIfNeeded();
  await input.click();
  await input.fill('');
  await input.pressSequentially(stripControl(school), { delay: 15 });
  const options = page.locator('[role="listbox"] [role="option"], [role="option"]');
  const shown = await options.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
  const texts = shown ? (await options.allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()) : [];
  const idx = matchSchoolOption(texts, school);
  if (idx < 0) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await input.fill('');
    throw new Error(`no school option "${school}" in [${texts.slice(0, 6).join(' | ')}]`);
  }
  await options.nth(idx).click();
  const text = (await w.innerText().catch(() => '')).toLowerCase();
  if (!text.includes(school.toLowerCase()) && !(await input.inputValue().catch(() => '')).toLowerCase().includes(school.toLowerCase())) {
    throw new Error(`school "${school}" not shown after picking it`);
  }
}

// ── adapter ─────────────────────────────────────────────────────────────────

export const ashbyAdapter: AtsAdapter = {
  ats: 'ashby',

  matches(url: string): boolean {
    return detectAts(url).kind === 'ashby';
  },

  async extractForm(job): Promise<FormSchema> {
    const { slug, id } = parseAshbyRef(job.applicationUrl ?? job.url, job.sourceConfig, job.sourceJobId);
    const res = await fetch(GRAPHQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ operationName: 'ApiJobPosting', variables: { organizationHostedJobsPageName: slug, jobPostingId: id }, query: QUERY }),
    });
    if (!res.ok) throw new Error(`Ashby API ${res.status} for ${slug}/${id}`);
    const body = (await res.json()) as { data?: { jobPosting?: AshbyPosting | null }; errors?: Array<{ message?: string }> };
    if (body.errors?.length) throw new Error(`Ashby API error for ${slug}/${id}: ${body.errors[0]?.message ?? 'unknown'}`);
    const posting = body.data?.jobPosting;
    if (!posting) throw new Error(`Ashby posting ${slug}/${id} not found (closed?)`);
    if (!posting.applicationForm) throw new Error(`Ashby posting ${slug}/${id} has no application form`);
    return mapAshbyPosting(posting, job.url, ashbyApplyUrl(slug, id));
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hostBlock = (): { kind: 'unsupported'; detail: string } | null =>
      hostAllowed(page.url(), schema.applyUrl, ASHBY_APPLY_HOSTS) ? null : { kind: 'unsupported', detail: `unexpected page host: ${(() => { try { return new URL(page.url()).host; } catch { return page.url(); } })()}` };
    const badHost0 = hostBlock();
    if (badHost0) return { results, blocked: badHost0 };

    const early = await detectBlock(page);
    if (early) return { results, blocked: early };
    const firstId = schema.fields[0]?.id;
    try {
      if (firstId) await wrapper(page, firstId).waitFor({ state: 'attached', timeout: 20000 });
    } catch {
      const late = await detectBlock(page);
      return { results, blocked: late ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    await page.waitForTimeout(500); // let React hydrate
    const mid = await detectBlock(page);
    if (mid) return { results, blocked: mid };

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    for (const field of schema.fields) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      if (!rv || rv.value === null || rv.needsHuman) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        const w = wrapper(page, field.id);
        if ((await w.count()) === 0) throw new Error('element not found on page');
        if (field.type === 'file') {
          const path = /cover/i.test(field.label) ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          await w.locator('input[type="file"]').first().setInputFiles(path);
          const name = basename(path);
          const shown = w.getByText(name, { exact: true }).first();
          await shown.waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
          const rb = (await readField(w, field)) ?? ((await shown.isVisible().catch(() => false)) ? name : null);
          results.push({ fieldId: field.id, filled: rb !== null, readBack: rb, error: rb === null ? 'file name not shown after upload' : null });
          continue;
        }
        if (field.type === 'radio' || field.type === 'select') {
          const label = field.options.find((o) => o.value === rv.value)?.label ?? rv.value;
          const yesno = w.locator('.ashby-application-form-input-yesno-option');
          if ((await yesno.count()) > 0) {
            await w.locator(`.ashby-application-form-input-yesno-option[data-option="${/^yes$/i.test(label) ? 'yes' : 'no'}"]`).click();
          } else if ((await w.locator('.ashby-application-form-input-radio-group-option').count()) > 0) {
            const opt = await pickOptionByText(w, '.ashby-application-form-input-radio-group-option-label', label);
            await opt.click();
          } else if ((await w.locator('select').count()) > 0) {
            await w.locator('select').first().selectOption({ label });
          } else if ((await w.locator('input[role="combobox"]').count()) > 0) {
            const input = w.locator('input[role="combobox"]').first();
            await input.click();
            await input.pressSequentially(stripControl(label), { delay: 15 });
            const opt = await pickOptionByText(page.locator('body'), '[role="option"]', label);
            await opt.click();
          } else {
            throw new Error('unsupported select control');
          }
        } else if (field.type === 'multiselect') {
          const wantedLabels = parseMulti(rv.value).map((v) => field.options.find((o) => o.value === v)?.label ?? v);
          const labels = w.locator('.ashby-application-form-input-checkbox-group-option-label');
          const texts = (await labels.allTextContents()).map((t) => normText(t));
          for (const l of wantedLabels) if (!texts.includes(normText(l))) throw new Error(`no checkbox option "${l}"`);
          for (let i = 0; i < texts.length; i++) {
            const want = wantedLabels.some((l) => normText(l) === texts[i]);
            const box = w.locator('.ashby-application-form-input-checkbox-group-option').nth(i).locator('input[type="checkbox"]');
            if ((await box.isChecked()) !== want) await labels.nth(i).click();
          }
        } else if (field.id === '_systemfield_education_history') {
          // Only the school is typed: it is a search over a school list. The read-back stands for the whole line
          // once the picked school shows in the field.
          const combo = w.locator('input[role="combobox"]');
          if ((await combo.count()) === 0) throw new Error('school search box not found');
          await fillSchool(page, w, combo.first(), schoolName(rv.value));
          results.push({ fieldId: field.id, filled: true, readBack: rv.value, error: null });
          continue;
        } else {
          const combo = w.locator('input[role="combobox"]');
          if ((await combo.count()) > 0) {
            await fillLocation(page, combo.first(), rv.value);
          } else {
            const input = w.locator('input:not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea').first();
            await input.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value));
          }
        }
        let rb = await readField(w, field);
        if (field.type === 'multiselect' && rb !== null) {
          const want = parseMulti(rv.value).map((v) => normText(field.options.find((o) => o.value === v)?.label ?? v)).sort();
          const got = rb.split(' | ').filter(Boolean).map(normText).sort();
          if (want.length === got.length && want.every((x, i) => x === got[i])) rb = rv.value;
        }
        results.push({ fieldId: field.id, filled: true, readBack: rb, error: null });
      } catch (e) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: (e as Error).message.split('\n')[0]! });
      }
    }
    const after = await detectBlock(page);
    const badHost1 = hostBlock();
    if (badHost1) return { results, blocked: badHost1 };
    const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
    if (anchor) {
      const packageIds = new Set<string>();
      for (const v of values) if (v.value !== null && !v.needsHuman) packageIds.add(v.fieldId);
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts: ASHBY_APPLY_HOSTS, resolveForm: ashbyForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
    }
    return { results, blocked: after };
  },

  /** M5 only. Re-verifies host/path, one application root + one submit button, no unaccounted pre-filled control; throws SubmitGuardError BEFORE clicking. */
  async submit(pageArg: unknown): Promise<void> {
    const page = pageArg as Page;
    const button = await verifySubmittable(page);
    await button.click();
  },

  /** Ashby's own refusal after Submit: the "Your form needs corrections" box listing missing / invalid entries. Nothing
   *  was sent (the submit stage records it not_sent and redoes the form once). */
  async formRejected(pageArg: unknown): Promise<string[]> {
    const page = pageArg as Page;
    if ((await page.locator(SUBMIT).count().catch(() => 0)) === 0) return [];
    const heading = page.getByText(/your form needs corrections/i).first();
    if (!(await heading.isVisible().catch(() => false))) return [];
    const box = heading.locator('xpath=..');
    const items = (await box.locator('li').allTextContents().catch(() => [] as string[])).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (items.length > 0) return items;
    const text = (await box.innerText().catch(() => '')).replace(/\s+/g, ' ').trim().replace(/^your form needs corrections\s*/i, '');
    return [text || 'Your form needs corrections'];
  },

  async detectOutcome(pageArg: unknown): Promise<Evidence | null> {
    const page = pageArg as Page;
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    let u: URL;
    try {
      u = new URL(page.url());
    } catch {
      return null;
    }
    if (!ASHBY_APPLY_HOSTS.includes(u.host) && u.protocol !== 'file:') return null;
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(/(your application (was|has been) (successfully )?(submitted|received)[^\n]*|application (successfully )?submitted[^\n]*|thank you for (applying|your application)[^\n]*)/i);
    // Real success = confirmation text AND the application form (submit button) is gone.
    const stillForm = (await page.locator(SUBMIT).count().catch(() => 0)) > 0;
    const successClass = (await page.locator('[class*="ashby-application-form-success"], [class*="applicationSuccess"]').count().catch(() => 0)) > 0;
    if (stillForm || !(m || successClass)) return null;
    const ref = body.match(/(?:reference|confirmation|application id)[^\n:#]*[:#]\s*([A-Za-z0-9-]{4,})/i);
    return { confirmationText: m ? m[0].trim() : null, referenceNumber: ref ? ref[1]! : null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};
