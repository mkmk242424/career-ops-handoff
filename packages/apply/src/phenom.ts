import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectBlock, fillContexts, normText, pathKey, stripControl, SubmitGuardError, unexpectedPrefilled } from './greenhouse.ts';
import { cvStructuredValue, degreeOption } from './workday-cv.ts';

// Phenom career-site apply adapter (jobs.rbc.com, jobs.bell.ca, ...). The job page's "Apply now" opens Phenom's own
// apply wizard on the employer's domain (/<cc>/<lang>/apply?jobSeqNo=<REQ>&step=<n>&stepname=<name>), built from
// plain, labelled form controls (native <select>, <input>, radio groups, a hidden resume <input type=file>) with a
// "Next" button per step and a "Submit" button on the last one.
//
// inspect (extractForm) walks the wizard WITHOUT submitting: required fields get format-valid placeholders only so
// the next step opens (a draft, overwritten by fill). fill re-walks from step 1 and fills every step with the
// approved values, stopping on the step that has the Submit button; submit clicks that one button after the guards.
// Nothing here evades anything: a CAPTCHA / bot check stops the run (blocked), never solved.

export const PHENOM_SELECTORS = {
  applyLink: 'a[data-ph-at-id="apply-link"], a[href*="/apply?jobSeqNo="], a[href*="hvhapply?jobSeqNo="]',
  next: 'button#next, button[name="next"]',
  nextName: /^(next|continue|save and continue|save & continue)$/i,
  submitName: /^(submit|submit application|submit my application|apply)$/i,
  error: '[role="alert"], .error-message, [id$="-error"], [class*="error-msg"], [class*="errorMessage"]',
  successText: /(thank you for (applying|your application|your interest)[^\n]*|your application (has been|was) (successfully )?(submitted|received)[^\n]*|application (successfully )?submitted[^\n]*)/i,
  appliedText: /you have already applied|already applied (to|for) this/i,
} as const;
const S = PHENOM_SELECTORS;
const MAX_STEPS = 10;

/** Phenom job URL: /<cc>/<lang>/job/<REQ...EXTERNAL<LANG><CC>>/<title>. */
export function parsePhenomUrl(url: string): { origin: string; base: string; jobSeqNo: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const segs = u.pathname.split('/').filter(Boolean);
  const seq = segs[2] === 'job' ? segs[3] : u.searchParams.get('jobSeqNo');
  if (!seq || !/^[A-Z0-9]+EXTERNAL[A-Z]{4}$/.test(seq)) return null;
  const base = segs[2] === 'job' || segs[2] === 'apply' || segs[2] === 'hvhapply' ? `/${segs[0]}/${segs[1]}` : '';
  return { origin: u.origin, base, jobSeqNo: seq };
}

// ── runtime ─────────────────────────────────────────────────────────────────

export interface PhenomRuntime {
  /** Run `fn` with a browser page (the worker wires its shared session manager here). */
  withPage: (<T>(fn: (page: Page) => Promise<T>) => Promise<T>) | null;
  stepDelayMs: number;
  /** A placeholder resume for inspect (never the real one; inspect never submits). */
  probeResume: () => string;
  /** cv.md text: work history / education rows are filled from it. */
  readCv: () => string;
}
let probePdf: string | null = null;
/** A one-page placeholder PDF for inspect walks (never uploaded with an application that is submitted). */
function defaultProbeResume(): string {
  if (probePdf) return probePdf;
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-phenom-probe-'));
  probePdf = join(dir, 'resume.pdf');
  writeFileSync(probePdf, '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  return probePdf;
}
let rt: PhenomRuntime = { withPage: null, stepDelayMs: 800, probeResume: defaultProbeResume, readCv: () => '' };
export function configurePhenom(patch: Partial<PhenomRuntime>): void {
  rt = { ...rt, ...patch };
}

export class PhenomWizardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PhenomWizardError';
  }
}

// ── scanning (runs in the browser) ──────────────────────────────────────────

export type PKind = 'text' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'file';
export interface PScanned {
  key: string; // name || id
  kind: PKind;
  type: FormField['type'];
  label: string;
  required: boolean;
  options: Array<{ label: string; value: string }>;
  current: string | null;
  /** The page flags this control (aria-invalid or an error message next to it). */
  invalid?: boolean;
  /** A type-ahead: the value only counts once one of its suggestions is picked. */
  typeahead?: boolean;
}
interface PScan {
  step: string;
  fields: PScanned[];
  errors: string[];
  heading: string;
}

function scanFn(errorSel: string): PScan {
  const g = globalThis as any;
  const doc = g.document;
  const norm = (s: unknown): string => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const shown = (el: any): boolean => {
    const r = el.getBoundingClientRect();
    const st = g.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const skip = (el: any): boolean => !!el.closest('#onetrust-consent-sdk, [id^="onetrust"], header, footer, nav, [role="dialog"][aria-label*="ookie"]');
  const labelOf = (el: any): string => {
    if (el.id) {
      const l = doc.querySelector(`label[for="${String(el.id).replace(/"/g, '\\"')}"]`);
      if (l && norm(l.textContent)) return norm(l.textContent);
    }
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((i: string) => norm(doc.getElementById(i)?.textContent)).filter(Boolean).join(' ');
      if (t) return t;
    }
    const wl = el.closest('label');
    if (wl && norm(wl.textContent)) return norm(wl.textContent);
    return norm(el.getAttribute('aria-label') || el.getAttribute('placeholder'));
  };
  const req = (el: any, label: string): boolean => el.required === true || el.getAttribute('aria-required') === 'true' || /\*\s*$/.test(label);
  const clean = (l: string): string => norm(l.replace(/\*/g, ' '));
  const bad = (el: any): boolean => {
    if (el.getAttribute('aria-invalid') === 'true') return true;
    const box = el.closest('div')?.parentElement;
    const err = box?.querySelector('[class*="error"], [role="alert"]');
    return !!err && shown(err) && norm(err.textContent) !== '';
  };
  const PLACEHOLDER_RE = /^(please select|select|select one|no selection|choose|choose one)?$/i;
  // "-- Please Select --" and friends: dashes around a placeholder word, or nothing at all.
  const PLACEHOLDER = { test: (t: string): boolean => PLACEHOLDER_RE.test(t.replace(/^[-\s–—]+|[-\s–—]+$/g, '')) };
  const out: PScanned[] = [];
  const seenRadio = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll('input, select, textarea')) as any[]) {
    if (skip(el) || el.disabled) continue;
    const tag = String(el.tagName).toLowerCase();
    const type = String(el.type || '').toLowerCase();
    if (tag === 'input' && ['hidden', 'submit', 'button', 'image', 'reset', 'search'].includes(type)) continue;
    // A resume input often has neither name nor id (RBC): it is the resume.
    // id first: some sites reuse one name on unrelated inputs (Bell: address, city and postal code are all name="lastName"). Radios group by name.
    const key = String((type === 'radio' ? el.getAttribute('name') || el.id : el.id || el.getAttribute('name')) || (type === 'file' ? 'resume' : ''));
    if (!key) continue;
    if (type === 'file') {
      // The resume input is hidden behind an "Upload resume" button.
      const label = labelOf(el) || 'Resume';
      const sec = el.closest('section, form, div');
      const name = norm(sec?.querySelector('[class*="file-name"], [class*="fileName"], [data-ph-at-id*="file"]')?.textContent);
      out.push({ key, kind: 'file', type: 'file', label: clean(label), required: key === 'resume' || req(el, label), options: [], current: el.files?.[0]?.name ?? (name || null) });
      continue;
    }
    if (!shown(el)) continue;
    if (type === 'radio') {
      if (seenRadio.has(key)) continue;
      seenRadio.add(key);
      const group = Array.from(doc.querySelectorAll(`input[type="radio"][name="${key.replace(/"/g, '\\"')}"]`)) as any[];
      const opts = group.map((r) => labelOf(r) || norm(r.value));
      const fs = el.closest('fieldset');
      // The question: a legend / aria label, else the text of the smallest block holding the whole group minus the options.
      let q = norm(fs?.querySelector('legend')?.textContent) || norm(doc.getElementById(fs?.getAttribute('aria-labelledby') || el.closest('[role="radiogroup"]')?.getAttribute('aria-labelledby') || '')?.textContent);
      // A one-word "label" ("jsqData") is an internal name in a hidden legend, not the question.
      if (!/\s/.test(q)) q = '';
      if (!q) {
        let box = el.parentElement;
        while (box && !group.every((r) => box.contains(r))) box = box.parentElement;
        for (let up = 0; box && up < 3 && !q; up++, box = box.parentElement) {
          let t = norm(box.innerText);
          for (const o of opts) t = norm(t.split(o).join(' '));
          q = t.length > 3 ? t.slice(0, 300) : '';
        }
      }
      q = q || key;
      const checked = group.findIndex((r) => r.checked);
      out.push({ key, kind: 'radio', type: 'radio', label: clean(q), required: req(group[0], q) || group.some((r) => r.required), options: opts.map((o) => ({ label: o, value: o })), current: checked >= 0 ? opts[checked]! : null, invalid: bad(group[0]) });
      continue;
    }
    const label = labelOf(el);
    if (type === 'checkbox') {
      out.push({ key, kind: 'checkbox', type: 'checkbox', label: clean(label), required: req(el, label), options: [], current: el.checked ? 'true' : null, invalid: bad(el) });
      continue;
    }
    if (tag === 'select') {
      const opts = (Array.from(el.options) as any[]).map((o) => norm(o.text)).filter((t) => t && !PLACEHOLDER.test(t));
      const cur = el.selectedIndex >= 0 ? norm(el.options[el.selectedIndex].text) : '';
      out.push({ key, kind: 'select', type: 'select', label: clean(label), required: req(el, label), options: opts.map((o) => ({ label: o, value: o })), current: cur && !PLACEHOLDER.test(cur) ? cur : null, invalid: bad(el) });
      continue;
    }
    const t: FormField['type'] = tag === 'textarea' ? 'textarea' : type === 'email' ? 'email' : type === 'tel' ? 'tel' : type === 'number' ? 'number' : type === 'date' ? 'date' : 'text';
    out.push({ key, kind: tag === 'textarea' ? 'textarea' : 'text', type: t, label: clean(label), required: req(el, label), options: [], current: norm(el.value) || null, invalid: bad(el), typeahead: el.getAttribute('data-attribute') === 'asyncTypeahead' || (el.getAttribute('aria-haspopup') === 'listbox' && !!el.getAttribute('aria-owns')) });
  }
  const errors = (Array.from(doc.querySelectorAll(errorSel)) as any[]).filter((e) => shown(e) && !skip(e)).map((e) => norm(e.textContent)).filter(Boolean).slice(0, 10);
  const params = new URL(g.location.href).searchParams;
  const heading = norm((Array.from(doc.querySelectorAll('main h1, main h2, form h2, h2')) as any[]).find(shown)?.textContent);
  return { step: params.get('stepname') || params.get('step') || heading, fields: out, errors, heading };
}

const scan = (page: Page): Promise<PScan> => page.evaluate(scanFn as never, S.error) as Promise<PScan>;

const sel = (key: string): string => `[name="${key.replace(/(["\\])/g, '\\$1')}"], [id="${key.replace(/(["\\])/g, '\\$1')}"]`;
// The visible control: pages also carry hidden inputs with the same name (a job-alert e-mail box, for one).
const byId = (key: string): string => `[id="${key.replace(/(["\\])/g, '\\$1')}"]`;
const ctl = (page: Page, key: string): Locator => {
  // The element whose id is the key wins over others that merely share it as a name.
  const exact = page.locator(byId(key)).filter({ visible: true });
  return exact.or(page.locator(`[name="${key.replace(/(["\\])/g, '\\$1')}"]:not([id])`).filter({ visible: true })).first();
};
const fileCtl = (page: Page, key: string): Locator =>
  key === 'resume' ? page.locator('input[type="file"]:is([name="resume"], [id="resume"], :not([name]):not([id]), [name=""]:not([id]))').first() : page.locator(`input[type="file"]:is(${sel(key)})`).first();

/** Native alert()s ("Resume upload is mandatory") block the page: record their text as step errors and dismiss them. */
const alerts = new WeakMap<Page, string[]>();
function watchDialogs(page: Page): void {
  if (alerts.has(page)) return;
  alerts.set(page, []);
  page.on('dialog', (d) => {
    if (process.env.CAREER_OPS_WD_DEBUG) console.log('[phenom alert]', d.message());
    alerts.get(page)!.push(d.message());
    void d.dismiss().catch(() => undefined);
  });
}
const takeAlerts = (page: Page): string[] => alerts.get(page)?.splice(0) ?? [];

/** The cookie banner sits over the wizard's footer buttons: close it. */
async function dismissCookies(page: Page): Promise<void> {
  const b = await firstVisible(page.locator('#onetrust-reject-all-handler, #onetrust-close-btn-handler, button.onetrust-close-btn-handler, #onetrust-accept-btn-handler'));
  if (b) await b.click({ timeout: 3000 }).catch(() => undefined);
}
/**
 * Work-history / education rows (experienceData[0].title, educationData[0].schoolName ...) get the structured ids the
 * resolver fills from cv.md (s<step>:exp1.title, s<step>:edu1.school ...); every other control is <stepname>:<key>.
 */
const STRUCT: Record<string, string> = {
  title: 'title', jobTitle: 'title', companyName: 'company', company: 'company', location: 'location', description: 'desc',
  'fromTo.startDate': 'from', 'fromTo.endDate': 'to', 'fromTo.currentlyWorkHere': 'current', startDate: 'from', endDate: 'to', currentlyWorkHere: 'current',
  schoolName: 'school', school: 'school', degree: 'degree', fieldOfStudy: 'field', firstYearAttended: 'from', lastYearAttended: 'to',
};
export function structuredOf(key: string): { kind: 'exp' | 'edu'; n: number; key: string } | null {
  const m = /^(experienceData|educationData)\[(\d+)\]\.(.+)$/.exec(key);
  if (!m) return null;
  const k = STRUCT[m[3]!];
  return k ? { kind: m[1] === 'experienceData' ? 'exp' : 'edu', n: Number(m[2]) + 1, key: k } : null;
}
const fieldId = (step: string, key: string, n = 0): string => {
  const s = structuredOf(key);
  if (key === 'resume') return 'resume'; // one resume input, present on every step
  return s ? `s${n}:${s.kind}${s.n}.${s.key}` : `${step}:${key}`;
};

// ── wizard primitives ───────────────────────────────────────────────────────

async function firstVisible(l: Locator): Promise<Locator | null> {
  const n = await l.count();
  for (let i = 0; i < n; i++) if (await l.nth(i).isVisible().catch(() => false)) return l.nth(i);
  return null;
}
const nextButton = async (page: Page) => (await firstVisible(page.locator(S.next))) ?? (await firstVisible(page.getByRole('button', { name: S.nextName })));
const submitButtons = (page: Page) => page.getByRole('button', { name: S.submitName });
async function atFinal(page: Page): Promise<boolean> {
  return (await nextButton(page)) === null && (await firstVisible(submitButtons(page))) !== null;
}

async function checkBlocked(page: Page): Promise<void> {
  const b = await detectBlock(page);
  if (b) throw Object.assign(new PhenomWizardError(`${b.kind}: ${b.detail}`), { block: b });
}

/** Job page (or apply URL) -> Phenom apply wizard, step 1. */
async function openWizard(page: Page, jobUrl: string): Promise<void> {
  watchDialogs(page);
  await page.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
  await dismissCookies(page);
  if (!/\/apply\?/.test(page.url())) {
    const link = await firstVisible(page.locator(S.applyLink));
    if (!link) throw new PhenomWizardError('no "Apply now" link on the job page (closed, or not a Phenom apply flow)');
    await link.click({ timeout: 8000 });
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await checkBlocked(page);
    const body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    if (S.appliedText.test(body)) throw new PhenomWizardError('already applied to this job');
    if (/\/apply\?/.test(page.url()) && ((await nextButton(page)) || (await atFinal(page)))) {
      await page.waitForTimeout(500);
      return;
    }
    // Phenom can hand off to the employer's ATS (Workday, SuccessFactors...): not this adapter's flow.
    if (!new URL(page.url()).host.endsWith(new URL(jobUrl).host.split('.').slice(-2).join('.'))) {
      throw new PhenomWizardError(`the apply flow left the career site for ${new URL(page.url()).host}`);
    }
    await page.waitForTimeout(400);
  }
  throw new PhenomWizardError('the apply wizard did not open');
}

async function advance(page: Page): Promise<{ advanced: boolean; errors: string[] }> {
  const before = await scan(page);
  await dismissCookies(page);
  const btn = await nextButton(page);
  if (!btn) return { advanced: false, errors: ['no Next button'] };
  const sig = `${page.url()}|${before.fields.map((f) => f.key).join(',')}`;
  if (process.env.CAREER_OPS_WD_DEBUG) console.log('[phenom next]', page.url(), before.fields.filter((f) => f.required && f.current === null).map((f) => f.key));
  await btn.click({ timeout: 8000 });
  const start = Date.now();
  let errors: string[] = [];
  while (Date.now() - start < 15_000) {
    await page.waitForTimeout(300);
    await checkBlocked(page);
    const s = await scan(page).catch(() => null);
    if (!s) continue;
    if (`${page.url()}|${s.fields.map((f) => f.key).join(',')}` !== sig && (s.fields.length > 0 || (await atFinal(page)))) return { advanced: true, errors: [] };
    errors = [...s.errors, ...takeAlerts(page)];
    if (errors.length > 0 && Date.now() - start > 1500) return { advanced: false, errors };
  }
  return { advanced: false, errors: [...errors, ...takeAlerts(page)] };
}

const NEUTRAL = /^(no|none|decline|prefer not|i do not|i don'?t|not applicable|other)\b/i;

function probeValue(f: PScanned): string | null {
  const l = f.label;
  switch (f.kind) {
    case 'file':
      return 'probe';
    case 'select':
    case 'radio':
      if (/country/i.test(l) && f.options.some((o) => /^canada/i.test(o.label))) return f.options.find((o) => /^canada/i.test(o.label))!.label;
      return (f.options.find((o) => NEUTRAL.test(o.label)) ?? f.options[0])?.label ?? null;
    case 'checkbox':
      return 'true';
    default:
      if (f.type === 'email' || /e-?mail/i.test(l)) return 'probe@example.com';
      if (f.type === 'tel' || /phone/i.test(l)) return '4165550100';
      if (/postal|zip/i.test(l)) return 'M5H 1H1';
      if (/city/i.test(l)) return 'Toronto';
      if (/address/i.test(l)) return '1 Main Street';
      if (/first name|given name/i.test(l)) return 'Alex';
      if (/last name|family name|surname/i.test(l)) return 'Taylor';
      if (/\bname\b/i.test(l)) return 'Alex Taylor';
      if (/salary|compensation|pay\b|amount/i.test(l)) return '100000';
      if (/how many|number of|years/i.test(l)) return '1';
      if (/date/i.test(f.key)) {
        // Month pickers (work / education rows) take MM/YYYY.
        const d = new Date();
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear() - 1}`;
      }
      if (f.type === 'date' || /date/i.test(l)) {
        const d = new Date(Date.now() + 30 * 86_400_000);
        return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
      }
      return 'N/A';
  }
}

/**
 * A date answer as YYYY-MM-DD for native date inputs: MM/DD/YYYY, ISO, or a relative availability answer
 * ("Two weeks after an offer is accepted" -> today + 14 days, "immediately" -> today). null = not a date.
 */
export function isoDate(value: string, now = new Date()): string | null {
  const v = value.trim();
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return v;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, six: 6, eight: 8 };
  m = /\b(\d+|one|two|three|four|six|eight)\s*(week|month)s?\b/i.exec(v);
  if (m) {
    const k = Number(m[1]) || words[m[1]!.toLowerCase()]!;
    const d = new Date(now);
    if (/month/i.test(m[2]!)) d.setMonth(d.getMonth() + k);
    else d.setDate(d.getDate() + 7 * k);
    return iso(d);
  }
  if (/\b(immediately|asap|right away|now)\b/i.test(v)) return iso(now);
  return null;
}

/** Institutions known by an older / official name in school directories (same school, renamed). */
const SCHOOL_ALIASES: Record<string, string[]> = {
  'ontario tech university': ['University of Ontario Institute of Technology', 'UOIT'],
  'toronto metropolitan university': ['Ryerson University'],
  'university of toronto': ['University of Toronto - St. George', 'University of Toronto St. George'],
};

/**
 * Pick a type-ahead suggestion that IS the value (or a known former name of it): never a different entity. Tries
 * the full value, then each alias, then the value's first words as a query (matching still requires equality).
 * `anyOk` (inspect probes only): fall back to the first suggestion of the value's first word.
 */
async function pickTypeahead(page: Page, el: Locator, value: string, anyOk: boolean): Promise<string> {
  const owns = await el.getAttribute('aria-owns', { timeout: 2000 }).catch(() => null);
  const menu = owns ? page.locator(`[id="${owns}"]`) : page.locator('[role="listbox"]').filter({ visible: true }).last();
  const items = menu.locator('[role="option"], a.dropdown-item');
  const names = [value, ...(SCHOOL_ALIASES[normText(value)] ?? [])];
  const wanted = new Set(names.map(normText));
  const words = value.split(/\s+/);
  const queries = [...names, words.slice(0, 2).join(' '), words[0]!].filter((q, i, a) => q && a.indexOf(q) === i);
  for (const q of queries) {
    await el.click({ timeout: 5000 });
    await el.fill('');
    await el.pressSequentially(stripControl(q), { delay: 40 });
    await page.waitForTimeout(1800);
    const texts = (await items.allInnerTexts().catch(() => [] as string[])).map((t) => t.replace(/\s+/g, ' ').trim());
    let i = texts.findIndex((t) => wanted.has(normText(t)));
    if (i < 0 && anyOk && q === words[0]) i = texts.findIndex((t) => t && !/no matches/i.test(t));
    if (i >= 0) {
      await items.nth(i).click({ timeout: 5000 });
      await page.waitForTimeout(300);
      return (await el.inputValue()).trim();
    }
  }
  await el.fill('').catch(() => undefined);
  await page.keyboard.press('Escape').catch(() => undefined);
  throw new Error(`no suggestion that is "${value}"`);
}

async function readNow(page: Page, f: PScanned): Promise<string | null> {
  const s = await scan(page);
  return s.fields.find((x) => x.key === f.key)?.current ?? null;
}

async function fillOne(page: Page, f: PScanned, value: string, files: { resumePath: string; coverLetterPath?: string }, probe = false): Promise<FieldFillResult & { key: string }> {
  const base = { fieldId: f.key, key: f.key };
  try {
    // An open date picker overlays the controls below it.
    if (await page.locator('.react-datepicker').first().isVisible().catch(() => false)) await page.keyboard.press('Escape').catch(() => undefined);
    const el = ctl(page, f.key);
    switch (f.kind) {
      case 'file': {
        const path = /cover/i.test(f.label) ? files.coverLetterPath ?? value : files.resumePath || value;
        await fileCtl(page, f.key).setInputFiles(path, { timeout: 15000 });
        const name = basename(path);
        const shown = await page.getByText(name).first().waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false);
        // The site parses the resume into the form and rewrites fields when it is done: let that finish first.
        await page.waitForTimeout(4000);
        return { ...base, filled: shown, readBack: shown ? name : null, error: shown ? null : 'file name not shown after upload' };
      }
      case 'select': {
        const opt = f.options.find((o) => normText(o.label) === normText(value));
        if (!opt) throw new Error(`no option "${value}" in [${f.options.slice(0, 8).map((o) => o.label).join(' | ')}]`);
        await el.selectOption({ label: opt.label }, { timeout: 8000 });
        // Province / state lists reload after a country is chosen: let them settle before the next field.
        if (/country/i.test(f.label) && !/phone/i.test(f.label)) await page.waitForTimeout(2000);
        break;
      }
      case 'radio': {
        const group = page.locator(`input[type="radio"][name="${f.key.replace(/(["\\])/g, '\\$1')}"]`);
        const i = f.options.findIndex((o) => normText(o.label) === normText(value));
        if (i < 0) throw new Error(`no radio option "${value}"`);
        await group.nth(i).check({ force: true, timeout: 5000 });
        break;
      }
      case 'checkbox':
        // Styled checkboxes hide the real <input> behind a custom box: address it directly.
        await page.locator(sel(f.key)).first().setChecked(/^(true|yes|checked|1)$/i.test(value.trim()), { force: true, timeout: 5000 });
        break;
      default: {
        // react-datepicker month pickers ignore typing: choose the year in its header, then the month cell.
        const my = /^(\d{1,2})\/(\d{4})$/.exec(value.trim()) ?? (/^(\d{4})$/.exec(value.trim()) ? [value, '1', value.trim()] : null);
        if (my && (await el.evaluate((e: any) => !!e.closest('.react-datepicker-wrapper')).catch(() => false))) {
          await el.click({ timeout: 5000 });
          const dp = page.locator('.react-datepicker').filter({ visible: true }).first();
          await dp.waitFor({ state: 'visible', timeout: 4000 });
          await dp.locator('select').first().selectOption(String(my[2]), { timeout: 4000 });
          await page.waitForTimeout(250);
          await dp.locator('.react-datepicker__month-text').nth(Number(my[1]) - 1).click({ timeout: 4000 });
          await page.waitForTimeout(300);
          const got = (await el.inputValue()).trim();
          const want = `${String(my[1]).padStart(2, '0')}/${my[2]}`;
          return { ...base, filled: got !== '', readBack: got === want ? value : got || null, error: got === '' ? 'date not set' : null };
        }
        if (f.type === 'date' && (await el.getAttribute('type').catch(() => null)) === 'date') {
          const iso = isoDate(value);
          if (!iso) throw new Error(`cannot read "${value}" as a date`);
          await el.fill(iso, { timeout: 8000 });
          await el.blur().catch(() => undefined);
          const got = (await el.inputValue()).trim();
          return { ...base, filled: got !== '', readBack: got === iso ? value : got || null, error: got === '' ? 'date not set' : null };
        }
        const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
        if (mdy && (await el.evaluate((e: any) => !!e.closest('.react-datepicker-wrapper')).catch(() => false))) {
          // Day pickers: typing is accepted by most; otherwise pick year / month in the header and click the day.
          await el.click({ timeout: 5000 });
          await el.fill(value.trim()).catch(() => undefined);
          await page.keyboard.press('Enter').catch(() => undefined);
          await page.waitForTimeout(300);
          let got = (await el.inputValue()).trim();
          if (!got) {
            await el.click({ timeout: 5000 });
            const dp = page.locator('.react-datepicker').filter({ visible: true }).first();
            await dp.waitFor({ state: 'visible', timeout: 4000 });
            const sels = dp.locator('select');
            const ns = await sels.count();
            for (let k = 0; k < ns; k++) {
              const opts = await sels.nth(k).locator('option').allInnerTexts();
              if (opts.includes(mdy[3]!)) await sels.nth(k).selectOption(mdy[3]!);
              else if (opts.length === 12) await sels.nth(k).selectOption({ index: Number(mdy[1]) - 1 });
            }
            await dp.locator(`.react-datepicker__day--0${mdy[2]!.padStart(2, '0')}:not(.react-datepicker__day--outside-month)`).first().click({ timeout: 4000 });
            await page.waitForTimeout(300);
            got = (await el.inputValue()).trim();
          }
          if (await page.locator('.react-datepicker').first().isVisible().catch(() => false)) await page.keyboard.press('Escape').catch(() => undefined);
          const norm2 = (s: string) => s.split('/').map((p) => p.replace(/^0+(?=\d)/, '')).join('/');
          return { ...base, filled: got !== '', readBack: norm2(got) === norm2(value.trim()) ? value : got || null, error: got === '' ? 'date not set' : null };
        }
        if (f.typeahead) {
          const got = await pickTypeahead(page, el, value, probe);
          // A former name of the same school reads back as the approved value.
          const same = normText(got) === normText(value) || (SCHOOL_ALIASES[normText(value)] ?? []).some((a) => normText(a) === normText(got));
          return { ...base, filled: true, readBack: same ? value : got, error: null };
        }
        const phone = f.type === 'tel' || /phone number/i.test(f.label);
        await el.fill(phone ? value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') : stripControl(value, f.kind === 'textarea'), { timeout: 8000 });
        await el.blur().catch(() => undefined);
        if (phone) {
          const got = (await el.inputValue()).replace(/\D/g, '');
          const want = value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
          return { ...base, filled: true, readBack: got === want ? value : got, error: null };
        }
      }
    }
    await page.waitForTimeout(150);
    return { ...base, filled: true, readBack: await readNow(page, f), error: null };
  } catch (e) {
    return { ...base, filled: false, readBack: null, error: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 200) };
  }
}

/** Fill the required empty fields of the current step with placeholders (inspect only), re-scanning for revealed ones. */
async function probeStep(page: Page, n: number): Promise<void> {
  const cv = rt.readCv();
  const done = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const s = await scan(page);
    // Work / education rows are filled from cv.md even when not marked required (their dates are validated anyway).
    const cvHit = (f: PScanned) => (structuredOf(f.key) ? cvStructuredValue(cv, fieldId(s.step, f.key, n)) : null);
    const isCurrentJob = (f: PScanned) => {
      const st = structuredOf(f.key);
      return st?.kind === 'exp' && st.key === 'to' && cvStructuredValue(cv, `s${n}:exp${st.n}.current`)?.value === 'true';
    };
    const wanted = s.fields.filter((f) => !done.has(f.key) && !isCurrentJob(f) && ((f.required && f.current === null) || f.invalid || (f.current === null && cvHit(f) !== null)));
    // Checkboxes first: "I currently work here" removes the end-date picker that would otherwise be demanded.
    const next = wanted.find((f) => f.kind === 'file') ?? wanted.find((f) => f.kind === 'checkbox') ?? wanted[0];
    if (!next) return;
    done.add(next.key);
    const hit = cvHit(next);
    let v = hit?.value ?? probeValue(next);
    if (hit && next.kind === 'select') v = (/degree/i.test(next.label) ? degreeOption(hit.value, next.options) : next.options.find((o) => normText(o.label) === normText(hit.value)))?.label ?? probeValue(next);
    if (v === null) continue;
    const r = await fillOne(page, next, v, { resumePath: rt.probeResume() }, true);
    if (process.env.CAREER_OPS_WD_DEBUG) console.log('[phenom probe]', n, next.key, next.kind, JSON.stringify(v).slice(0, 40), JSON.stringify(r).slice(0, 160));
  }
}

const STRUCT_LABEL: Record<string, string> = { title: 'Job title', company: 'Company', location: 'Location', desc: 'Description', from: 'From (MM/YYYY)', to: 'To (MM/YYYY)', current: 'I currently work here', school: 'School', degree: 'Degree', field: 'Field of study' };
function toFormField(step: string, n: number, f: PScanned): FormField {
  const s = structuredOf(f.key);
  // Date pickers are labelled by their live region ("Date picker opened..."): name work / education rows plainly.
  const label = s ? `${s.kind === 'exp' ? 'Work experience' : 'Education'} ${s.n}: ${STRUCT_LABEL[s.key] ?? s.key}` : f.label || f.key;
  return { id: fieldId(step, f.key, n), label, description: null, type: f.type, required: f.required, options: f.options, group: step };
}

async function inspectWalk(page: Page, jobUrl: string): Promise<FormField[]> {
  await openWizard(page, jobUrl);
  const out: FormField[] = [];
  const seen = new Set<string>();
  for (let n = 1; n <= MAX_STEPS; n++) {
    await checkBlocked(page);
    if (await atFinal(page)) {
      // The last step can still hold questions (acknowledgements): record them, never press Submit.
      const s = await scan(page);
      for (const f of s.fields) if (!seen.has(fieldId(s.step, f.key, n))) out.push(toFormField(s.step, n, f));
      return out;
    }
    await probeStep(page, n);
    const s = await scan(page);
    for (const f of s.fields) {
      const id = fieldId(s.step, f.key, n);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(toFormField(s.step, n, f));
    }
    await page.waitForTimeout(rt.stepDelayMs);
    let r = await advance(page);
    // Dependent lists reload after an answer (Province after Country): re-probe what the page flags and retry.
    for (let t = 0; t < 2 && !r.advanced; t++) {
      await page.waitForTimeout(1000);
      await probeStep(page, n);
      r = await advance(page);
    }
    if (!r.advanced) throw new PhenomWizardError(`step ${n} (${s.step}) did not advance: ${r.errors.join('; ') || 'no change after Next'}`);
  }
  throw new PhenomWizardError(`more than ${MAX_STEPS} steps`);
}

// ── submit guard ────────────────────────────────────────────────────────────

async function phenomForm(page: Page): Promise<{ form: Locator; button: Locator }> {
  if (await nextButton(page)) throw new SubmitGuardError('the wizard is not on its final step (a Next button is still showing)');
  const buttons = submitButtons(page);
  const visible: Locator[] = [];
  for (let i = 0; i < (await buttons.count()); i++) if (await buttons.nth(i).isVisible().catch(() => false)) visible.push(buttons.nth(i));
  if (visible.length !== 1) throw new SubmitGuardError(`expected exactly one Submit button, found ${visible.length}`);
  const form = page.locator('form').filter({ has: visible[0]! });
  return { form: (await form.count()) === 1 ? form : page.locator('main').first(), button: visible[0]! };
}

// ── adapter ─────────────────────────────────────────────────────────────────

export const phenomAdapter: AtsAdapter = {
  ats: 'phenom',

  matches(url: string): boolean {
    return parsePhenomUrl(url) !== null;
  },

  async extractForm(job): Promise<FormSchema> {
    const url = job.applicationUrl ?? job.url;
    const ref = parsePhenomUrl(url);
    if (!ref) throw new Error(`not a Phenom posting: ${url}`);
    if (!rt.withPage) throw new Error('Phenom adapter has no browser configured');
    const fields = await rt.withPage((page) => inspectWalk(page, url));
    return { ats: 'phenom', jobUrl: job.url, applyUrl: url, source: 'browser', fetchedAt: new Date().toISOString(), fields };
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    try {
      await openWizard(page, schema.applyUrl);
    } catch (e) {
      const block = (e as { block?: { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } }).block;
      return { results, blocked: block ?? { kind: 'unsupported', detail: (e as Error).message } };
    }
    const byId = new Map(values.map((v) => [v.fieldId, v]));
    const handled = new Set<string>();
    const domKeys = new Set<string>();
    for (let n = 1; n <= MAX_STEPS; n++) {
      const b = await detectBlock(page);
      if (b) return { results, blocked: b };
      // Fill until the step stops revealing new fields (answers can reveal follow-ups).
      for (let pass = 0; pass < 4; pass++) {
        const s = await scan(page);
        let any = false;
        // The resume first: its parse rewrites the other fields.
        for (const f of [...s.fields].sort((a, b) => Number(b.kind === 'file') - Number(a.kind === 'file'))) {
          const id = fieldId(s.step, f.key, n);
          if (handled.has(id)) continue;
          const rv: ResolvedField | undefined = byId.get(id);
          handled.add(id);
          if (!rv || rv.value === null || rv.needsHuman) {
            if (schema.fields.some((x) => x.id === id)) results.push({ fieldId: id, filled: false, readBack: null, error: null });
            else if (f.required && f.current === null) results.push({ fieldId: id, filled: false, readBack: null, error: 'required field not in the approved package' });
            continue;
          }
          any = true;
          domKeys.add(f.key);
          const r = await fillOne(page, f, rv.value, files);
          results.push({ fieldId: id, filled: r.filled, readBack: r.readBack, error: r.error });
        }
        if (!any) break;
      }
      if (await atFinal(page)) break;
      let r = await advance(page);
      for (let t = 0; t < 2 && !r.advanced; t++) {
        // Re-apply this step's values: a dependent list may have reloaded after an earlier answer and dropped one.
        await page.waitForTimeout(1000);
        const s2 = await scan(page);
        for (const f of s2.fields) {
          const id = fieldId(s2.step, f.key, n);
          const rv = byId.get(id);
          if (!rv || rv.value === null || rv.needsHuman || !(f.invalid || f.current === null)) continue;
          const rr = await fillOne(page, f, rv.value, files);
          const k = results.findIndex((x) => x.fieldId === id);
          const entry = { fieldId: id, filled: rr.filled, readBack: rr.readBack, error: rr.error };
          if (k >= 0) results[k] = entry;
          else results.push(entry);
        }
        r = await advance(page);
      }
      if (!r.advanced) return { results, blocked: { kind: 'unsupported', detail: `step ${n} did not advance: ${r.errors.join('; ') || 'no change after Next'}` } };
    }
    if (!(await atFinal(page))) return { results, blocked: { kind: 'unsupported', detail: 'did not reach the final (Submit) step' } };
    const packageIds = domKeys;
    const anchor = results.find((r) => r.filled);
    if (anchor) {
      fillContexts.set(page, {
        applyUrl: schema.applyUrl,
        hosts: [new URL(schema.applyUrl).host],
        resolveForm: async (p) => phenomForm(p),
        settledKey: pathKey(page.url()),
        anchorId: anchor.fieldId,
        packageIds,
      });
    }
    return { results, blocked: await detectBlock(page) };
  },

  async submit(pageArg: unknown): Promise<void> {
    const page = pageArg as Page;
    const ctx = fillContexts.get(page);
    if (!ctx) throw new SubmitGuardError('page was not filled by this adapter');
    if (new URL(page.url()).host !== new URL(ctx.applyUrl).host) throw new SubmitGuardError(`unexpected page host: ${new URL(page.url()).host}`);
    if (pathKey(page.url()) !== ctx.settledKey) throw new SubmitGuardError('page navigated between fill and click');
    const { form, button } = await phenomForm(page);
    const extra = await unexpectedPrefilled(form, [...ctx.packageIds]);
    if (extra.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${extra.slice(0, 8).join(', ')}`);
    await button.click();
  },

  async detectOutcome(pageArg: unknown): Promise<Evidence | null> {
    const page = pageArg as Page;
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(S.successText);
    if (!m || (await firstVisible(submitButtons(page)))) return null;
    return { confirmationText: m[0].trim(), referenceNumber: null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};
