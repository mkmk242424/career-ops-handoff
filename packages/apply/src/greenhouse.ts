import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectAts } from '@career-ops/core';
import { matchLocationOption } from './location.ts';

export { matchLocationOption };

// Greenhouse application adapter. extractForm reads the public job API (no browser); fill()
// drives the hosted form and reads every value back. fill() NEVER touches the submit button.

type GhValue = { label: string; value: string | number };
type GhField = { name: string; type: string; values?: GhValue[] };
type GhQuestion = { label: string; description?: string | null; required?: boolean; fields: GhField[] };
export interface GhJob {
  absolute_url?: string;
  questions?: GhQuestion[];
  location_questions?: GhQuestion[];
  compliance?: unknown;
  demographic_questions?: unknown;
  /** 'education_required' | 'education_optional' | 'education_hidden': the hosted form's School / Degree section. */
  education?: string;
}

/**
 * The field to wait for before filling: one that is always rendered. Stored schemas need not keep the API order, and
 * the resume/cover "Enter manually" textareas (`*_text`) exist only after a click.
 */
export function formAnchorId(fields: Pick<FormField, 'id' | 'type'>[]): string | undefined {
  for (const id of ['first_name', 'email', 'last_name']) if (fields.some((f) => f.id === id)) return id;
  return fields.find((f) => f.type !== 'hidden' && f.type !== 'file' && !/_text$/.test(f.id))?.id ?? fields.find((f) => f.type !== 'hidden')?.id;
}

/** Greenhouse's fixed degree list (boards-api .../education/degrees). */
export const GH_DEGREES = [
  "High School", "Associate's Degree", "Bachelor's Degree", "Master's Degree", 'Master of Business Administration (M.B.A.)',
  'Juris Doctor (J.D.)', 'Doctor of Medicine (M.D.)', 'Doctor of Philosophy (Ph.D.)', "Engineer's Degree", 'Other',
];

const API = 'https://boards-api.greenhouse.io/v1/boards';

function stripHtml(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

function mapField(q: GhQuestion, f: GhField, group: string | null): FormField | null {
  if (f.type === 'input_hidden') return null;
  let type: FormField['type'];
  switch (f.type) {
    case 'input_text': type = f.name === 'email' ? 'email' : f.name === 'phone' ? 'tel' : 'text'; break;
    case 'textarea': type = 'textarea'; break;
    case 'input_file': type = 'file'; break;
    case 'multi_value_single_select': type = 'select'; break;
    case 'multi_value_multi_select': type = 'multiselect'; break;
    case 'checkbox': type = 'checkbox'; break;
    default: type = 'text';
  }
  return {
    id: f.name,
    label: q.label.replace(/\s+/g, ' ').trim(),
    description: stripHtml(q.description),
    type,
    required: q.required === true,
    options: (f.values ?? []).map((v) => ({ label: String(v.label), value: String(v.value) })),
    group,
  };
}

/** Best-effort mapping of EEOC/demographic sections (usually null; shape not verified on a live job). */
function mapDemographic(section: unknown): FormField[] {
  const out: FormField[] = [];
  const questions = Array.isArray(section) ? section : (section as { questions?: unknown[] } | null)?.questions;
  if (!Array.isArray(questions)) return out;
  for (const raw of questions) {
    const q = raw as { id?: number | string; label?: string; required?: boolean; type?: string; answer_options?: Array<{ id: number | string; label: string }>; fields?: GhField[] };
    if (q.fields) {
      for (const f of q.fields) {
        const m = mapField({ label: q.label ?? f.name, required: q.required, fields: [f] }, f, null);
        if (m) out.push(m);
      }
    } else if (q.id !== undefined && q.label) {
      out.push({
        id: `demographic_${q.id}`,
        label: q.label,
        description: null,
        type: q.type === 'multi_value_multi_select' ? 'multiselect' : 'select',
        required: q.required === true,
        options: (q.answer_options ?? []).map((o) => ({ label: o.label, value: String(o.id) })),
        group: null,
      });
    }
  }
  return out;
}

/** Pure mapping of the API payload (?questions=true) to a FormSchema. Exported for tests. */
export function mapGreenhouseJob(job: GhJob, jobUrl: string, applyUrl: string, fetchedAt = new Date().toISOString()): FormSchema {
  const fields: FormField[] = [];
  for (const q of job.questions ?? []) {
    const group = q.fields.length > 1 ? q.fields[0]!.name : null;
    for (const f of q.fields) {
      const m = mapField(q, f, group);
      if (m) fields.push(m);
    }
  }
  for (const q of job.location_questions ?? []) {
    for (const f of q.fields) {
      const m = mapField(q, f, null); // skips the hidden latitude/longitude
      if (m) fields.push(m);
    }
  }
  fields.push(...mapDemographic(job.compliance), ...mapDemographic(job.demographic_questions));
  // The hosted form's Education section (not in `questions`): a type-to-search School box and a Degree box.
  if (job.education === 'education_required' || job.education === 'education_optional') {
    const required = job.education === 'education_required';
    fields.push(
      { id: 'school--0', label: 'School', description: null, type: 'select', required, options: [], group: 'education' },
      { id: 'degree--0', label: 'Degree', description: null, type: 'select', required, options: GH_DEGREES.map((d) => ({ label: d, value: d })), group: 'education' },
    );
  }
  return { ats: 'greenhouse', jobUrl, applyUrl, source: 'api', fetchedAt, fields };
}

/**
 * Board slug + job id from whatever we have. Works from an applicationUrl alone (aggregator-discovered jobs):
 *   boards.greenhouse.io/<slug>/jobs/<id>, job-boards[.eu].greenhouse.io/<slug>/jobs/<id>,
 *   <host>/embed/job_app?for=<slug>&token=<id>, boards-api.greenhouse.io/v1/boards/<slug>/jobs/<id>.
 * Company-hosted pages (...?gh_jid=<id>) carry only the id, so the slug must come from the source config.
 * A Greenhouse-hosted URL wins over the config (the URL is what will actually be opened).
 */
export function parseJobRef(url: string, cfg: Record<string, unknown>, sourceJobId: string): { slug: string; id: string } {
  const slugCfg = (cfg.slug ?? cfg.boardToken ?? cfg.board) as string | undefined;
  const info = detectAts(url);
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  const digits = (v: string | null | undefined): string | undefined => (v && /^\d+$/.test(v) ? v : undefined);
  const idFromUrl = url.match(/\/jobs\/(\d+)/)?.[1] ?? digits(u?.searchParams.get('token')) ?? digits(u?.searchParams.get('gh_jid'));
  const slug = (info.kind === 'greenhouse' ? info.slug : undefined) ?? slugCfg;
  const id = idFromUrl ?? (/^\d+$/.test(sourceJobId) ? sourceJobId : (sourceJobId.match(/(\d+)$/)?.[1] ?? ''));
  if (!slug || !id) throw new Error(`cannot derive Greenhouse board/job id from ${url}`);
  return { slug, id };
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

const byId = (page: Page, id: string): Locator => page.locator(`[id="${id.replace(/"/g, '\\"')}"]`);
export const normText = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

export async function isCombobox(el: Locator): Promise<boolean> {
  return (await el.getAttribute('role')) === 'combobox';
}

/** Strip C0 control characters (and DEL). Anything typed key-by-key must never carry \r \n \t (Enter/Tab presses). */
export function stripControl(s: string, keepNewlines = false): string {
  return keepNewlines ? s.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '') : s.replace(/[\u0000-\u001f\u007f]/g, '');
}

// ── submit-time safety (F2/F5) ──────────────────────────────────────────────

/** Hosts of Greenhouse-hosted application pages. */
export const GREENHOUSE_APPLY_HOSTS: readonly string[] = ['boards.greenhouse.io', 'job-boards.greenhouse.io', 'job-boards.eu.greenhouse.io'];

/** Thrown by submit() BEFORE clicking when a guard fails. The submit stage treats it as a pre-click abort. */
export class SubmitGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubmitGuardError';
  }
}

/** Is the page on a Greenhouse application host, or exactly on the host of the approved apply URL? */
export function hostAllowed(pageUrl: string, approvedApplyUrl: string, hosts: readonly string[] = GREENHOUSE_APPLY_HOSTS): boolean {
  let host: string;
  let approvedHost: string;
  try {
    host = new URL(pageUrl).host;
    approvedHost = new URL(approvedApplyUrl).host;
  } catch {
    return false;
  }
  return hosts.includes(host) || host === approvedHost;
}

export const pathKey = (u: string): string => {
  const p = new URL(u);
  return `${p.protocol}//${p.host}${p.pathname}`;
};

export interface FillContext {
  applyUrl: string;
  /** Hosts this ATS serves its application pages from (plus exactly the approved apply host). */
  hosts: readonly string[];
  /** Locate the one application form/root and its single submit button (throws SubmitGuardError otherwise). */
  resolveForm: (page: Page, anchorId: string) => Promise<{ form: Locator; button: Locator }>;
  /** origin+path of the page when fill finished (a later change = the page navigated). */
  settledKey: string;
  /** Selector of the filled field that anchors the application form. */
  anchorId: string;
  /** ids and names of every control the package accounts for. */
  packageIds: Set<string>;
}
export const fillContexts = new WeakMap<object, FillContext>();

const SUBMIT_BUTTONS = 'button[type="submit"], input[type="submit"]';

/**
 * Find the application form (the one containing the anchor field) and return its single submit button.
 * Throws SubmitGuardError unless exactly one form and exactly one submit button match.
 */
async function applicationForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  const form = page.locator('form').filter({ has: byId(page, anchorId) });
  const forms = await form.count();
  if (forms !== 1) throw new SubmitGuardError(`expected exactly one application form containing #${anchorId}, found ${forms}`);
  const button = form.locator(SUBMIT_BUTTONS);
  const buttons = await button.count();
  if (buttons !== 1) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${buttons}`);
  return { form, button };
}

/** Visible, enabled, non-empty controls in the form that the package does not account for. */
export async function unexpectedPrefilled(form: Locator, packageIds: string[]): Promise<string[]> {
  return form.evaluate((root, ids) => {
    const g = globalThis as any;
    const known = new Set<string>(ids);
    const out: string[] = [];
    for (const el of Array.from(root.querySelectorAll('input, textarea, select')) as any[]) {
      const tag = String(el.tagName).toLowerCase();
      const type = String(el.type ?? '').toLowerCase();
      if (tag === 'input' && ['hidden', 'file', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
      if (el.disabled) continue;
      const r = el.getBoundingClientRect();
      const s = g.getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
      const id = el.id || '';
      const name = el.getAttribute('name') || '';
      if ((id && known.has(id)) || (name && known.has(name))) continue;
      // Ashby: controls live inside a [data-field-path] wrapper whose path is the package id.
      const fieldPath = el.closest('[data-field-path]')?.getAttribute('data-field-path') ?? '';
      if (fieldPath && known.has(fieldPath)) continue;
      // Forms without ids/names (Gem): the adapter tags each control it fills with data-co-f="<field id>".
      const tagged = el.getAttribute('data-co-f') ?? '';
      if (tagged && known.has(tagged)) continue;
      // Known benign: the phone country picker and CSRF-style tokens.
      if (/^(country|phone_country|country_code)$/i.test(id) || /^(country|phone_country|country_code)$/i.test(name)) continue;
      if (/csrf|authenticity_token|^_token$/i.test(name) || /csrf|authenticity_token/i.test(id)) continue;
      if (el.closest('.iti, [class*="iti__"], [class*="phone-country"], [class*="country-picker"]')) continue;
      let value = '';
      if (tag === 'select') {
        value = el.selectedIndex >= 0 && String(el.options[el.selectedIndex].value) !== '' ? String(el.options[el.selectedIndex].text) : '';
      } else if (type === 'checkbox' || type === 'radio') {
        value = el.checked ? 'checked' : '';
      } else {
        value = String(el.value ?? '').trim();
      }
      if (value !== '') out.push(id || name || `<${tag}${type ? ` type=${type}` : ''}>`);
    }
    return out;
  }, packageIds);
}

/**
 * Final pre-click verification. Throws SubmitGuardError (never clicks). Returns the button to click.
 * Checks: page host allowed, page did not navigate since fill, exactly one form/button, no unexpected pre-filled controls.
 */
export async function verifySubmittable(page: Page): Promise<Locator> {
  const ctx = fillContexts.get(page);
  if (!ctx) throw new SubmitGuardError('page was not filled by this adapter');
  const url = page.url();
  if (!hostAllowed(url, ctx.applyUrl, ctx.hosts)) throw new SubmitGuardError(`unexpected page host: ${(() => { try { return new URL(url).host; } catch { return url; } })()}`);
  if (pathKey(url) !== ctx.settledKey) throw new SubmitGuardError('page navigated between fill and click');
  const { form, button } = await ctx.resolveForm(page, ctx.anchorId);
  const extra = await unexpectedPrefilled(form, [...ctx.packageIds]);
  if (extra.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${extra.slice(0, 8).join(', ')}`);
  return button;
}

/** Same checks, as a value: null = fine, otherwise the abort reason. Used by the submit stage before arming. */
export async function guardSubmit(pageArg: unknown): Promise<string | null> {
  try {
    await verifySubmittable(pageArg as Page);
    return null;
  } catch (e) {
    if (e instanceof SubmitGuardError) return e.message;
    throw e;
  }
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

async function fillCombobox(page: Page, id: string, el: Locator, optionLabel: string): Promise<void> {
  await el.scrollIntoViewIfNeeded();
  await el.click();
  await el.pressSequentially(stripControl(optionLabel), { delay: 15 });
  const listboxId = await el.getAttribute('aria-controls');
  const scope = listboxId ? page.locator(`[id="${listboxId}"]`) : page;
  const options = scope.locator('[role="option"]');
  await options.first().waitFor({ state: 'visible', timeout: 4000 });
  const texts = await options.allTextContents();
  const idx = texts.findIndex((t) => normText(t) === normText(optionLabel));
  if (idx < 0) {
    await page.keyboard.press('Escape');
    throw new Error(`no exact option "${optionLabel}" in [${texts.slice(0, 8).join(' | ')}]`);
  }
  await options.nth(idx).click();
}

/**
 * Location autocomplete: pick ONLY an option whose full label equals the wanted value
 * (case-insensitive) or which starts with its "city, region" prefix. No match = clear the
 * field and throw (the field is then reported unfilled with an error, never a wrong city).
 */
async function pickLocationOption(page: Page, el: Locator, wanted: string): Promise<void> {
  const listboxId = await el.getAttribute('aria-controls');
  const scope = listboxId ? page.locator(`[id="${listboxId}"]`) : page;
  const options = scope.locator('[role="option"]');
  const shown = await options.first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false);
  const texts = shown ? await options.allTextContents() : [];
  const idx = matchLocationOption(texts, wanted);
  if (idx < 0) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await el.fill('');
    throw new Error(`no matching location option for "${wanted}" in [${texts.slice(0, 6).join(' | ')}]`);
  }
  await options.nth(idx).click();
}

async function readCombobox(el: Locator): Promise<string | null> {
  return el.evaluate((node) => {
    const root = node.closest('.select__control, [class*="select__control"]') ?? node.closest('[class*="select"]')?.parentElement ?? node.parentElement;
    const sv = root?.querySelector('.select__single-value, [class*="singleValue"]');
    return sv ? (sv.textContent ?? '').trim() : null;
  });
}

async function readBack(el: Locator, field: FormField): Promise<string | null> {
  const tag = await el.evaluate((n) => n.tagName.toLowerCase());
  if (field.type === 'file') return el.evaluate((n) => ((n as any).files?.[0]?.name ?? null));
  if (field.type === 'checkbox') return (await el.isChecked()) ? 'true' : 'false';
  if (tag === 'select') {
    return el.evaluate((n) => {
      const s = n as any;
      return s.selectedIndex >= 0 ? String(s.options[s.selectedIndex].text ?? '').trim() : null;
    });
  }
  if (await isCombobox(el)) {
    const v = await readCombobox(el);
    // The location autocomplete is a plain text input with role=combobox: its value is the selection.
    return v ?? (field.id === 'location' ? el.inputValue() : null);
  }
  return el.inputValue();
}

export type Block = { kind: 'captcha' | 'auth' | 'unsupported'; detail: string };

/** Detect a visible CAPTCHA challenge or login wall. Invisible reCAPTCHA badges do not count. */
export async function detectBlock(page: Page): Promise<Block | null> {
  // Challenge frames inside shadow roots (Cloudflare Turnstile) are invisible to the DOM query below; Playwright
  // still lists them. A box-sized, on-screen challenge frame is a human check.
  for (const f of page.frames?.() ?? []) {
    const url = f.url();
    if (!/challenges\.cloudflare\.com|hcaptcha\.com\/captcha|recaptcha\/(api2|enterprise)\/anchor/.test(url) || /size=invisible/.test(url)) continue;
    const box = await f.frameElement().then((e) => e.boundingBox()).catch(() => null);
    if (box && box.width >= 200 && box.height >= 40) return { kind: 'captcha', detail: /cloudflare/.test(url) ? 'Cloudflare "Verify you are human" checkbox' : 'visible CAPTCHA checkbox' };
  }
  return page.evaluate(() => {
    // The repo's tsconfig has no DOM lib; this callback runs in the browser.
    const g = globalThis as any;
    const document = g.document;
    const visible = (e: any) => {
      const r = e.getBoundingClientRect();
      const s = g.getComputedStyle(e);
      return r.width > 20 && r.height > 20 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const title = document.title.toLowerCase();
    if (/just a moment|attention required|access denied|are you human/.test(title)) return { kind: 'captcha' as const, detail: `bot-check page: "${document.title}"` };
    for (const f of document.querySelectorAll('iframe')) {
      const src = (f.getAttribute('src') ?? '').toLowerCase();
      const t = (f.getAttribute('title') ?? '').toLowerCase();
      const invisible = src.includes('size=invisible');
      const captcha = /hcaptcha|recaptcha|turnstile|challenges\.cloudflare|arkoselabs|funcaptcha/.test(src) || /captcha|challenge/.test(t);
      if (captcha && !invisible && visible(f)) return { kind: 'captcha' as const, detail: `visible CAPTCHA iframe (${src.slice(0, 80) || t})` };
    }
    for (const e of document.querySelectorAll('.h-captcha, .cf-turnstile, [data-captcha-challenge]')) {
      if (visible(e)) return { kind: 'captcha' as const, detail: 'visible CAPTCHA widget' };
    }
    // Cloudflare Turnstile draws its "Verify you are human" box in a shadow-rooted iframe; its response input sits in
    // the widget container, which is only box-sized when the checkbox is showing (invisible mode stays 0 x 0).
    for (const i of document.querySelectorAll('input[name="cf-turnstile-response"]')) {
      const box = i.parentElement;
      const r = box?.getBoundingClientRect();
      if (r && r.width >= 200 && r.height >= 40) return { kind: 'captcha' as const, detail: 'Cloudflare "Verify you are human" checkbox' };
    }
    const pw = document.querySelector('input[type="password"]');
    if (pw && visible(pw)) return { kind: 'auth' as const, detail: 'login form (password field) is showing' };
    // Greenhouse's post-submit human check: an emailed one-time code ("confirm you're a human"). Left to the person.
    const body = (document.body?.innerText ?? '').toLowerCase();
    if (/verification code was sent|enter the \d+-character code|confirm you(?:'|’)re a human/.test(body)) {
      return { kind: 'captcha' as const, detail: 'emailed security code to confirm a human is applying' };
    }
    return null;
  });
}

// ── adapter ─────────────────────────────────────────────────────────────────

/**
 * The URL whose form we fill and submit. Postings on Greenhouse-hosted boards use their own
 * page. Boards embedded on a company site (absolute_url = careers.example.com/...?gh_jid=...)
 * use Greenhouse's embed page instead, which serves the same application form on a Greenhouse
 * host — so we never fill or submit on a third-party domain, and hostAllowed() stays strict.
 */
export function greenhouseApplyUrl(slug: string, id: string | number, absoluteUrl: string | null): string {
  if (absoluteUrl) {
    try {
      const host = new URL(absoluteUrl).host;
      if (GREENHOUSE_APPLY_HOSTS.includes(host)) return absoluteUrl;
    } catch {
      // fall through to the embed URL
    }
  }
  return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(slug)}&token=${encodeURIComponent(String(id))}`;
}

export const greenhouseAdapter: AtsAdapter = {
  ats: 'greenhouse',

  matches(url: string): boolean {
    return detectAts(url).kind === 'greenhouse';
  },

  async extractForm(job): Promise<FormSchema> {
    const { slug, id } = parseJobRef(job.applicationUrl ?? job.url, job.sourceConfig, job.sourceJobId);
    const res = await fetch(`${API}/${encodeURIComponent(slug)}/jobs/${id}?questions=true`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`Greenhouse API ${res.status} for ${slug}/${id}`);
    const body = (await res.json()) as GhJob;
    return mapGreenhouseJob(body, job.url, greenhouseApplyUrl(slug, id, body.absolute_url ?? null));
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hostBlock = (): { kind: 'unsupported'; detail: string } | null =>
      hostAllowed(page.url(), schema.applyUrl) ? null : { kind: 'unsupported', detail: `unexpected page host: ${(() => { try { return new URL(page.url()).host; } catch { return page.url(); } })()}` };
    const badHost0 = hostBlock();
    if (badHost0) return { results, blocked: badHost0 };

    const firstId = formAnchorId(schema.fields);
    const early = await detectBlock(page);
    if (early) return { results, blocked: early };
    try {
      if (firstId) await byId(page, firstId).first().waitFor({ state: 'attached', timeout: 15000 });
    } catch {
      const late = await detectBlock(page);
      return { results, blocked: late ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    await page.waitForTimeout(500); // let the form hydrate
    const mid = await detectBlock(page);
    if (mid) return { results, blocked: mid };

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    for (const field of schema.fields) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      // The newer hosted form names the location autocomplete "candidate-location".
      let el = byId(page, field.id).first();
      if (field.id === 'location' && (await el.count()) === 0) el = byId(page, 'candidate-location').first();
      if (!rv || rv.value === null || rv.needsHuman) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        if (field.type === 'multiselect') {
          // A checkbox list: one box per option, id "<name>_<option value>" (name ends in "[]").
          const wanted = parseMulti(rv.value).map((v) => field.options.find((o) => o.value === v || normText(o.label) === normText(v))).filter((o) => o !== undefined);
          if (wanted.length === 0) throw new Error(`no listed option matches ${rv.value}`);
          const ticked: string[] = [];
          for (const o of wanted) {
            const box = byId(page, `${field.id}_${o.value}`).first();
            if ((await box.count()) === 0) throw new Error(`checkbox for "${o.label}" not found on page`);
            await box.scrollIntoViewIfNeeded();
            await box.check();
            if (await box.isChecked()) ticked.push(o.label);
          }
          const ok = ticked.length === wanted.length;
          results.push({ fieldId: field.id, filled: ok, readBack: ok ? rv.value : ticked.join(' | '), error: ok ? null : 'not every checkbox stayed checked' });
          continue;
        }
        if ((await el.count()) === 0) throw new Error('element not found on page');
        if (field.type === 'file') {
          const path = field.id.startsWith('cover') ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          await el.setInputFiles(path);
          // The hosted page replaces the <input> with the file name once the upload lands.
          const name = basename(path);
          const shown = page.getByText(name, { exact: true }).first();
          if ((await el.count()) === 0 || !(await el.evaluate((n) => !!(n as any).files?.length).catch(() => false))) {
            await shown.waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
          }
          const inputName = (await el.count()) > 0 ? await el.evaluate((n) => ((n as any).files?.[0]?.name ?? null)).catch(() => null) : null;
          const seen = inputName ?? ((await shown.isVisible().catch(() => false)) ? name : null);
          results.push({ fieldId: field.id, filled: seen !== null, readBack: seen, error: seen === null ? 'file name not shown after upload' : null });
          continue;
        } else if (field.type === 'select') {
          const label = field.options.find((o) => o.value === rv.value)?.label ?? rv.value;
          const tag = await el.evaluate((n) => n.tagName.toLowerCase());
          if (tag === 'select') await el.selectOption({ value: rv.value });
          else await fillCombobox(page, field.id, el, label);
        } else if (field.type === 'checkbox') {
          await el.setChecked(rv.value === 'true');
        } else {
          if (field.id === 'location' && (await isCombobox(el).catch(() => false))) {
            // The autocomplete searches by place name: "Markham" lists "Markham, Ontario, Canada", while the full
            // "Markham, ON, Canada" lists nothing. Type the city, then pick the option that is the same place.
            await el.click();
            await el.fill('');
            await el.pressSequentially(stripControl(rv.value.split(',')[0]!.trim()), { delay: 30 });
            await pickLocationOption(page, el, rv.value);
          } else {
            await el.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value));
          }
        }
        const rb = await readBack(el, field);
        results.push({ fieldId: field.id, filled: true, readBack: rb, error: null });
      } catch (e) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: (e as Error).message.split('\n')[0]! });
      }
    }
    const TEXT_LIKE = new Set(['text', 'textarea', 'email', 'tel', 'url', 'number']);
    // MyGreenhouse autofill (signed-in profile) can write into text boxes a moment AFTER we filled them (seen: the
    // email doubled as "ours + theirs"). Let it settle, then put back any plain text box the page changed.
    await page.waitForTimeout(1500);
    for (const r of results) {
      const field = schema.fields.find((f) => f.id === r.fieldId);
      const rv = values.find((v) => v.fieldId === r.fieldId);
      if (!r.filled || !field || !rv || rv.value === null || !TEXT_LIKE.has(field.type) || field.id === 'location') continue;
      const el = byId(page, field.id).first();
      if ((await el.count().catch(() => 0)) === 0) continue;
      if ((await el.evaluate((n) => n.tagName.toLowerCase()).catch(() => '')) === 'select') continue;
      const want = field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value);
      if ((await el.inputValue().catch(() => want)) === want) continue;
      await el.fill(want).catch(() => undefined);
      r.readBack = await readBack(el, field).catch(() => r.readBack);
    }
    // A challenge can appear mid-fill (after interaction): re-check before reporting success.
    const after = await detectBlock(page);
    const badHost1 = hostBlock();
    if (badHost1) return { results, blocked: badHost1 };
    // Remember what was filled so submit() can verify the page and scope the click to the same form.
    const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
    if (anchor) {
      const packageIds = new Set<string>();
      for (const v of values) if (v.value !== null && !v.needsHuman) packageIds.add(v.fieldId);
      if (packageIds.has('location')) packageIds.add('candidate-location');
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts: GREENHOUSE_APPLY_HOSTS, resolveForm: applicationForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
    }
    return { results, blocked: after };
  },

  /**
   * M5 only. Never called by fill()/rehearse. Re-verifies the page (host, no navigation, one form, one button,
   * no unexpected pre-filled controls) and throws SubmitGuardError BEFORE clicking if anything is off.
   */
  async submit(pageArg: unknown): Promise<void> {
    const page = pageArg as Page;
    const button = await verifySubmittable(page);
    await button.click();
  },

  async detectOutcome(pageArg: unknown): Promise<Evidence | null> {
    const page = pageArg as Page;
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(/(thank you for applying[^\n]*|your application has been (submitted|received)[^\n]*|application (submitted|received)[^\n]*)/i);
    const urlOk = /confirmation|thanks|submitted/i.test(basename(new URL(page.url()).pathname) + new URL(page.url()).search);
    if (!m && !urlOk) return null;
    const ref = body.match(/(?:reference|confirmation)[^\n:#]*[:#]\s*([A-Za-z0-9-]{4,})/i);
    return { confirmationText: m ? m[0].trim() : null, referenceNumber: ref ? ref[1]! : null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },

  async formRejected(pageArg: unknown): Promise<string[]> {
    const page = pageArg as Page;
    const ctx = fillContexts.get(page);
    if (!ctx) return [];
    try {
      const { form } = await applicationForm(page, ctx.anchorId); // the same form, still with its one submit button
      return await visibleFieldErrors(form);
    } catch {
      return [];
    }
  },
};

/** Visible per-field validation messages in a form ("School is required."): `[id$="-error"]`, `.error`, role=alert. */
export async function visibleFieldErrors(form: Locator): Promise<string[]> {
  return form.evaluate((root) => {
    const g = globalThis as any;
    const out: string[] = [];
    for (const el of Array.from(root.querySelectorAll('[id$="-error"], [id$="_error"], .error, .helper-text--error, [role="alert"]')) as any[]) {
      const r = el.getBoundingClientRect();
      const s = g.getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
      const t = String(el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t && t.length <= 160 && /\b(required|invalid|must|please (enter|select|provide|complete)|can ?not be blank|is not valid)\b/i.test(t) && !out.includes(t)) out.push(t);
    }
    return out;
  });
}

/**
 * Type a security code THE CANDIDATE supplied (they read it from their own email) into Greenhouse's "Security code"
 * boxes and press "Submit application" again. The agent never fetches the code itself.
 * Returns false when no code inputs are found.
 */
export async function enterSecurityCode(page: Page, code: string): Promise<boolean> {
  const value = code.replace(/\s+/g, '');
  if (!value) return false;
  const n: number = await page.evaluate(() => {
    // The repo's tsconfig has no DOM lib; this callback runs in the browser.
    const document = (globalThis as any).document;
    const visible = (el: any) => el.offsetParent !== null;
    const label = [...document.querySelectorAll('label, legend, div, span, p, h3, h4')].find((e: any) => /^\s*security code\s*\*?\s*$/i.test(e.textContent ?? ''));
    let scope: any = label?.parentElement ?? null;
    for (let i = 0; i < 4 && scope && scope.querySelectorAll('input').length === 0; i++) scope = scope.parentElement;
    const pool: any[] = scope ? [...scope.querySelectorAll('input')] : [...document.querySelectorAll('input[id*="security" i], input[name*="security" i], input[autocomplete="one-time-code"]')];
    const inputs = pool.filter((i) => i.type !== 'hidden' && visible(i));
    inputs.forEach((el, k) => el.setAttribute('data-co-code', String(k)));
    return inputs.length;
  });
  if (n === 0) return false;
  if (n === 1) {
    await page.locator('[data-co-code="0"]').fill(value);
  } else {
    // one box per character: type into the first (boxes usually auto-advance), then repair any box that did not take
    await page.locator('[data-co-code="0"]').click();
    await page.keyboard.type(value, { delay: 60 });
    for (let k = 0; k < Math.min(n, value.length); k++) {
      const box = page.locator(`[data-co-code="${k}"]`);
      if ((await box.inputValue().catch(() => '')) !== value[k]) await box.fill(value[k]!);
    }
  }
  await page.getByRole('button', { name: /submit application|submit/i }).last().click();
  return true;
}
