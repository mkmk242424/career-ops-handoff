import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectBlock, fillContexts, hostAllowed, normText, pathKey, stripControl, SubmitGuardError, verifySubmittable } from './greenhouse.ts';

// Workable application adapter. The hosted page (https://apply.workable.com/<account>/j/<SHORTCODE>/apply/) is a
// React form whose definition is served, without login, by https://apply.workable.com/api/v1/jobs/<SHORTCODE>/form.
// Every control sits inside a `[data-ui="<field id>"]` hook (the field id from that API). The page loads Cloudflare
// Turnstile: if it shows a visible challenge, detectBlock reports it and the application stops (never solved).
// fill() NEVER touches the submit button.

export const WORKABLE_APPLY_HOSTS: readonly string[] = ['apply.workable.com'];
const API = 'https://apply.workable.com/api/v1/jobs';

interface WkChoice {
  id?: string | number;
  body?: string;
  name?: string;
  label?: string;
  value?: string;
}
export interface WkField {
  id: string;
  label?: string;
  required?: boolean;
  helper?: string;
  type?: string;
  singleOption?: boolean;
  single_answer?: boolean;
  choices?: WkChoice[];
  options?: WkChoice[];
  fields?: WkField[];
}
export interface WkSection {
  name?: string;
  fields?: WkField[];
}

const YES_NO = [
  { label: 'YES', value: 'YES' },
  { label: 'NO', value: 'NO' },
];

function choicesOf(f: WkField): FormField['options'] {
  return (f.choices ?? f.options ?? [])
    .map((c) => {
      const label = String(c.body ?? c.name ?? c.label ?? c.value ?? '').trim();
      return { label, value: String(c.id ?? label) };
    })
    .filter((o) => o.label !== '');
}

function mapField(f: WkField): FormField | null {
  let type: FormField['type'];
  let options: FormField['options'] = [];
  const label = (f.label ?? f.id).replace(/\s+/g, ' ').trim();
  switch (f.type) {
    case 'email': type = 'email'; break;
    case 'phone': type = 'tel'; break;
    case 'paragraph': type = 'textarea'; break;
    case 'file': type = 'file'; break;
    case 'number': type = 'number'; break;
    case 'date': type = 'date'; break;
    case 'boolean': type = 'radio'; options = YES_NO; break;
    case 'dropdown': type = 'select'; options = choicesOf(f); break;
    case 'multiple':
    case 'multiple_choice':
      options = choicesOf(f);
      type = f.singleOption === true || f.single_answer === true ? 'radio' : 'multiselect';
      break;
    default:
      // Education / experience lists are optional add-ons; a required one is reported so a person can decide.
      if (Array.isArray(f.fields)) {
        if (!f.required) return null;
        type = 'textarea';
        break;
      }
      type = 'text';
  }
  return { id: f.id, label, description: f.helper?.trim() || null, type, required: f.required === true, options, group: null };
}

/** Pure mapping of the form API payload to a FormSchema. Exported for tests. */
export function mapWorkableForm(sections: WkSection[], jobUrl: string, applyUrl: string, fetchedAt = new Date().toISOString()): FormSchema {
  const fields: FormField[] = [];
  const seen = new Set<string>();
  for (const s of sections) {
    for (const f of s.fields ?? []) {
      const m = mapField(f);
      if (m && !seen.has(m.id)) {
        seen.add(m.id);
        fields.push(m);
      }
    }
  }
  return { ats: 'workable', jobUrl, applyUrl, source: 'api', fetchedAt, fields };
}

/** account + shortcode from apply.workable.com/<account>/j/<SHORTCODE>[/apply]. */
export function parseWorkableRef(url: string): { account: string; shortcode: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a Workable URL: ${url}`);
  }
  const segs = u.pathname.split('/').filter(Boolean);
  const j = segs.indexOf('j');
  const account = segs[0];
  const shortcode = j >= 0 ? segs[j + 1] : undefined;
  if (u.host !== 'apply.workable.com' || !account || !shortcode || !/^[A-Z0-9]{6,}$/i.test(shortcode)) throw new Error(`cannot derive Workable account/job from ${url}`);
  return { account, shortcode: shortcode.toUpperCase() };
}

export const workableApplyUrl = (account: string, shortcode: string): string => `https://apply.workable.com/${encodeURIComponent(account)}/j/${shortcode}/apply/`;

// ── DOM helpers ─────────────────────────────────────────────────────────────

const hook = (page: Page, id: string): Locator => page.locator(`[data-ui="${id.replace(/(["\\])/g, '\\$1')}"]`).first();
const SUBMIT = 'button[data-ui="apply-button"]';

/** The one <form> holding the anchor field and its ONE "Submit application" button. */
async function workableForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  const form = page.locator('form').filter({ has: page.locator(`[data-ui="${anchorId.replace(/(["\\])/g, '\\$1')}"]`) });
  const roots = await form.count();
  if (roots !== 1) throw new SubmitGuardError(`expected exactly one application form containing field ${anchorId}, found ${roots}`);
  const total = await page.locator(SUBMIT).count();
  const inside = await form.locator(SUBMIT).count();
  if (inside !== 1 || total !== 1) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${inside} (page: ${total})`);
  return { form, button: form.locator(SUBMIT) };
}

/** The input element for a field: the hook itself when it is the control, else the first control inside it. */
async function controlOf(h: Locator): Promise<Locator> {
  const tag = await h.evaluate((n) => n.tagName.toLowerCase());
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return h;
  return h.locator('input:not([type="file"]):not([type="radio"]):not([type="checkbox"]):not([type="hidden"]), textarea, select').first();
}

async function checkedLabels(h: Locator, role: 'radio' | 'checkbox'): Promise<string[]> {
  return h.locator(`[role="${role}"], label:has(input[type="${role}"])`).evaluateAll((nodes, r) => {
    const out: string[] = [];
    for (const n of nodes as any[]) {
      // The option wrapper's aria-checked is the state; the hidden <input> inside stays unchecked.
      const aria = n.getAttribute('aria-checked');
      const on = aria !== null ? aria === 'true' : !!n.querySelector(`input[type="${r}"]`)?.checked;
      if (on) out.push(String(n.textContent ?? '').replace(/\s+/g, ' ').trim());
    }
    return [...new Set(out)];
  }, role);
}

async function clickOption(h: Locator, role: 'radio' | 'checkbox', label: string): Promise<void> {
  const opts = h.locator(`[role="${role}"]`);
  const texts = (await opts.allTextContents()).map(normText);
  const idx = texts.findIndex((t) => t === normText(label));
  if (idx < 0) throw new Error(`no option "${label}" in [${texts.slice(0, 8).join(' | ')}]`);
  await opts.nth(idx).click();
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

const labelFor = (field: FormField, v: string): string => field.options.find((o) => o.value === v)?.label ?? v;

// ── adapter ─────────────────────────────────────────────────────────────────

export const workableAdapter: AtsAdapter = {
  ats: 'workable',

  matches(url: string): boolean {
    try {
      parseWorkableRef(url);
      return true;
    } catch {
      return false;
    }
  },

  async extractForm(job): Promise<FormSchema> {
    const { account, shortcode } = parseWorkableRef(job.applicationUrl ?? job.url);
    const res = await fetch(`${API}/${shortcode}/form`, { headers: { accept: 'application/json' } });
    if (res.status === 404) throw new Error(`Workable job ${account}/${shortcode} not found (closed?)`);
    if (!res.ok) throw new Error(`Workable API ${res.status} for ${account}/${shortcode}`);
    const body = (await res.json()) as WkSection[];
    if (!Array.isArray(body) || body.length === 0) throw new Error(`Workable job ${account}/${shortcode} has no application form`);
    return mapWorkableForm(body, job.url, workableApplyUrl(account, shortcode));
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hostBlock = (): { kind: 'unsupported'; detail: string } | null =>
      hostAllowed(page.url(), schema.applyUrl, WORKABLE_APPLY_HOSTS) ? null : { kind: 'unsupported', detail: `unexpected page host: ${(() => { try { return new URL(page.url()).host; } catch { return page.url(); } })()}` };
    const badHost0 = hostBlock();
    if (badHost0) return { results, blocked: badHost0 };

    const early = await detectBlock(page);
    if (early) return { results, blocked: early };
    const firstId = schema.fields.find((f) => f.type !== 'file')?.id;
    try {
      if (firstId) await hook(page, firstId).waitFor({ state: 'attached', timeout: 20000 });
    } catch {
      const late = await detectBlock(page);
      return { results, blocked: late ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    // The cookie banner sits over the form; declining keeps only necessary cookies.
    await page.getByRole('button', { name: /^decline all$/i }).first().click({ timeout: 2000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    const mid = await detectBlock(page);
    if (mid) return { results, blocked: mid };

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    for (const field of schema.fields) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      const h = hook(page, field.id);
      if (!rv || rv.value === null || rv.needsHuman) {
        // Workable pre-fills the address from the visitor's IP: an optional field we have no answer for is cleared.
        if (!field.required && (field.type === 'text' || field.type === 'textarea') && (await h.count()) > 0) {
          const c = await controlOf(h).catch(() => null);
          if (c && (await c.inputValue().catch(() => '')) !== '') await c.fill('').catch(() => undefined);
        }
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        if ((await h.count()) === 0) throw new Error('element not found on page');
        await h.scrollIntoViewIfNeeded().catch(() => undefined);
        if (field.type === 'file') {
          const path = /cover/i.test(field.id + field.label) ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          const input = (await h.evaluate((n) => n.tagName.toLowerCase())) === 'input' ? h : h.locator('input[type="file"]').first();
          await input.setInputFiles(path);
          const name = basename(path);
          const shown = page.getByText(name, { exact: false }).first();
          await shown.waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
          const seen = (await shown.isVisible().catch(() => false)) ? name : await input.evaluate((n) => (n as any).files?.[0]?.name ?? null).catch(() => null);
          results.push({ fieldId: field.id, filled: seen !== null, readBack: seen, error: seen === null ? 'file name not shown after upload' : null });
          continue;
        }
        let rb: string | null;
        if (field.type === 'radio') {
          const label = labelFor(field, rv.value);
          await clickOption(h, 'radio', label);
          rb = (await checkedLabels(h, 'radio'))[0] ?? null;
        } else if (field.type === 'multiselect') {
          const want = parseMulti(rv.value).map((v) => labelFor(field, v));
          for (const l of want) await clickOption(h, 'checkbox', l);
          const got = await checkedLabels(h, 'checkbox');
          const same = want.length === got.length && want.every((l) => got.some((g) => normText(g) === normText(l)));
          rb = same ? rv.value : got.join(' | ');
        } else if (field.type === 'select') {
          const label = labelFor(field, rv.value);
          const c = await controlOf(h);
          if ((await c.evaluate((n) => n.tagName.toLowerCase())) === 'select') {
            await c.selectOption({ label });
            rb = await c.evaluate((n) => ((n as any).selectedOptions?.[0]?.text ?? null));
          } else {
            await c.click();
            const opts = page.locator('[role="option"]');
            await opts.first().waitFor({ state: 'visible', timeout: 4000 });
            const texts = (await opts.allTextContents()).map(normText);
            const idx = texts.findIndex((t) => t === normText(label));
            if (idx < 0) throw new Error(`no option "${label}" in [${texts.slice(0, 8).join(' | ')}]`);
            await opts.nth(idx).click();
            rb = (await c.inputValue().catch(() => null)) || ((await h.textContent()) ?? '').replace(/\s+/g, ' ').trim() || null;
            if (rb && normText(rb).includes(normText(label))) rb = label;
          }
        } else {
          const c = await controlOf(h);
          await c.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value));
          rb = await c.inputValue();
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
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts: WORKABLE_APPLY_HOSTS, resolveForm: workableForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
    }
    return { results, blocked: after };
  },

  /** Re-verifies host/path, one form + one submit button, no unaccounted pre-filled control; throws SubmitGuardError BEFORE clicking. */
  async submit(pageArg: unknown): Promise<void> {
    const page = pageArg as Page;
    const button = await verifySubmittable(page);
    // Workable keeps the button disabled until its background Cloudflare check passes on its own. Wait; never solve it.
    const ready = await button.isEnabled({ timeout: 1000 }).catch(() => false) ||
      (await page.waitForFunction(() => {
        const b = (globalThis as any).document.querySelector('button[data-ui="apply-button"]');
        return !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      }, null, { timeout: 30000 }).then(() => true, () => false));
    if (!ready) throw new SubmitGuardError('the Submit button stayed disabled (the site\'s robot check did not clear on its own)');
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
    if (!WORKABLE_APPLY_HOSTS.includes(u.host) && u.protocol !== 'file:') return null;
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(/(thank you for (applying|your application)[^\n]*|your application (was|has been) (successfully )?(submitted|received|sent)[^\n]*|application (successfully )?(submitted|sent)[^\n]*)/i);
    const stillForm = (await page.locator(SUBMIT).count().catch(() => 0)) > 0;
    if (stillForm || !m) return null;
    return { confirmationText: m[0].trim(), referenceNumber: null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};
