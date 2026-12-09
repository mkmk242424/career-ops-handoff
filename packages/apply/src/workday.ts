import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectChallenge, repoRoot } from '@career-ops/sources';
import { classifyField } from './classify.ts';
import { fillContexts, hostAllowed, pathKey, stripControl, SubmitGuardError, unexpectedPrefilled } from './greenhouse.ts';
import {
  cvStructuredValue,
  degreeOption,
  parseCvEducation,
  parseCvJobs,
  parseStructuredId,
  WORKDAY_MAX_EDUCATION,
  WORKDAY_MAX_EXPERIENCE,
} from './workday-cv.ts';
import {
  generatePassword,
  isWorkdayHost,
  isWorkdayUrl,
  requisitionOf,
  WorkdayAccountError,
  WorkdayVerificationPending,
  type CredentialStore,
  type MailReader,
  type WorkdayCredential,
} from './workday-types.ts';

// Workday apply adapter (`*.myworkdayjobs.com`, `*.myworkdaysite.com`).
//
// Flow: job page -> Apply -> Apply Manually -> sign in / create account (the agent does it, credentials stored
// encrypted by the worker) -> multi-step wizard (My Information, My Experience, Application Questions, Voluntary
// Disclosures, Self Identify) -> Review -> Submit. inspect (extractForm) walks the wizard WITHOUT submitting;
// fill re-walks and fills each step with the approved values and stops on Review; submit clicks the one Submit
// button after the guards pass.
//
// Workday keys everything on `data-automation-id`. Every selector lives in WORKDAY_SELECTORS below so the first
// live run can fix them in one place; where possible the engine falls back on roles / labels.
// Nothing here evades anything: no stealth, no fingerprint changes, no CAPTCHA solving. Passwords are typed
// outside of Playwright tracing and never appear in an error message, a log line or a return value.

export const WORKDAY_SELECTORS = {
  // job page
  applyButton: '[data-automation-id="adventureButton"]',
  // Signed in with a saved draft for this job: the job page offers "Continue Application" instead of Apply.
  continueButton: '[data-automation-id="continueButton"]',
  applyButtonName: /^apply$/i,
  applyManually: '[data-automation-id="applyManually"]',
  applyManuallyName: /apply manually/i,
  cookieAccept: '[data-automation-id="legalNoticeAcceptButton"], [data-automation-id="cookieBannerAccept"]',
  // auth
  email: '[data-automation-id="email"]',
  password: '[data-automation-id="password"]',
  verifyPassword: '[data-automation-id="verifyPassword"]',
  createAccountLink: '[data-automation-id="createAccountLink"]',
  createAccountCheckbox: '[data-automation-id="createAccountCheckbox"]',
  createAccountSubmit: '[data-automation-id="createAccountSubmitButton"]',
  signInLink: '[data-automation-id="signInLink"]',
  signInSubmit: '[data-automation-id="signInSubmitButton"]',
  clickFilter: '[data-automation-id="click_filter"]',
  forgotPasswordLink: '[data-automation-id="forgotPasswordLink"]',
  forgotPasswordSubmit: '[data-automation-id="forgotPasswordSubmitButton"]',
  // wizard
  root: ['[data-automation-id="applyFlowPage"]', '[data-automation-id="jobApplication"]', 'main', 'body'],
  nextButton: '[data-automation-id="bottom-navigation-next-button"], [data-automation-id="pageFooterNextButton"]',
  progressBar: '[data-automation-id="progressBar"]',
  progressStep: '[data-automation-id="progressBarActiveStep"]',
  error: '[data-automation-id="errorBanner"], [data-automation-id="errorMessage"], [role="alert"]',
  formField: '[data-automation-id^="formField-"]',
  multiSelect: '[data-automation-id="multiSelectContainer"]',
  selectedItem: '[data-automation-id="selectedItem"]',
  selectedItemList: '[data-automation-id="selectedItemList"]',
  promptOption: '[data-automation-id="promptOption"]',
  // Options of an open prompt popup. Selected pills of OTHER prompts ("Canada (+1)") use the same automation id.
  promptChoice: '[data-automation-id="promptOption"]:not([data-automation-id="selectedItem"] *):not([data-automation-id="selectedItem"])',
  addButton: '[data-automation-id="add-button"]',
  deleteFile: '[data-automation-id="delete-file"]',
  workSection: '[data-automation-id="workExperienceSection"]',
  eduSection: '[data-automation-id="educationSection"]',
  advanceName: /^(save and continue|continue|next)$/i,
  submitName: /^submit$/i,
  // text
  successText: /(your application (has been|was) submitted[^\n]*|application submitted[^\n]*|thank you for applying[^\n]*|we have received your application[^\n]*)/i,
  closedText: /(no longer (available|accepting)|job posting (is )?(no longer|has been (closed|removed))|position has been filled|page you are looking for)/i,
  appliedText: /you have already applied|already applied for this/i,
  verifyText: /(verify your (e-?mail|account)|check your (e-?mail|inbox)|verification (e-?mail|link)|confirm your e-?mail|activate your account)/i,
  existsText: /(already (exists|registered|in use|have an account)|account (already )?exists|is already associated)/i,
  unverifiedText: /(not (yet |been )?(verified|activated)|verify your (e-?mail|account)|activate your account)/i,
  badLoginText: /(invalid|incorrect|wrong|does not match|not recognized|unable to sign|try again|isn.t correct)/i,
} as const;

const S = WORKDAY_SELECTORS;
const STAMP_ATTR = 'data-co-wd';
const MAX_STEPS = 12;

// ── runtime config ──────────────────────────────────────────────────────────

export interface WorkdayRuntime {
  credentials: CredentialStore | null;
  mail: MailReader | null;
  /** E-mail address account creation uses (profile.yml candidate.email). */
  candidateEmail: () => string | null;
  /** Text of cv.md (decides how many experience / education entries to add, and the inspect probes). */
  readCv: () => string;
  /** Run `fn` with a page of the persistent Workday browser context. Default: own headless context. */
  withPage?: <T>(fn: (page: Page) => Promise<T>) => Promise<T>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** How long to wait for the verification e-mail before deferring (ms). */
  verifyWaitMs: number;
  /** Pause between wizard steps. */
  stepDelayMs: number;
  /** Accept http(s) hosts that are not Workday hosts (fixture tests only). */
  allowAnyHost: boolean;
}

const defaults = (): WorkdayRuntime => ({
  credentials: null,
  mail: null,
  candidateEmail: () => null,
  readCv: () => '',
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => new Date(),
  verifyWaitMs: 180_000,
  stepDelayMs: 700,
  allowAnyHost: false,
});
let rt: WorkdayRuntime = defaults();

export function configureWorkday(patch: Partial<WorkdayRuntime>): void {
  rt = { ...rt, ...patch };
}
export function resetWorkday(): void {
  rt = defaults();
}
export const workdayRuntime = (): WorkdayRuntime => rt;

async function withWorkdayPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  if (rt.withPage) return rt.withPage(fn);
  const { chromium } = await import('playwright');
  const dir = join(repoRoot(), 'data', 'browser-profile', 'workday');
  mkdirSync(dir, { recursive: true });
  const context = await chromium.launchPersistentContext(dir, { headless: process.env.CAREER_OPS_HEADED !== '1', viewport: { width: 1280, height: 900 } });
  try {
    return await fn(context.pages()[0] ?? (await context.newPage()));
  } finally {
    await context.close().catch(() => undefined);
  }
}

// ── errors ──────────────────────────────────────────────────────────────────

/** A CAPTCHA / bot check appeared (on any step). Stop; never retry around it. */
export class WorkdayChallengeError extends Error {
  readonly detail: string;
  readonly url: string;
  constructor(detail: string, url: string) {
    super(`challenge: ${detail}`);
    this.name = 'WorkdayChallengeError';
    this.detail = detail;
    this.url = url;
  }
}

/** The wizard is not something this engine can walk (no apply button, stuck step, closed job, ...). */
export class WorkdayWizardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkdayWizardError';
  }
}

// ── generic page helpers ────────────────────────────────────────────────────

async function firstVisible(l: Locator): Promise<Locator | null> {
  const n = await l.count();
  for (let i = 0; i < n; i++) if (await l.nth(i).isVisible().catch(() => false)) return l.nth(i);
  return null;
}
const vis = async (page: Page, sel: string): Promise<boolean> => (await firstVisible(page.locator(sel))) !== null;
const norml = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const STAMP = (i: number): string => `[${STAMP_ATTR}="${i}"]`;

/** CAPTCHA / checkpoint detection. A login form is NOT a challenge here: the adapter signs in itself. */
async function challengeOf(page: Page): Promise<{ detail: string } | null> {
  const html = await page.content().catch(() => '');
  // Path-based heuristics are skipped on purpose: Workday's own /login, /verify and /auth pages are normal here.
  let url = page.url();
  try {
    const u = new URL(url);
    if (u.protocol.startsWith('http')) url = `${u.origin}/`;
  } catch {
    /* about:blank etc. */
  }
  const c = detectChallenge({ url, status: null, html });
  return c && c.kind !== 'login_required' ? { detail: c.detail } : null;
}
async function checkChallenge(page: Page): Promise<void> {
  const c = await challengeOf(page);
  if (c) throw new WorkdayChallengeError(c.detail, page.url());
}

/**
 * Run `fn` with Playwright tracing paused (the chunk so far is dropped): passwords are typed inside it, and a trace
 * records action parameters and DOM snapshots. A no-op when tracing is not on.
 */
async function withoutTrace<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  const tracing = page.context().tracing;
  let stopped = false;
  try {
    await tracing.stopChunk();
    stopped = true;
  } catch {
    stopped = false;
  }
  try {
    return await fn();
  } finally {
    if (stopped) await tracing.startChunk().catch(() => undefined);
  }
}

async function bodyText(page: Page): Promise<string> {
  return page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
}

// ── scanning (runs in the browser) ──────────────────────────────────────────

type Kind = 'text' | 'textarea' | 'listbox' | 'prompt' | 'radio' | 'checkbox' | 'date' | 'file';

interface Scanned {
  kind: Kind;
  type: FormField['type'];
  label: string;
  required: boolean;
  options: Array<{ label: string; value: string }>;
  current: string | null;
  idx: number[];
  autoId: string;
  section: { kind: 'exp' | 'edu'; n: number; key: string } | null;
  /** date parts present, in order (m, d, y) */
  parts: string[];
}

interface ScanResult {
  fields: Scanned[];
  heading: string;
  progress: string;
  errors: string[];
  entries: { exp: number; edu: number };
}

interface ScanArg {
  roots: string[];
  stamp: string;
  errorSel: string;
  ffSel: string;
  multiSel: string;
  selectedSel: string;
}

/** Serialised into the page by Playwright: no closures, no imports. DOM lib is not in the tsconfig, hence `any`. */
function scanFn(arg: ScanArg): ScanResult {
  const g = globalThis as any;
  const doc = g.document;
  const norm = (s: unknown): string => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const shown = (el: any): boolean => el.getClientRects().length > 0;
  let root: any = null;
  for (const sel of arg.roots) {
    const found = (Array.from(doc.querySelectorAll(sel)) as any[]).find(shown);
    if (found) {
      root = found;
      break;
    }
  }
  root = root ?? doc.body;
  let next = 0;
  for (const e of Array.from(doc.querySelectorAll(`[${arg.stamp}]`)) as any[]) next = Math.max(next, Number(e.getAttribute(arg.stamp)) + 1);
  const stamp = (el: any): number => {
    const cur = el.getAttribute(arg.stamp);
    if (cur !== null && cur !== '') return Number(cur);
    const i = next++;
    el.setAttribute(arg.stamp, String(i));
    return i;
  };
  const cleanLabel = (raw: string): { label: string; required: boolean | null } => {
    let l = norm(raw);
    let required: boolean | null = null;
    if (/\*/.test(l) || /\brequired\b/i.test(l)) required = true;
    if (/\(optional\)/i.test(l)) required = false;
    l = norm(l.replace(/\*/g, ' ').replace(/\(?\brequired\b\)?/gi, ' ').replace(/\(optional\)/gi, ' '));
    return { label: l, required };
  };
  const textOf = (el: any): string => norm(el?.textContent);
  const idText = (ids: string): string =>
    ids
      .split(/\s+/)
      .map((i) => textOf(doc.getElementById(i)))
      .filter(Boolean)
      .join(' ');
  const labelFor = (el: any): string => {
    if (el.id) {
      const l = doc.querySelector(`label[for="${String(el.id).replace(/"/g, '\\"')}"]`);
      if (l && textOf(l)) return textOf(l);
    }
    const wl = el.closest('label');
    if (wl) {
      const c = wl.cloneNode(true);
      for (const x of Array.from(c.querySelectorAll('input,select,textarea')) as any[]) x.remove();
      if (textOf(c)) return textOf(c);
    }
    const lb = el.getAttribute('aria-labelledby');
    if (lb && idText(lb)) return idText(lb);
    return norm(el.getAttribute('aria-label'));
  };
  const entryRe = /^(workExperience|education)-\d+$/;
  const entryOf = (el: any): any => {
    for (let p = el; p && p !== root.parentElement; p = p.parentElement) {
      const a = p.getAttribute?.('data-automation-id');
      if (a && entryRe.test(a)) return p;
    }
    return null;
  };
  const allEntries = (prefix: string): any[] =>
    (Array.from(root.querySelectorAll(`[data-automation-id^="${prefix}-"]`)) as any[]).filter((e) => entryRe.test(e.getAttribute('data-automation-id')) && shown(e));
  const KEYS: Record<string, string> = {
    jobTitle: 'title', companyName: 'company', location: 'location', currentlyWorkHere: 'current', startDate: 'from', endDate: 'to', roleDescription: 'desc',
    schoolName: 'school', school: 'school', degree: 'degree', fieldOfStudy: 'field', gradeAverage: 'gpa', firstYearAttended: 'from', lastYearAttended: 'to',
  };
  const sectionOf = (c: any, autoId: string, label: string): { kind: 'exp' | 'edu'; n: number; key: string } | null => {
    const ent = entryOf(c);
    if (!ent) return null;
    const a = ent.getAttribute('data-automation-id');
    const kind = a.startsWith('workExperience') ? 'exp' : 'edu';
    const list = allEntries(kind === 'exp' ? 'workExperience' : 'education');
    const n = list.indexOf(ent) + 1;
    if (n < 1) return null;
    const key = KEYS[autoId] ?? (autoId.replace(/[^A-Za-z]/g, '').toLowerCase() || label.replace(/[^A-Za-z]/g, '').toLowerCase() || 'field');
    return { kind, n, key };
  };

  const out: Scanned[] = [];
  const handled = new Set<any>();
  const mk = (kind: Kind, type: FormField['type'], c: any, autoId: string, label: string, required: boolean, current: string | null, idx: number[], options: Array<{ label: string; value: string }> = [], parts: string[] = []): void => {
    out.push({ kind, type, label, required, options, current, idx, autoId, section: sectionOf(c, autoId, label), parts });
  };

  const containers = (Array.from(root.querySelectorAll(arg.ffSel)) as any[]).filter((c) => !c.parentElement?.closest(arg.ffSel) && shown(c));
  for (const c of containers) {
    const autoId = String(c.getAttribute('data-automation-id') || '').replace(/^formField-/, '');
    const fileEl = c.querySelector('input[type="file"]');
    const promptEl = c.querySelector(arg.multiSel);
    const listEl = c.querySelector('button[aria-haspopup="listbox"], [role="combobox"][aria-haspopup="listbox"]');
    const radios: any[] = Array.from(c.querySelectorAll('input[type="radio"]'));
    const boxes: any[] = Array.from(c.querySelectorAll('input[type="checkbox"]'));
    const dateEls: any[] = Array.from(c.querySelectorAll('input[data-automation-id^="dateSection"]'));
    const ta = c.querySelector('textarea');
    const inp = c.querySelector('input:not([type="hidden"]):not([type="file"]):not([type="radio"]):not([type="checkbox"])');

    // The question label: a legend / label that is not one of the option labels of a radio / checkbox group.
    const optionLabelEls = new Set<any>();
    const groupInputs = radios.length > 0 ? radios : boxes.length > 1 ? boxes : [];
    for (const r of groupInputs) {
      const l = r.id ? doc.querySelector(`label[for="${String(r.id).replace(/"/g, '\\"')}"]`) : r.closest('label');
      if (l) optionLabelEls.add(l);
    }
    const labelEls = (Array.from(c.querySelectorAll('legend, label, [data-automation-id="fieldLabel"]')) as any[]).filter((l) => !optionLabelEls.has(l) && !l.closest('[role="listbox"]') && textOf(l));
    const control = fileEl ?? promptEl?.querySelector('input') ?? listEl ?? radios[0] ?? boxes[0] ?? dateEls[0] ?? ta ?? inp;
    if (!control) continue;
    let raw = labelEls.length > 0 ? textOf(labelEls[0]) : '';
    if (!raw) raw = labelFor(control) || norm(control.getAttribute('placeholder'));
    const cl = cleanLabel(raw);
    const ariaReq = (el: any): boolean => el?.getAttribute?.('aria-required') === 'true' || el?.required === true;

    if (fileEl) {
      handled.add(fileEl);
      const shownName = norm(c.querySelector('[data-automation-id="file-upload-item"], [data-automation-id="fileName"], [data-automation-id="file-upload-successful"]')?.textContent);
      mk('file', 'file', c, autoId, cl.label || 'Resume/CV', cl.required !== false, fileEl.files?.[0]?.name ?? (shownName || null), [stamp(fileEl)]);
    } else if (promptEl) {
      const pills = (Array.from(promptEl.querySelectorAll(arg.selectedSel)) as any[]).map((p) => textOf(p)).filter(Boolean);
      mk('prompt', 'text', c, autoId, cl.label, cl.required === true || ariaReq(promptEl.querySelector('input')), pills.length > 0 ? pills.join(' | ') : null, [stamp(promptEl)]);
    } else if (listEl) {
      const t = textOf(listEl);
      mk('listbox', 'select', c, autoId, cl.label, cl.required === true || ariaReq(listEl), t && !/^(select( one)?|choose|please select)$/i.test(t) ? t : null, [stamp(listEl)]);
    } else if (radios.length > 0) {
      const opts = radios.map((r) => cleanLabel(labelFor(r) || norm(r.value)).label);
      const checked = radios.map((r, i) => (r.checked ? opts[i] : null)).filter((x): x is string => !!x);
      mk('radio', 'radio', c, autoId, cl.label || opts.join(' / '), cl.required === true || radios.some(ariaReq), checked[0] ?? null, radios.map((r) => stamp(r)), opts.map((o) => ({ label: o, value: o })));
    } else if (boxes.length > 0) {
      if (boxes.length === 1) {
        const own = cleanLabel(labelFor(boxes[0]) || '');
        const q = cl.label && own.label && cl.label !== own.label ? `${cl.label}: ${own.label}` : own.label || cl.label;
        mk('checkbox', 'checkbox', c, autoId, q, cl.required === true || own.required === true || ariaReq(boxes[0]), boxes[0].checked ? 'true' : null, [stamp(boxes[0])]);
      } else {
        const opts = boxes.map((b) => cleanLabel(labelFor(b) || norm(b.value)).label);
        const checked = boxes.map((b, i) => (b.checked ? opts[i] : null)).filter((x): x is string => !!x);
        mk('checkbox', 'multiselect', c, autoId, cl.label || opts.join(' / '), cl.required === true || boxes.some(ariaReq), checked.length ? checked.join(' | ') : null, boxes.map((b) => stamp(b)), opts.map((o) => ({ label: o, value: o })));
      }
    } else if (dateEls.length > 0) {
      const order = ['Month', 'Day', 'Year'];
      const sorted = order.map((p) => dateEls.find((e) => String(e.getAttribute('data-automation-id')).includes(`dateSection${p}`))).filter(Boolean) as any[];
      const parts = sorted.map((e) => (String(e.getAttribute('data-automation-id')).includes('Month') ? 'm' : String(e.getAttribute('data-automation-id')).includes('Day') ? 'd' : 'y'));
      const vals = sorted.map((e) => norm(e.value));
      mk('date', 'date', c, autoId, cl.label, cl.required === true || sorted.some(ariaReq), vals.every((v) => v === '') ? null : vals.join('/'), sorted.map((e) => stamp(e)), [], parts);
    } else if (ta) {
      mk('textarea', 'textarea', c, autoId, cl.label, cl.required === true || ariaReq(ta), norm(ta.value) ? String(ta.value) : null, [stamp(ta)]);
    } else if (inp) {
      const t = String(inp.getAttribute('type') || 'text').toLowerCase();
      const ty: FormField['type'] = t === 'email' ? 'email' : t === 'tel' ? 'tel' : t === 'url' ? 'url' : t === 'number' ? 'number' : 'text';
      mk('text', ty, c, autoId, cl.label, cl.required === true || ariaReq(inp), norm(inp.value) ? String(inp.value) : null, [stamp(inp)]);
    }
    for (const e of Array.from(c.querySelectorAll('input,textarea,button,select')) as any[]) handled.add(e);
  }

  // Controls outside any formField wrapper: the resume drop zone and stand-alone checkboxes (terms).
  for (const el of Array.from(root.querySelectorAll('input[type="file"]')) as any[]) {
    if (handled.has(el)) continue;
    const sec = el.closest('section, [role="group"], [data-automation-id]');
    const head = sec?.querySelector('h2, h3, h4, legend, label');
    const cl = cleanLabel(norm(el.getAttribute('aria-label')) || textOf(head) || 'Resume/CV');
    mk('file', 'file', el, '', cl.label, cl.required !== false, el.files?.[0]?.name ?? null, [stamp(el)]);
    handled.add(el);
  }
  for (const el of Array.from(root.querySelectorAll('input[type="checkbox"]')) as any[]) {
    if (handled.has(el) || !shown(el)) continue;
    const cl = cleanLabel(labelFor(el));
    if (!cl.label) continue;
    const a = el.getAttribute('data-automation-id') || '';
    mk('checkbox', 'checkbox', el, a, cl.label, cl.required === true || el.required === true || el.getAttribute('aria-required') === 'true', el.checked ? 'true' : null, [stamp(el)]);
    handled.add(el);
  }

  const errors: string[] = [];
  for (const e of Array.from(root.querySelectorAll(arg.errorSel)) as any[]) {
    const t = norm(e.textContent);
    if (t && shown(e)) errors.push(t.slice(0, 160));
  }
  const h = (Array.from(root.querySelectorAll('h2, [data-automation-id="pageHeader"]')) as any[]).find((x) => shown(x) && norm(x.textContent));
  const pb = root.querySelector('[data-automation-id="progressBarActiveStep"]');
  return { fields: out, heading: norm(h?.textContent), progress: norm(pb?.textContent), errors, entries: { exp: allEntries('workExperience').length, edu: allEntries('education').length } };
}

// ── ids ─────────────────────────────────────────────────────────────────────

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
const hash6 = (s: string): string => createHash('sha1').update(s.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 6);

interface Identified extends Scanned {
  id: string;
}

/** Automation ids that look generated (long hex / digit runs) are not stable: such fields are keyed on their label. */
const stableAutoId = (a: string): boolean => a.length > 0 && a.length <= 48 && !/[0-9a-f]{12,}|\d{6,}/i.test(a);

/** Stable ids: `s<step>:<automation id | label slug>`, `s<step>:exp<N>.<key>` / `edu<N>.<key>`, `resume` / `cover_letter`. */
function identify(step: number, fields: Scanned[], used: Set<string>): Identified[] {
  const out: Identified[] = [];
  let files = 0;
  for (const f of fields) {
    let id: string;
    if (f.kind === 'file') {
      const cover = /cover/i.test(f.label);
      id = cover ? 'cover_letter' : files === 0 ? 'resume' : `resume_${files + 1}`;
      if (!cover) files++;
    } else if (f.section) {
      id = `s${step}:${f.section.kind}${f.section.n}.${f.section.key}`;
    } else if (stableAutoId(f.autoId)) {
      id = `s${step}:${f.autoId.replace(/[^A-Za-z0-9_.-]+/g, '-')}`;
    } else {
      id = `s${step}:${slug(f.label) || 'field'}-${hash6(f.label)}`;
    }
    let n = 2;
    const base = id;
    while (used.has(id)) id = `${base}~${n++}`;
    used.add(id);
    out.push({ ...f, id });
  }
  return out;
}

function toFormField(f: Identified): FormField {
  return { id: f.id, label: f.label, description: null, type: f.type, required: f.type === 'file' ? true : f.required, options: f.options, group: null };
}

// ── wizard primitives ───────────────────────────────────────────────────────

async function scan(page: Page): Promise<ScanResult> {
  return (await page.evaluate(scanFn as never, {
    roots: [...S.root],
    stamp: STAMP_ATTR,
    errorSel: S.error,
    ffSel: S.formField,
    multiSel: S.multiSelect,
    selectedSel: S.selectedItem,
  })) as ScanResult;
}

const loc = (page: Page, f: Scanned, k = 0): Locator => page.locator(STAMP(f.idx[k]!));

interface Step {
  scan: ScanResult;
  ids: Identified[];
}
async function scanStep(page: Page, step: number, used: Set<string>): Promise<Step> {
  const s = await scan(page);
  return { scan: s, ids: identify(step, s.fields, new Set(used)) };
}

async function navButtons(page: Page, name: RegExp): Promise<Locator[]> {
  const all = page.locator(S.nextButton);
  const out: Locator[] = [];
  const n = await all.count();
  for (let i = 0; i < n; i++) {
    const b = all.nth(i);
    if (!(await b.isVisible().catch(() => false))) continue;
    const text = norml((await b.innerText().catch(() => '')) || (await b.getAttribute('aria-label')) || '');
    if (name.test(text)) out.push(b);
  }
  return out;
}
const submitButtons = (page: Page): Promise<Locator[]> => navButtons(page, S.submitName);
const advanceButtons = (page: Page): Promise<Locator[]> => navButtons(page, S.advanceName);
async function atReview(page: Page): Promise<boolean> {
  return (await submitButtons(page)).length > 0;
}

function sigOf(s: ScanResult, ids: string[]): string {
  return `${s.heading}|${s.progress}|${ids.join(',')}`;
}

/** Click Save and Continue and wait for the step to change. */
async function advance(page: Page, before: string): Promise<{ advanced: boolean; errors: string[] }> {
  const btn = (await advanceButtons(page))[0];
  if (!btn) return { advanced: false, errors: ['no Save and Continue button'] };
  await btn.click({ timeout: 8000 });
  const start = Date.now();
  let errors: string[] = [];
  while (Date.now() - start < 9000) {
    await page.waitForTimeout(250).catch(() => undefined);
    await checkChallenge(page);
    try {
      const s = await scan(page);
      if (sigOf(s, s.fields.map((f) => f.label)) !== before) return { advanced: true, errors: [] };
      errors = s.errors;
      if (errors.length > 0 && Date.now() - start > 1200) return { advanced: false, errors };
    } catch {
      // navigation in flight: poll again
    }
  }
  return { advanced: false, errors };
}

// ── repeated sections (work experience / education) ─────────────────────────

async function ensureEntries(page: Page, want: { exp: number; edu: number }): Promise<void> {
  for (const [kind, sectionSel, n] of [['exp', S.workSection, want.exp], ['edu', S.eduSection, want.edu]] as const) {
    if (n <= 0) continue;
    const section = await firstVisible(page.locator(sectionSel));
    if (!section) continue;
    for (let tries = 0; tries < n + 2; tries++) {
      const have = (await scan(page)).entries[kind];
      if (have >= n) break;
      const add = await firstVisible(section.locator(`${S.addButton}, button[aria-label^="Add"]`));
      if (!add) break;
      await add.click({ timeout: 5000 });
      const start = Date.now();
      while (Date.now() - start < 4000) {
        await page.waitForTimeout(150).catch(() => undefined);
        if ((await scan(page)).entries[kind] > have) break;
      }
    }
  }
}

// ── field operations ────────────────────────────────────────────────────────

const PLACEHOLDER = /^(select( one)?|choose|please select)$/i;

async function openListbox(page: Page, btn: Locator): Promise<Locator> {
  await btn.scrollIntoViewIfNeeded().catch(() => undefined);
  // Scope to THIS control's popup: live pages keep other listboxes on screen (the selected-pill list of a prompt such as
  // "Country Phone Code"), and a page-wide [role=option] list mixes their entries in ("Province" offering "Canada (+1)").
  // Those pill lists are role=listbox with data-automation-id="selectedItemList": never the popup.
  const controls = await btn.getAttribute('aria-controls', { timeout: 2000 }).catch(() => null);
  await btn.click({ timeout: 5000 });
  const popup = controls ? page.locator(`[id="${controls}"]`) : page.locator(`[role="listbox"]:not(${S.selectedItemList})`).filter({ visible: true }).last();
  const opts = popup.locator('[role="option"]');
  const shown = await opts.first().waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false);
  if (!shown) {
    // The click toggled an already-open popup shut (Escape does not always close Workday listboxes): open it again.
    await btn.click({ timeout: 5000 });
    await opts.first().waitFor({ state: 'visible', timeout: 4000 });
  }
  return opts;
}

async function visibleTexts(l: Locator): Promise<Array<{ i: number; t: string }>> {
  const n = await l.count();
  const out: Array<{ i: number; t: string }> = [];
  for (let i = 0; i < n; i++) {
    if (!(await l.nth(i).isVisible().catch(() => false))) continue;
    const t = (await l.nth(i).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    if (t) out.push({ i, t });
  }
  return out;
}

async function closePopup(page: Page): Promise<void> {
  const open = page.locator(`[role="listbox"]:not(${S.selectedItemList}), ${S.promptChoice}`).filter({ visible: true });
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(120).catch(() => undefined);
    if ((await open.count().catch(() => 0)) === 0) return;
  }
}

/** Read the options of a listbox / prompt control (inspect only). Nothing is selected. */
async function enumerateOptions(page: Page, f: Identified): Promise<Array<{ label: string; value: string }>> {
  try {
    if (f.kind === 'listbox') {
      const opts = await openListbox(page, loc(page, f));
      const texts = (await visibleTexts(opts)).map((x) => x.t).filter((t) => !PLACEHOLDER.test(t));
      await closePopup(page);
      return texts.map((t) => ({ label: t, value: t }));
    }
    if (f.kind === 'prompt') {
      await loc(page, f).locator('input').first().click({ timeout: 4000 });
      const opts = page.locator(S.promptChoice);
      const shown = await opts.first().waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false);
      const texts = shown ? (await visibleTexts(opts)).map((x) => x.t) : [];
      await closePopup(page);
      return texts.length > 0 && texts.length <= 60 ? texts.map((t) => ({ label: t, value: t })) : [];
    }
  } catch {
    await closePopup(page);
  }
  return [];
}

function datePieces(value: string, parts: string[]): { m?: string; d?: string; y?: string; fmt: 'my' | 'y' | 'mdy' | 'iso' } | null {
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,2})\/(\d{4})$/.exec(value.trim()))) return { m: m[1]!.padStart(2, '0'), y: m[2]!, fmt: 'my' };
  if ((m = /^(\d{4})$/.exec(value.trim()))) return { y: m[1]!, fmt: 'y' };
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim()))) return { m: m[1]!.padStart(2, '0'), d: m[2]!.padStart(2, '0'), y: m[3]!, fmt: 'mdy' };
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim()))) return { y: m[1]!, m: m[2]!, d: m[3]!, fmt: 'iso' };
  void parts;
  return null;
}

function formatDate(fmt: 'my' | 'y' | 'mdy' | 'iso', v: { m?: string; d?: string; y?: string }): string {
  if (fmt === 'my') return `${v.m}/${v.y}`;
  if (fmt === 'y') return `${v.y}`;
  if (fmt === 'iso') return `${v.y}-${v.m}-${v.d}`;
  return `${v.m}/${v.d}/${v.y}`;
}

const digits = (s: string): string => s.replace(/\D/g, '');
const nationalNumber = (v: string): string => {
  const d = digits(v);
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
};

/** Current DOM value of one stamped field, in the same shape the scan reports. */
async function readNow(page: Page, f: Identified): Promise<string | null> {
  const again = (await scan(page)).fields.find((x) => x.kind === f.kind && x.idx[0] === f.idx[0]);
  if (!again) return null;
  if (f.kind === 'checkbox' && f.type === 'checkbox') return again.current === 'true' ? 'true' : 'false';
  return again.current;
}

async function removeUploads(page: Page): Promise<void> {
  for (let i = 0; i < 4; i++) {
    const del = await firstVisible(page.locator(S.deleteFile));
    if (!del) return;
    await del.click({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(250).catch(() => undefined);
  }
}

async function fillOne(page: Page, f: Identified, value: string, files: { resumePath: string; coverLetterPath?: string }): Promise<FieldFillResult> {
  const fail = (e: unknown): FieldFillResult => ({ fieldId: f.id, filled: false, readBack: null, error: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 200) });
  try {
    switch (f.kind) {
      case 'file': {
        const path = f.id.startsWith('cover') ? (files.coverLetterPath ?? value) : files.resumePath || value;
        await removeUploads(page);
        await loc(page, f).setInputFiles(path, { timeout: 15000 });
        const name = basename(path);
        const start = Date.now();
        let shown = false;
        while (Date.now() - start < 10_000) {
          await page.waitForTimeout(250).catch(() => undefined);
          if ((await bodyText(page)).includes(name)) {
            shown = true;
            break;
          }
        }
        return { fieldId: f.id, filled: shown, readBack: shown ? name : null, error: shown ? null : 'file not shown as attached after upload' };
      }
      case 'listbox': {
        const btn = loc(page, f);
        const opts = await openListbox(page, btn);
        const texts = await visibleTexts(opts);
        const hit = texts.find((x) => norml(x.t) === norml(value));
        if (!hit) {
          await closePopup(page);
          throw new Error(`no option "${value}" in [${texts.slice(0, 8).map((x) => x.t).join(' | ')}]`);
        }
        await opts.nth(hit.i).click({ timeout: 5000 });
        await page.waitForTimeout(150);
        const rb = (await btn.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        return { fieldId: f.id, filled: true, readBack: PLACEHOLDER.test(rb) ? null : rb, error: null };
      }
      case 'prompt': {
        const box = loc(page, f);
        const input = box.locator('input').first();
        await input.click({ timeout: 5000 });
        const opts = page.locator(S.promptChoice);
        // A top-level entry (a category of a nested prompt) is picked from the list as opened; typing would search the
        // leaf entries and never find it. Anything else is searched for.
        const listed = (await opts.first().waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false)) ? await visibleTexts(opts) : [];
        if (!listed.some((x) => norml(x.t) === norml(value))) {
          await input.pressSequentially(stripControl(value), { delay: 15 });
          await input.press('Enter').catch(() => undefined);
        }
        const pillsNow = async () => (await box.locator(S.selectedItem).allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
        // Nested prompts ("How did you hear?" -> "Job Board" -> "LinkedIn"): a pick that only opens a sub-list is
        // followed into it, matching the value again (else the neutral / only entry), at most 3 levels.
        for (let level = 0; level < 3; level++) {
          const shown = await opts.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
          if (!shown) {
            if (level === 0) throw new Error(`no suggestion for "${value}"`);
            break;
          }
          const texts = await visibleTexts(opts);
          const hit =
            texts.find((x) => norml(x.t) === norml(value)) ??
            texts.find((x) => norml(x.t).startsWith(norml(value))) ??
            texts.find((x) => norml(x.t).includes(norml(value))) ??
            (level > 0 ? (texts.find((x) => NEUTRAL.test(x.t)) ?? (texts.length === 1 ? texts[0] : undefined)) : undefined);
          if (!hit) {
            await closePopup(page);
            throw new Error(`no suggestion matching "${value}" in [${texts.slice(0, 6).map((x) => x.t).join(' | ')}]`);
          }
          await opts.nth(hit.i).click({ timeout: 5000 });
          await page.waitForTimeout(300);
          if ((await pillsNow()).length > 0) break;
        }
        await closePopup(page);
        const pills = await pillsNow();
        const rb = pills.join(' | ');
        // A free-text typeahead (no enumerated options) reads back the chosen suggestion; it counts when it contains what we meant.
        const same = f.type === 'text' && (norml(rb).includes(norml(value)) || norml(value).includes(norml(rb))) && rb !== '';
        return { fieldId: f.id, filled: rb !== '', readBack: same ? value : rb || null, error: rb === '' ? 'nothing selected' : null };
      }
      case 'radio': {
        const i = f.options.findIndex((o) => norml(o.label) === norml(value));
        if (i < 0) throw new Error(`no radio option "${value}"`);
        await loc(page, f, i).check({ force: true, timeout: 5000 });
        break;
      }
      case 'checkbox': {
        if (f.type === 'multiselect') {
          const wanted = new Set(parseMulti(value).map(norml));
          for (const w of wanted) if (!f.options.some((o) => norml(o.label) === w)) throw new Error(`no checkbox option "${w}"`);
          for (let i = 0; i < f.options.length; i++) await loc(page, f, i).setChecked(wanted.has(norml(f.options[i]!.label)), { force: true, timeout: 5000 });
        } else {
          await loc(page, f).setChecked(/^(true|yes|checked|1)$/i.test(value.trim()), { force: true, timeout: 5000 });
        }
        break;
      }
      case 'date': {
        const p = datePieces(value, f.parts);
        if (!p) throw new Error(`cannot split date "${value}"`);
        for (let k = 0; k < f.parts.length; k++) {
          const part = f.parts[k] as 'm' | 'd' | 'y';
          const v = p[part];
          if (v === undefined) throw new Error(`date "${value}" has no ${part === 'm' ? 'month' : part === 'd' ? 'day' : 'year'}`);
          await loc(page, f, k).fill(v, { timeout: 5000 });
        }
        const cur = await readNow(page, f);
        const vals = cur ? cur.split('/') : [];
        const got: { m?: string; d?: string; y?: string } = {};
        f.parts.forEach((part, k) => {
          got[part as 'm' | 'd' | 'y'] = vals[k] ?? '';
        });
        // Report the date in the shape that was asked for (MM/YYYY, YYYY, MM/DD/YYYY or ISO) so the comparison is exact.
        return { fieldId: f.id, filled: true, readBack: cur === null ? null : formatDate(p.fmt, got), error: null };
      }
      case 'textarea': {
        await loc(page, f).fill(stripControl(value, true), { timeout: 8000 });
        break;
      }
      default: {
        const el = loc(page, f);
        const isPhone = classifyField(toFormField(f)).key === 'phone';
        await el.fill(isPhone ? nationalNumber(value) : stripControl(value), { timeout: 8000 });
        if (isPhone) {
          const rb = await el.inputValue();
          // The country code is a separate control: compare the digits.
          return { fieldId: f.id, filled: true, readBack: nationalNumber(rb) === nationalNumber(value) ? value : rb, error: null };
        }
      }
    }
    const rb = await readNow(page, f);
    if (f.kind === 'radio' || f.kind === 'text' || f.kind === 'textarea' || f.kind === 'checkbox') {
      return { fieldId: f.id, filled: true, readBack: f.type === 'multiselect' && rb !== null && norml(rb) === parseMulti(value).map(norml).join(' | ') ? value : rb, error: null };
    }
    return { fieldId: f.id, filled: true, readBack: rb, error: null };
  } catch (e) {
    return fail(e);
  }
}

function parseMulti(value: string): string[] {
  const v = value.trim();
  if (v.startsWith('[')) {
    try {
      const a = JSON.parse(v) as unknown;
      if (Array.isArray(a)) return a.map(String);
    } catch {
      /* single value */
    }
  }
  return [value];
}

// ── probes (inspect only) ───────────────────────────────────────────────────

const NEUTRAL = /^(no|none|decline|prefer not|i do not|i don'?t|not applicable|other)\b/i;

function probeValue(f: Identified, cv: string): string | null {
  const structured = parseStructuredId(f.id);
  if (structured) {
    const hit = cvStructuredValue(cv, f.id);
    if (hit) {
      if (f.kind === 'listbox' || f.kind === 'radio') {
        const opt = /degree/i.test(f.label) ? degreeOption(hit.value, f.options) : f.options.find((o) => norml(o.label) === norml(hit.value));
        return (opt ?? f.options[0])?.label ?? null;
      }
      return hit.value;
    }
    if (!f.required) return null;
  }
  switch (f.kind) {
    case 'file':
      return 'probe';
    case 'listbox':
    case 'radio':
      return (f.options.find((o) => NEUTRAL.test(o.label)) ?? f.options[0])?.label ?? null;
    case 'prompt':
      return f.options.length > 0 ? ((f.options.find((o) => NEUTRAL.test(o.label)) ?? f.options[0])!.label) : null;
    case 'checkbox':
      return f.type === 'multiselect' ? JSON.stringify([f.options[0]?.label ?? '']) : 'true';
    case 'date': {
      const parts = f.parts.join('');
      // "When can you start?" only accepts a future date; anything else (a past period) gets 2020.
      if (/start|availab|join|begin/i.test(f.label)) {
        const d = new Date(Date.now() + 30 * 86_400_000);
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return parts === 'y' ? String(d.getFullYear()) : parts === 'my' ? `${mm}/${d.getFullYear()}` : `${mm}/${dd}/${d.getFullYear()}`;
      }
      return parts === 'y' ? '2020' : parts === 'my' ? '01/2020' : '01/01/2020';
    }
    case 'textarea':
      return 'N/A';
    default: {
      // Format-valid placeholders (a draft only: fill() overwrites every one with the approved value).
      const key = classifyField(toFormField(f)).key;
      if (key === 'phone' || f.type === 'tel' || /phone/i.test(f.label)) return '4165550100';
      if (key === 'postal' || /postal|zip/i.test(f.label)) return 'M5H 1H1';
      if (key === 'city' || /^city$/i.test(f.label.trim())) return 'Toronto';
      if (key === 'address' || /address line/i.test(f.label)) return '1 Main Street';
      // Numeric questions reject text: an amount for pay questions, else a small count.
      if (/salary|compensation|pay\b|wage|rate|amount/i.test(f.label)) return '100000';
      if (/how many|number of|years of/i.test(f.label)) return '1';
      return f.type === 'number' ? '1' : f.type === 'email' ? 'probe@example.com' : f.type === 'url' ? 'https://example.com' : 'N/A';
    }
  }
}

let probePdf: string | null = null;
function probeResume(): string {
  if (probePdf) return probePdf;
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-wd-probe-'));
  probePdf = join(dir, 'resume.pdf');
  writeFileSync(probePdf, '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  return probePdf;
}

async function probeStep(page: Page, step: number, used: Set<string>, options: Map<string, Array<{ label: string; value: string }>>, cv: string): Promise<void> {
  const done = new Set<string>();
  let cache: Step | null = null;
  for (let i = 0; i < 60; i++) {
    const reused = cache !== null;
    const cur: Step = cache ?? (await scanStep(page, step, used));
    cache = cur;
    const { ids } = cur;
    const next = ids.find((f) => {
      if (done.has(f.id)) return false;
      if (parseStructuredId(f.id)) return cvStructuredValue(cv, f.id) !== null || (f.required && f.current === null);
      return f.required && f.current === null;
    });
    if (!next && reused) {
      cache = null;
      continue;
    }
    if (!next) return;
    done.add(next.id);
    // Questions that appear only after an earlier answer ("Will you require sponsorship?" under "Authorized? No") were
    // not on the step when its options were enumerated: enumerate theirs now.
    if (next.options.length === 0 && !options.has(next.id) && (next.kind === 'listbox' || next.kind === 'prompt')) options.set(next.id, await enumerateOptions(page, next));
    const f: Identified = { ...next, options: next.options.length > 0 ? next.options : (options.get(next.id) ?? []) };
    const v = probeValue(f, cv);
    if (v === null) continue;
    const r = await fillOne(page, f, v, { resumePath: probeResume() });
    if (process.env.CAREER_OPS_WD_DEBUG) console.log('[wd probe]', f.id, f.kind, JSON.stringify(v), JSON.stringify(r));
    if (f.kind !== 'text' && f.kind !== 'textarea' && f.kind !== 'date' && f.kind !== 'file') cache = null;
  }
}

// ── hosts / auth ────────────────────────────────────────────────────────────

const hostOk = (url: string): boolean => {
  try {
    const u = new URL(url);
    if (rt.allowAnyHost) return u.protocol === 'https:' || u.protocol === 'http:';
    return u.protocol === 'https:' && isWorkdayHost(u.host);
  } catch {
    return false;
  }
};

type PageState = 'wizard' | 'signin' | 'create' | 'verify' | 'job' | 'menu' | 'closed' | 'applied' | 'unknown';

async function pageState(page: Page): Promise<PageState> {
  if (await vis(page, S.createAccountSubmit)) return 'create';
  if (await vis(page, S.signInSubmit)) return 'signin';
  if (await vis(page, S.nextButton)) return 'wizard';
  if (await vis(page, S.progressBar)) {
    // Tenants that put "Create Account/Sign In" in the progress bar render the bar before the form: that is
    // not the wizard yet (live: Huron). Wait for the form to appear.
    const active = norml(await (await firstVisible(page.locator(S.progressStep)))?.innerText().catch(() => '') ?? '');
    if (!/create account|sign in/.test(active)) return 'wizard';
  }
  if (await vis(page, S.applyManually)) return 'menu';
  const text = await bodyText(page);
  if (S.appliedText.test(text)) return 'applied';
  if (S.closedText.test(text) && !(await vis(page, S.applyButton))) return 'closed';
  if (S.verifyText.test(text) && !(await vis(page, S.applyButton))) return 'verify';
  if ((await vis(page, S.applyButton)) || (await vis(page, S.continueButton))) return 'job';
  return 'unknown';
}

async function waitState(page: Page, timeoutMs: number, not: PageState[] = []): Promise<PageState> {
  const start = Date.now();
  let st: PageState = 'unknown';
  while (Date.now() - start < timeoutMs) {
    await checkChallenge(page);
    st = await pageState(page);
    if (st !== 'unknown' && !not.includes(st)) return st;
    await page.waitForTimeout(250).catch(() => undefined);
  }
  return st;
}

async function visibleErrorText(page: Page): Promise<string> {
  const l = page.locator(S.error);
  const texts = await visibleTexts(l);
  return texts.map((x) => x.t).join(' | ');
}

async function dismissCookies(page: Page): Promise<void> {
  const b = await firstVisible(page.locator(S.cookieAccept));
  if (b) await b.click({ timeout: 3000 }).catch(() => undefined);
}

function requireStore(host: string): CredentialStore {
  if (!rt.credentials) throw new WorkdayAccountError(host, 'create-failed', 'no credential store is configured, so the agent cannot keep a Workday account');
  return rt.credentials;
}

async function fillAuthField(page: Page, sel: string, value: string): Promise<void> {
  const el = await firstVisible(page.locator(sel));
  if (!el) throw new WorkdayWizardError(`sign-in form has no ${sel}`);
  // Typed key by key and then blurred: Workday's auth form keeps its own state from key / blur events, and a value
  // set in one go can leave that state empty.
  await el.click({ timeout: 5000 });
  await el.fill('', { timeout: 5000 });
  await el.pressSequentially(value, { delay: 25, timeout: 30_000 });
  await el.blur().catch(() => undefined);
}

/**
 * Workday lays a transparent `click_filter` div over its auth buttons, so a click on the button itself is
 * intercepted. Click the overlay when there is one (it is what a person's click lands on), else the button.
 */
async function clickAuthButton(page: Page, sel: string): Promise<void> {
  const btn = await firstVisible(page.locator(sel));
  if (!btn) throw new WorkdayWizardError(`sign-in form has no ${sel}`);
  const overlays = btn.locator('xpath=..').locator(S.clickFilter);
  if ((await overlays.count()) === 0) {
    await btn.click({ timeout: 5000 });
    return;
  }
  // Live tenants render the overlay with a zero-size box (not "visible" to Playwright) and the hidden <button> under
  // it natively POSTs the form to ".../undefined" (-> maintenance page). The overlay's own click handler is the
  // real submit: click it when it has a box, else dispatch the click to it.
  const overlay = overlays.first();
  if (await overlay.isVisible().catch(() => false)) await overlay.click({ timeout: 5000 });
  else await overlay.dispatchEvent('click');
}

type AuthResult = 'ok' | 'unverified' | 'bad' | 'exists' | 'verify-screen' | 'unknown';

async function outcomeOfAuth(page: Page, timeoutMs: number): Promise<AuthResult> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await checkChallenge(page);
    const st = await pageState(page);
    if (st === 'wizard' || st === 'job' || st === 'menu') return 'ok';
    if (st === 'verify') return 'verify-screen';
    const err = await visibleErrorText(page);
    if (err) {
      if (S.existsText.test(err)) return 'exists';
      if (S.unverifiedText.test(err)) return 'unverified';
      if (S.badLoginText.test(err)) return 'bad';
      return 'bad';
    }
    await page.waitForTimeout(250).catch(() => undefined);
  }
  return 'unknown';
}

async function signIn(page: Page, cred: WorkdayCredential): Promise<AuthResult> {
  await withoutTrace(page, async () => {
    await fillAuthField(page, S.email, cred.email);
    await fillAuthField(page, S.password, cred.password);
    await clickAuthButton(page, S.signInSubmit);
  });
  return outcomeOfAuth(page, 15_000);
}

async function createAccount(page: Page, host: string): Promise<AuthResult> {
  const store = requireStore(host);
  const email = rt.candidateEmail();
  if (!email) throw new WorkdayAccountError(host, 'no-email', 'profile.yml has no candidate.email to create the account with');
  const cred: WorkdayCredential = { host, email, password: generatePassword(), createdAt: rt.now().toISOString(), verified: false };
  // Saved BEFORE the create form is submitted: if the process dies mid-way the password is not lost.
  store.put(cred);
  const res = await withoutTrace(page, async () => {
    await fillAuthField(page, S.email, cred.email);
    await fillAuthField(page, S.password, cred.password);
    await fillAuthField(page, S.verifyPassword, cred.password);
    const box = await firstVisible(page.locator(S.createAccountCheckbox));
    if (box) await box.check({ force: true, timeout: 3000 }).catch(() => undefined);
    await clickAuthButton(page, S.createAccountSubmit);
    return outcomeOfAuth(page, 15_000);
  });
  if (res === 'exists') {
    // The password we generated is not the account's: drop it so it can never be mistaken for the real one.
    store.remove(host);
    return 'exists';
  }
  if (res === 'bad' || res === 'unknown') {
    const err = await visibleErrorText(page);
    store.remove(host);
    throw new WorkdayAccountError(host, 'create-failed', `account creation did not complete${err ? `: ${err.slice(0, 120)}` : ''}`);
  }
  if (res === 'ok') store.put({ ...cred, verified: true });
  return res;
}

function verificationLinkOk(link: string, host: string): boolean {
  try {
    const u = new URL(link);
    if (u.protocol !== 'https:' && !(rt.allowAnyHost && u.protocol === 'http:')) return false;
    return u.host === host || isWorkdayHost(u.host) || /(^|\.)myworkday\.com$/i.test(u.host) || rt.allowAnyHost;
  } catch {
    return false;
  }
}

async function followVerification(page: Page, cred: WorkdayCredential): Promise<void> {
  const link = rt.mail
    ? await rt.mail.findLink({ host: cred.host, email: cred.email, since: new Date(cred.createdAt), timeoutMs: rt.verifyWaitMs, purpose: 'verify' })
    : null;
  if (!link || !verificationLinkOk(link, cred.host)) {
    throw new WorkdayVerificationPending(cred.host, link ? 'the verification link points outside Workday' : rt.mail ? 'no verification e-mail arrived in time' : 'no mail reader is configured (GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD)');
  }
  await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(500);
}

/** The tenant says an account exists and we hold no working password: reset it through the mailbox, or hand over. */
async function recoverPassword(page: Page, host: string, email: string, applyUrl: string): Promise<void> {
  const store = requireStore(host);
  if (!rt.mail) throw new WorkdayAccountError(host, 'exists-no-password', 'an account already exists for this e-mail and no mail reader is configured to reset its password');
  const started = rt.now();
  if (!(await vis(page, S.forgotPasswordLink))) {
    const back = await firstVisible(page.locator(S.signInLink));
    if (back) await back.click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(400);
  }
  const forgot = await firstVisible(page.locator(S.forgotPasswordLink));
  if (!forgot) throw new WorkdayAccountError(host, 'exists-no-password', 'an account already exists and the sign-in page has no "forgot password" link');
  await forgot.click({ timeout: 4000 });
  await fillAuthField(page, S.email, email);
  const send = (await firstVisible(page.locator(S.forgotPasswordSubmit))) ?? (await firstVisible(page.getByRole('button', { name: /reset|send|submit|continue/i })));
  if (!send) throw new WorkdayAccountError(host, 'exists-no-password', 'could not find the reset-password submit button');
  await send.click({ timeout: 4000 });
  const link = await rt.mail.findLink({ host, email, since: started, timeoutMs: rt.verifyWaitMs, purpose: 'reset' });
  if (!link || !verificationLinkOk(link, host)) throw new WorkdayVerificationPending(host, 'no password-reset e-mail arrived in time');
  const password = generatePassword();
  store.put({ host, email, password, createdAt: rt.now().toISOString(), verified: false });
  await withoutTrace(page, async () => {
    await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const boxes = page.locator('input[type="password"]');
    const n = await boxes.count();
    let typed = 0;
    for (let i = 0; i < n; i++) {
      if (await boxes.nth(i).isVisible().catch(() => false)) {
        await boxes.nth(i).fill(password, { timeout: 5000 });
        typed++;
      }
    }
    if (typed === 0) throw new WorkdayAccountError(host, 'exists-no-password', 'the reset page has no password field');
    const go = await firstVisible(page.getByRole('button', { name: /reset|save|update|change|submit|continue/i }));
    if (!go) throw new WorkdayAccountError(host, 'exists-no-password', 'the reset page has no submit button');
    await go.click({ timeout: 5000 });
  });
  await page.waitForTimeout(800);
  await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
}

/**
 * A step's frame (progress bar, disabled Save and Continue) renders before its fields: wait until the fields are there
 * and the footer button is enabled, so a scan never sees an empty step.
 */
async function stepReady(page: Page, timeoutMs = 20_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const enabled = await page
      .locator(S.nextButton)
      .filter({ visible: true })
      .first()
      .isEnabled({ timeout: 500 })
      .catch(() => false);
    const fields = await page.locator(S.formField).filter({ visible: true }).count().catch(() => 0);
    if (enabled && (fields > 0 || (await atReview(page)))) return true;
    await page.waitForTimeout(250).catch(() => undefined);
  }
  return false;
}

/** Job page -> Apply -> Apply Manually -> (sign in | create account) -> first wizard step. */
async function openApplication(page: Page, applyUrl: string): Promise<void> {
  const host = new URL(applyUrl).host;
  await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
  await dismissCookies(page);
  await checkChallenge(page);
  let signIns = 0;
  let creates = 0;
  let verifies = 0;
  let reopened = 0;
  for (let i = 0; i < 14; i++) {
    const st = await waitState(page, 15_000);
    switch (st) {
      case 'wizard':
        if (await stepReady(page)) return;
        // Signing in from ".../apply/applyManually" when a draft for this job already exists makes Workday try to start
        // a second application (400) and the step never renders: go back to the job page and continue the draft.
        if (reopened++ > 0) throw new WorkdayWizardError('the application form did not load');
        await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
        break;
      case 'job': {
        const btn = (await firstVisible(page.locator(S.continueButton))) ?? (await firstVisible(page.locator(S.applyButton))) ?? (await firstVisible(page.getByRole('link', { name: S.applyButtonName }))) ?? (await firstVisible(page.getByRole('button', { name: S.applyButtonName })));
        if (!btn) throw new WorkdayWizardError('no Apply button on the job page');
        await btn.click({ timeout: 8000 });
        await page.waitForTimeout(400);
        break;
      }
      case 'menu': {
        const manual = (await firstVisible(page.locator(S.applyManually))) ?? (await firstVisible(page.getByRole('link', { name: S.applyManuallyName })));
        if (!manual) throw new WorkdayWizardError('the Apply menu has no "Apply Manually" option');
        await manual.click({ timeout: 8000 });
        await page.waitForTimeout(400);
        break;
      }
      case 'signin': {
        const store = rt.credentials;
        const cred = store?.get(host) ?? null;
        if (!cred) {
          const link = await firstVisible(page.locator(S.createAccountLink));
          if (!link) throw new WorkdayWizardError('the sign-in page has no "Create Account" link');
          await link.click({ timeout: 5000 });
          await page.waitForTimeout(300);
          break;
        }
        if (++signIns > 2) throw new WorkdayAccountError(host, 'bad-credentials', 'signing in kept failing');
        const r = await signIn(page, cred);
        if (r === 'ok') {
          if (!cred.verified) store!.put({ ...cred, verified: true });
          break;
        }
        if (r === 'unverified') {
          await followVerification(page, cred);
          break;
        }
        // Wrong password or unknown outcome: the stored password no longer works.
        if (rt.mail) {
          await recoverPassword(page, host, cred.email, applyUrl);
          break;
        }
        throw new WorkdayAccountError(host, 'bad-credentials', 'the stored password was not accepted and no mail reader is configured to reset it');
      }
      case 'create': {
        const store = rt.credentials;
        const cred = store?.get(host) ?? null;
        if (cred) {
          const back = await firstVisible(page.locator(S.signInLink));
          if (!back) throw new WorkdayWizardError('the create-account page has no "Sign In" link');
          await back.click({ timeout: 5000 });
          await page.waitForTimeout(300);
          break;
        }
        if (++creates > 1) throw new WorkdayAccountError(host, 'create-failed', 'account creation did not complete');
        const r = await createAccount(page, host);
        if (r === 'exists') {
          const email = rt.candidateEmail() ?? '';
          await recoverPassword(page, host, email, applyUrl);
        } else if (r === 'verify-screen') {
          await followVerification(page, store!.get(host)!);
        }
        break;
      }
      case 'verify': {
        const cred = rt.credentials?.get(host) ?? null;
        if (!cred || ++verifies > 2) throw new WorkdayVerificationPending(host);
        await followVerification(page, cred);
        break;
      }
      case 'closed':
        throw new WorkdayWizardError('the job posting is closed');
      case 'applied':
        throw new WorkdayWizardError('Workday says this job was already applied to from this account');
      default:
        throw new WorkdayWizardError(`unrecognised Workday page (${pathKey(page.url())})`);
    }
  }
  throw new WorkdayWizardError('could not get past the apply / sign-in screens');
}

// ── adapter ─────────────────────────────────────────────────────────────────

interface WalkState {
  /** Controls found on some step that the approved package does not account for. */
  unexpected: string[];
  reqId: string | null;
}
const walkStates = new WeakMap<object, WalkState>();

function sectionCounts(ids: Iterable<string>): { exp: number; edu: number } {
  const c = { exp: 0, edu: 0 };
  for (const id of ids) {
    const p = parseStructuredId(id);
    if (p) c[p.kind] = Math.max(c[p.kind], p.n);
  }
  return c;
}

/** Walk the wizard without submitting; returns every step's fields as they look once the probes are in. */
async function inspectWalk(page: Page, applyUrl: string): Promise<Identified[]> {
  await openApplication(page, applyUrl);
  const cv = rt.readCv();
  const want = { exp: Math.min(parseCvJobs(cv).length, WORKDAY_MAX_EXPERIENCE), edu: Math.min(parseCvEducation(cv).length, WORKDAY_MAX_EDUCATION) };
  const all: Identified[] = [];
  const used = new Set<string>();
  for (let step = 1; step <= MAX_STEPS; step++) {
    await checkChallenge(page);
    await stepReady(page);
    await ensureEntries(page, want);
    const first = await scanStep(page, step, used);
    if (await atReview(page)) return all;
    const options = new Map<string, Array<{ label: string; value: string }>>();
    for (const f of first.ids) if (f.kind === 'listbox' || f.kind === 'prompt') options.set(f.id, await enumerateOptions(page, f));
    await probeStep(page, step, used, options, cv);
    const settled = await scanStep(page, step, used);
    const ids = settled.ids.map((f): Identified => {
      const opts = options.get(f.id);
      if (!opts) return f;
      if (opts.length === 0) return { ...f, type: f.kind === 'listbox' ? 'select' : 'text', options: [] };
      return { ...f, type: 'select', options: opts };
    });
    all.push(...ids);
    for (const f of ids) used.add(f.id);
    const before = sigOf(settled.scan, settled.scan.fields.map((f) => f.label));
    await rt.sleep(rt.stepDelayMs);
    let r = await advance(page, before);
    if (!r.advanced) {
      await probeStep(page, step, used, options, cv);
      await rt.sleep(rt.stepDelayMs);
      const again = await scan(page);
      r = await advance(page, sigOf(again, again.fields.map((f) => f.label)));
    }
    if (!r.advanced) throw new WorkdayWizardError(`step ${step} did not advance: ${r.errors.join('; ') || 'no change after Save and Continue'}`);
  }
  throw new WorkdayWizardError(`more than ${MAX_STEPS} steps: giving up`);
}

export const workdayAdapter: AtsAdapter = (() => {
  const blockOf = (e: unknown): { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } => {
    if (e instanceof WorkdayChallengeError) return { kind: 'captcha', detail: e.detail };
    if (e instanceof WorkdayAccountError || e instanceof WorkdayVerificationPending) return { kind: 'auth', detail: e.message };
    return { kind: 'unsupported', detail: (e instanceof Error ? e.message : String(e)).split('\n')[0]! };
  };

  async function resolveReview(page: Page): Promise<{ form: Locator; button: Locator }> {
    const submit = await submitButtons(page);
    if (submit.length !== 1) throw new SubmitGuardError(`expected exactly one Submit button on the Review step, found ${submit.length}`);
    if ((await advanceButtons(page)).length > 0) throw new SubmitGuardError('the wizard is not on its final Review step (a Save and Continue button is still showing)');
    const st = walkStates.get(page);
    if (st && st.unexpected.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${st.unexpected.slice(0, 8).join(', ')}`);
    if (await vis(page, S.error)) throw new SubmitGuardError(`the page shows an error: ${(await visibleErrorText(page)).slice(0, 120)}`);
    let form: Locator | null = null;
    for (const sel of S.root) {
      const l = page.locator(sel).first();
      if ((await l.count()) > 0 && (await l.isVisible().catch(() => false))) {
        form = l;
        break;
      }
    }
    return { form: form ?? page.locator('body'), button: submit[0]! };
  }

  async function verifyReview(page: Page): Promise<Locator> {
    const ctx = fillContexts.get(page);
    if (!ctx) throw new SubmitGuardError('page was not filled by this adapter');
    const url = page.url();
    if (!hostAllowed(url, ctx.applyUrl, ctx.hosts)) throw new SubmitGuardError(`unexpected page host: ${(() => { try { return new URL(url).host; } catch { return url; } })()}`);
    const chal = await challengeOf(page);
    if (chal) throw new SubmitGuardError(`challenge on the page: ${chal.detail}`);
    const { form, button } = await ctx.resolveForm(page, ctx.anchorId);
    const extra = await unexpectedPrefilled(form, [...ctx.packageIds]);
    if (extra.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${extra.slice(0, 8).join(', ')}`);
    return button;
  }

  return {
    ats: 'workday',

    matches(url: string): boolean {
      return isWorkdayUrl(url);
    },

    async extractForm(job): Promise<FormSchema> {
      const applyUrl = job.applicationUrl ?? job.url;
      if (!hostOk(applyUrl)) throw new Error(`workday apply URL is not on a Workday host: ${applyUrl}`);
      const fields = await withWorkdayPage((page) => inspectWalk(page, applyUrl));
      return { ats: 'workday', jobUrl: job.url, applyUrl, source: 'browser', fetchedAt: new Date().toISOString(), fields: fields.map(toFormField) };
    },

    async fill(pageArg, schema, values, files) {
      const page = pageArg as Page;
      const results: FieldFillResult[] = [];
      fillContexts.delete(page);
      walkStates.delete(page);
      const byValue = new Map<string, ResolvedField>(values.map((v) => [v.fieldId, v]));
      const packageIds = new Set<string>();
      for (const v of values) if (v.value !== null && !v.needsHuman) packageIds.add(v.fieldId);
      const schemaIds = new Set(schema.fields.map((f) => f.id));
      const state: WalkState = { unexpected: [], reqId: requisitionOf(schema.jobUrl) };
      const done = new Set<string>();
      const finish = (blocked: { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } | null) => {
        for (const f of schema.fields) if (!done.has(f.id)) results.push({ fieldId: f.id, filled: false, readBack: null, error: blocked ? 'step not reached' : null });
        results.sort((a, b) => schema.fields.findIndex((f) => f.id === a.fieldId) - schema.fields.findIndex((f) => f.id === b.fieldId));
        return { results, blocked };
      };
      try {
        if (!hostOk(schema.applyUrl)) return finish({ kind: 'unsupported', detail: `not a Workday host: ${schema.applyUrl}` });
        await openApplication(page, schema.applyUrl);
        const want = sectionCounts(schemaIds);
        const used = new Set<string>();
        let reached = false;
        for (let step = 1; step <= MAX_STEPS; step++) {
          await checkChallenge(page);
          await stepReady(page);
          await ensureEntries(page, want);
          if (await atReview(page)) {
            reached = true;
            break;
          }
          const processed = new Set<string>();
          // Typing into a text control cannot reveal or hide other controls, so the scan is reused until a
          // dropdown / radio / checkbox changes something (and once more at the end to be sure nothing new appeared).
          let cache: Step | null = null;
          for (let guard = 0; guard < 60; guard++) {
            const reused = cache !== null;
            const cur: Step = cache ?? (await scanStep(page, step, used));
            cache = cur;
            const f = cur.ids.find((x) => schemaIds.has(x.id) && !processed.has(x.id));
            if (!f && reused) {
              cache = null;
              continue;
            }
            if (!f) {
              for (const x of cur.ids) if (!schemaIds.has(x.id) && x.current !== null && !processed.has(x.id)) state.unexpected.push(x.id);
              break;
            }
            processed.add(f.id);
            done.add(f.id);
            const rv = byValue.get(f.id);
            if (!rv || rv.value === null || rv.needsHuman) {
              // No approved value: empty text controls are cleared; anything else pre-filled by the site cannot be un-answered.
              if (f.current !== null && f.kind !== 'file') {
                if (f.kind === 'text' || f.kind === 'textarea') await loc(page, f).fill('', { timeout: 5000 }).catch(() => undefined);
                else if (f.kind !== 'checkbox' || f.required) state.unexpected.push(f.id);
              }
              results.push({ fieldId: f.id, filled: false, readBack: null, error: null });
              if (f.kind !== 'text' && f.kind !== 'textarea') cache = null;
              continue;
            }
            results.push(await fillOne(page, f, rv.value, files));
            if (f.kind !== 'text' && f.kind !== 'textarea' && f.kind !== 'date' && f.kind !== 'file') cache = null;
          }
          const last = await scanStep(page, step, used);
          for (const x of last.ids) used.add(x.id);
          const before = sigOf(last.scan, last.scan.fields.map((f) => f.label));
          await rt.sleep(rt.stepDelayMs);
          const r = await advance(page, before);
          if (!r.advanced) return finish({ kind: 'unsupported', detail: `step ${step} did not advance: ${r.errors.join('; ') || 'no change after Save and Continue'}` });
        }
        if (!reached) return finish({ kind: 'unsupported', detail: 'review step not reached' });
        walkStates.set(page, state);
        const block = finish(null);
        const host = new URL(schema.applyUrl).host;
        if (!hostAllowed(page.url(), schema.applyUrl, [host])) return { results: block.results, blocked: { kind: 'unsupported', detail: `unexpected page host: ${page.url()}` } };
        const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
        fillContexts.set(page, {
          applyUrl: schema.applyUrl,
          hosts: [host],
          resolveForm: (p) => resolveReview(p),
          settledKey: pathKey(page.url()),
          anchorId: anchor?.fieldId ?? results[0]?.fieldId ?? 'resume',
          packageIds,
        });
        return block;
      } catch (e) {
        if (e instanceof WorkdayChallengeError || e instanceof WorkdayWizardError || e instanceof WorkdayAccountError || e instanceof WorkdayVerificationPending) return finish(blockOf(e));
        throw e;
      }
    },

    /** Re-verifies host, the Review step, exactly one Submit button and no unaccounted field; throws SubmitGuardError BEFORE clicking. */
    async submit(pageArg: unknown): Promise<void> {
      const button = await verifyReview(pageArg as Page);
      await button.click({ timeout: 10_000 });
    },

    async detectOutcome(pageArg: unknown): Promise<Evidence | null> {
      const page = pageArg as Page;
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      if (!hostOk(page.url())) return null;
      const body = await bodyText(page);
      // A success message while the Submit button is still showing is not a confirmation.
      if (await atReview(page).catch(() => false)) return null;
      let m = body.match(S.successText);
      const st = walkStates.get(page);
      if (!m && /\/userHome\b/i.test(page.url()) && st?.reqId) {
        // Candidate home: the job is listed with a "Submitted" status next to its requisition id.
        const at = body.indexOf(st.reqId);
        if (at >= 0) m = body.slice(at, at + 400).match(/\bSubmitted\b[^\n]*/i);
      }
      if (!m) return null;
      const ref = body.match(/(?:reference|confirmation|application|requisition)\s*(?:id|number|#)?[^\n:#]*[:#]\s*([A-Za-z0-9-]{4,})/i);
      return { confirmationText: m[0].trim().slice(0, 300), referenceNumber: ref ? ref[1]! : null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
    },
  };
})();

/** Diagnostics for a live debug session (no filling): what the scanner sees on the current step. */
export async function workdayDiagnose(page: Page): Promise<Array<Record<string, unknown>>> {
  const s = await scan(page);
  const out: Array<Record<string, unknown>> = [];
  for (const f of identify(0, s.fields, new Set())) {
    const opts = f.kind === 'listbox' || f.kind === 'prompt' ? await enumerateOptions(page, f) : f.options;
    out.push({ id: f.id, kind: f.kind, type: f.type, label: f.label, required: f.required, current: f.current, autoId: f.autoId, options: opts.length, sample: opts.slice(0, 6).map((o) => o.label) });
  }
  return out;
}
