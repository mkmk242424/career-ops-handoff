import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectBlock, fillContexts, hostAllowed, normText, pathKey, stripControl, SubmitGuardError, verifySubmittable } from './greenhouse.ts';

// Gem application adapter. Postings live at https://jobs.gem.com/<board>/<extId>; the form definition comes from the
// same public GraphQL query the page runs (oatsJobPostFieldsAndQuestions). The page's inputs carry no id or name,
// so fill() finds each control by its visible label and tags it with data-co-f="<field id>"; the submit guard
// accepts only tagged controls. Submit uses "Apply without saving" (no Gem profile is created). Never solves a CAPTCHA.

export const GEM_APPLY_HOSTS: readonly string[] = ['jobs.gem.com'];
const GRAPHQL = 'https://jobs.gem.com/api/public/graphql/batch';
const QUERY = `query ExternalJobPosting($boardId: String!, $extId: String!) {
  oatsJobPostFieldsAndQuestions(jobBoardVanityPath: $boardId, jobPostExtId: $extId) {
    fields { fieldType isRequired }
    questions { extId answerType displayType text description isRequired options { extId value } }
  }
}`;

interface GemField { fieldType: string; isRequired?: boolean }
interface GemQuestion { extId: string; answerType?: string; displayType?: string; text?: string; description?: string | null; isRequired?: boolean; options?: Array<{ extId: string; value: string }> | null }
export interface GemForm { fields?: GemField[]; questions?: GemQuestion[] }

const STD: Record<string, { label: string; type: FormField['type'] }> = {
  FIRST_NAME: { label: 'First name', type: 'text' },
  LAST_NAME: { label: 'Last name', type: 'text' },
  EMAIL: { label: 'Email', type: 'email' },
  PHONE: { label: 'Phone', type: 'tel' },
  PHONE_NUMBER: { label: 'Phone', type: 'tel' },
  LINKEDIN_URL: { label: 'LinkedIn URL', type: 'url' },
  GITHUB_URL: { label: 'GitHub URL', type: 'url' },
  WEBSITE_URL: { label: 'Website', type: 'url' },
  PORTFOLIO_URL: { label: 'Portfolio URL', type: 'url' },
  LOCATION: { label: 'Location', type: 'text' },
  CURRENT_COMPANY: { label: 'Current company', type: 'text' },
  CURRENT_TITLE: { label: 'Current title', type: 'text' },
  RESUME: { label: 'Resume', type: 'file' },
  COVER_LETTER: { label: 'Cover letter', type: 'file' },
};

function questionType(q: GemQuestion): FormField['type'] {
  const a = `${q.answerType ?? ''} ${q.displayType ?? ''}`.toUpperCase();
  if (/FILE/.test(a)) return 'file';
  if (/MULTI/.test(a)) return 'multiselect';
  if (/BOOLEAN|YES_NO/.test(a)) return 'radio';
  if (/SELECT|CHOICE|DROPDOWN|RADIO/.test(a)) return (q.options?.length ?? 0) > 0 ? (/DROPDOWN/.test(a) ? 'select' : 'radio') : 'text';
  if (/LONG|PARAGRAPH|TEXTAREA/.test(a)) return 'textarea';
  if (/NUMBER|NUMERIC/.test(a)) return 'number';
  if (/DATE/.test(a)) return 'date';
  return 'text';
}

/** Pure mapping of the GraphQL payload to a FormSchema. Exported for tests. */
export function mapGemForm(f: GemForm, jobUrl: string, applyUrl: string, fetchedAt = new Date().toISOString()): FormSchema {
  const fields: FormField[] = [];
  for (const x of f.fields ?? []) {
    const s = STD[x.fieldType];
    if (!s) {
      if (x.isRequired) fields.push({ id: x.fieldType.toLowerCase(), label: x.fieldType.replace(/_/g, ' ').toLowerCase(), description: null, type: 'text', required: true, options: [], group: null });
      continue;
    }
    fields.push({ id: x.fieldType.toLowerCase(), label: s.label, description: null, type: s.type, required: x.isRequired === true, options: [], group: null });
  }
  for (const q of f.questions ?? []) {
    const type = questionType(q);
    const options = type === 'radio' && (q.options?.length ?? 0) === 0 ? [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }] : (q.options ?? []).map((o) => ({ label: o.value, value: o.value }));
    fields.push({ id: `q_${q.extId}`, label: (q.text ?? q.extId).replace(/\s+/g, ' ').trim(), description: q.description?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || null, type, required: q.isRequired === true, options, group: null });
  }
  return { ats: 'gem', jobUrl, applyUrl, source: 'api', fetchedAt, fields };
}

export function parseGemRef(url: string): { board: string; extId: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a Gem URL: ${url}`);
  }
  const [board, extId] = u.pathname.split('/').filter(Boolean);
  if (u.host !== 'jobs.gem.com' || !board || !extId || !/^[A-Za-z0-9_-]{8,}$/.test(extId)) throw new Error(`cannot derive Gem board/posting from ${url}`);
  return { board, extId };
}

// ── DOM ─────────────────────────────────────────────────────────────────────

const TAG = 'data-co-f';
const tagged = (page: Page, id: string): Locator => page.locator(`[${TAG}="${id.replace(/(["\\])/g, '\\$1')}"]`);
const SUBMIT_NAME = /^apply without saving$/i;

/** The confirmation line on Gem's page after Submit, e.g. "Your application for <role> has been received!". */
export function gemConfirmation(body: string): RegExpMatchArray | null {
  return body.match(
    /(thank(s| you) for (applying|your (application|interest))[^\n]*|your application\b[^\n]{0,200}?\b(has been|was) (submitted|received|sent)[^\n]*|application (has been |was )?(submitted|received|sent)[^\n]*|you(?:'|’)ve (successfully )?applied[^\n]*)/i,
  );
}

/** Tag every control whose nearest label text equals a field label (stars and spaces ignored). Returns the ids tagged. */
async function tagControls(page: Page, fields: FormField[]): Promise<string[]> {
  const wanted = fields.map((f) => ({ id: f.id, label: normText(f.label).replace(/\s*\*$/, ''), type: f.type }));
  return page.evaluate(({ wanted, TAG }) => {
    const d = (globalThis as any).document;
    const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/\*/g, '').trim().toLowerCase();
    const done: string[] = [];
    for (const el of [...d.querySelectorAll('input, textarea, select')] as any[]) {
      if (el.type === 'hidden' || el.closest('[aria-hidden="true"]')) continue;
      // Label texts met walking up from the control, nearest first (a file box's nearest text is "Click to upload").
      const labels: string[] = [];
      let c = el;
      for (let i = 0; i < 6 && c; i++) {
        c = c.parentElement;
        const l = c?.querySelector('label, legend, span, p');
        const t = l ? norm(l.textContent ?? '') : '';
        if (t && !labels.includes(t)) labels.push(t);
      }
      const nearest = labels[0] ?? '';
      const hit = wanted.find((w: any) => w.label === nearest) ?? (el.type === 'file' ? wanted.find((w: any) => w.type === 'file' && labels.some((t) => t === w.label)) : undefined);
      if (!hit) continue;
      // Radio / checkbox groups: tag each option input; text controls: the first one only.
      if (el.type !== 'radio' && el.type !== 'checkbox' && done.includes(hit.id)) continue;
      el.setAttribute(TAG, hit.id);
      if (!done.includes(hit.id)) done.push(hit.id);
    }
    return done;
  }, { wanted, TAG });
}

async function gemForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  // Gem renders no <form>: the root is the innermost container holding both the anchor field and the button.
  let form = page.locator('form').filter({ has: tagged(page, anchorId) });
  if ((await form.count()) === 0) form = page.locator('div').filter({ has: tagged(page, anchorId) }).filter({ has: page.getByRole('button', { name: SUBMIT_NAME }) }).last();
  const roots = await form.count();
  if (roots !== 1) throw new SubmitGuardError(`expected exactly one application form containing field ${anchorId}, found ${roots}`);
  const inside = form.getByRole('button', { name: SUBMIT_NAME });
  const total = await page.getByRole('button', { name: SUBMIT_NAME }).count();
  if ((await inside.count()) !== 1 || total !== 1) throw new SubmitGuardError(`expected exactly one "Apply without saving" button, found ${await inside.count()} (page: ${total})`);
  return { form, button: inside };
}

async function optionLabels(page: Page, id: string): Promise<Array<{ label: string; input: Locator }>> {
  const inputs = tagged(page, id);
  const n = await inputs.count();
  const out: Array<{ label: string; input: Locator }> = [];
  for (let i = 0; i < n; i++) {
    const input = inputs.nth(i);
    const label = await input.evaluate((el: any) => String((el.labels?.[0] ?? el.closest('label') ?? el.parentElement)?.textContent ?? el.value ?? '').replace(/\s+/g, ' ').trim());
    out.push({ label, input });
  }
  return out;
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

// ── adapter ─────────────────────────────────────────────────────────────────

export const gemAdapter: AtsAdapter = {
  ats: 'gem',

  matches(url: string): boolean {
    try {
      parseGemRef(url);
      return true;
    } catch {
      return false;
    }
  },

  async extractForm(job): Promise<FormSchema> {
    const { board, extId } = parseGemRef(job.applicationUrl ?? job.url);
    const res = await fetch(GRAPHQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify([{ operationName: 'ExternalJobPosting', variables: { boardId: board, extId }, query: QUERY }]),
    });
    if (!res.ok) throw new Error(`Gem API ${res.status} for ${board}/${extId}`);
    const body = (await res.json()) as Array<{ data?: { oatsJobPostFieldsAndQuestions?: GemForm | null }; errors?: Array<{ message?: string }> }>;
    const first = body[0];
    if (first?.errors?.length) throw new Error(`Gem API error for ${board}/${extId}: ${first.errors[0]?.message ?? 'unknown'}`);
    const form = first?.data?.oatsJobPostFieldsAndQuestions;
    if (!form) throw new Error(`Gem posting ${board}/${extId} not found (closed?)`);
    return mapGemForm(form, job.url, `https://jobs.gem.com/${board}/${extId}`);
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hostBlock = (): { kind: 'unsupported'; detail: string } | null =>
      hostAllowed(page.url(), schema.applyUrl, GEM_APPLY_HOSTS) ? null : { kind: 'unsupported', detail: `unexpected page host: ${(() => { try { return new URL(page.url()).host; } catch { return page.url(); } })()}` };
    const badHost0 = hostBlock();
    if (badHost0) return { results, blocked: badHost0 };
    const early = await detectBlock(page);
    if (early) return { results, blocked: early };
    const ready = await page.getByRole('button', { name: SUBMIT_NAME }).first().waitFor({ state: 'attached', timeout: 20000 }).then(() => true, () => false);
    if (!ready) {
      const late = await detectBlock(page);
      return { results, blocked: late ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    await page.waitForTimeout(500);
    await tagControls(page, schema.fields);

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    for (const field of schema.fields) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      if (!rv || rv.value === null || rv.needsHuman) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        const el = tagged(page, field.id).first();
        if ((await el.count()) === 0) throw new Error('element not found on page');
        await el.scrollIntoViewIfNeeded().catch(() => undefined);
        let rb: string | null;
        if (field.type === 'file') {
          const path = /cover/i.test(field.id) ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          await el.setInputFiles(path);
          const name = basename(path);
          await page.getByText(name, { exact: false }).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
          rb = (await page.getByText(name, { exact: false }).first().isVisible().catch(() => false)) ? name : await el.evaluate((n) => (n as any).files?.[0]?.name ?? null).catch(() => null);
          results.push({ fieldId: field.id, filled: rb !== null, readBack: rb, error: rb === null ? 'file name not shown after upload' : null });
          continue;
        }
        if (field.type === 'radio' || field.type === 'multiselect') {
          const want = (field.type === 'radio' ? [rv.value] : parseMulti(rv.value)).map((v) => field.options.find((o) => o.value === v)?.label ?? v);
          const opts = await optionLabels(page, field.id);
          for (const w of want) {
            const o = opts.find((x) => normText(x.label) === normText(w));
            if (!o) throw new Error(`no option "${w}" in [${opts.map((x) => x.label).slice(0, 8).join(' | ')}]`);
            await o.input.check({ force: true });
          }
          const on: string[] = [];
          for (const o of opts) if (await o.input.isChecked()) on.push(o.label);
          rb = field.type === 'radio' ? on[0] ?? null : want.length === on.length && want.every((w) => on.some((x) => normText(x) === normText(w))) ? rv.value : on.join(' | ');
        } else if (field.type === 'select') {
          const label = field.options.find((o) => o.value === rv.value)?.label ?? rv.value;
          await el.selectOption({ label });
          rb = await el.evaluate((n) => ((n as any).selectedOptions?.[0]?.text ?? null));
        } else {
          await el.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value));
          rb = await el.inputValue();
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
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts: GEM_APPLY_HOSTS, resolveForm: gemForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
    }
    return { results, blocked: after };
  },

  async submit(pageArg: unknown): Promise<void> {
    const page = pageArg as Page;
    const button = await verifySubmittable(page);
    await button.click();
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
    if (!GEM_APPLY_HOSTS.includes(u.host) && u.protocol !== 'file:') return null;
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = gemConfirmation(body);
    const stillForm = (await page.getByRole('button', { name: SUBMIT_NAME }).count().catch(() => 0)) > 0;
    if (stillForm || !m) return null;
    return { confirmationText: m[0].trim(), referenceNumber: null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};
