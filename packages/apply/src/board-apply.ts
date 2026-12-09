import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { Frame, Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { BoardGuard, detectChallenge, launchBoardContext, localClock, readGuardState, type Challenge } from '@career-ops/sources';
import { fillContexts, hostAllowed, matchLocationOption, pathKey, stripControl, SubmitGuardError, unexpectedPrefilled } from './greenhouse.ts';

// In-platform ("Easy Apply" style) application engine shared by the LinkedIn and Indeed adapters.
//
// The flow is a multi-step wizard: open the job page, click the apply button (opens the wizard), then per step
// scan the fields, optionally fill them, and press Next/Continue/Review until the Review step (the one with the
// Submit button). inspect (extractForm) walks WITHOUT submitting and discards the wizard; fill (fill) re-walks and
// fills each step and stops on Review; submit (submit) clicks the one Submit button after the guards pass.
//
// Safety envelope (the same one discovery uses, boards/guard.ts): every page load / wizard step is counted against
// the platform's daily counters, a challenge on ANY step stops everything (no retry, no workaround), and a separate
// cap limits in-platform submissions per day (job_sources.config.limits.applyPerDay, default 5).
// Nothing here evades anything: no stealth, no fingerprint changes, no CAPTCHA solving.

export type BoardKind = 'linkedin' | 'indeed' | 'ziprecruiter';
export type Scope = Page | Frame;

/** Attribute the scanner stamps on the controls it reports, so fill can find them again. */
export const STAMP_ATTR = 'data-co-i';
export const DEFAULT_APPLY_PER_DAY = 5;
const MAX_STEPS = 15;

// ── errors ──────────────────────────────────────────────────────────────────

/** Out of hours / daily envelope exhausted / platform paused. The worker turns it into a deferral. */
export class BoardBudgetError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'BoardBudgetError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** A login wall / checkpoint / CAPTCHA appeared. Stop, never retry around it. */
export class BoardChallengeError extends Error {
  readonly challenge: Challenge;
  constructor(challenge: Challenge) {
    super(`challenge: ${challenge.detail}`);
    this.name = 'BoardChallengeError';
    this.challenge = challenge;
  }
}

/** The wizard is not something this engine can walk (no apply button, stuck step, too many steps). */
export class BoardWizardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoardWizardError';
  }
}

/**
 * The board's own validation rejected a value the agent filled ("Invalid input", "Enter a number", ...). That is a
 * problem with our answer, not an unsupported form: the caller retries once and then fails the row with this reason.
 */
export class BoardValidationError extends BoardWizardError {
  constructor(message: string) {
    super(message);
    this.name = 'BoardValidationError';
  }
}

/**
 * The board has no in-platform form for this posting: it sends applicants to the employer / an ATS. `externalUrl` is
 * the destination when the page told us (an "Apply on company site" link / popup); null when even that is missing.
 * The worker resolves it to a supported ATS adapter, or parks the application as APPLY_MANUALLY — it never retries.
 */
export class BoardExternalApplyError extends BoardWizardError {
  readonly externalUrl: string | null;
  constructor(message: string, externalUrl: string | null = null) {
    super(message);
    this.name = 'BoardExternalApplyError';
    this.externalUrl = externalUrl;
  }
}

const BOARD_HOST = /(^|\.)(linkedin|indeed|ziprecruiter|glassdoor|google)\./i;

/** An http(s) URL that leaves the job board (the employer page / ATS form). */
export function isExternalApplyUrl(href: string | null | undefined, base?: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (!/^https?:$/.test(u.protocol) || BOARD_HOST.test(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** "Apply on company site/website" — the control that leaves the board. Never the in-platform apply button. */
const EXTERNAL_APPLY_NAME = /^apply on (the )?(company|employer)('s)? (site|website)$/i;

async function visibleOrNull(l: Locator): Promise<Locator | null> {
  return (await l.count()) > 0 && (await l.first().isVisible().catch(() => false)) ? l.first() : null;
}

/**
 * Where the board's "Apply on company site" button goes, WITHOUT submitting anything: the link's href when it has one,
 * else the URL of the tab the button opens (closed at once). null = no external apply control on the page.
 * A generic "Apply" button is only clicked when the caller says it is the external control (LinkedIn's job page);
 * on ZipRecruiter a bare "Apply" can be 1-Click Apply, so it is never clicked here.
 */
export async function externalApplyTarget(page: Page, opts: { allowGenericApply?: boolean } = {}): Promise<string | null> {
  let control = await visibleOrNull(page.getByRole('button', { name: EXTERNAL_APPLY_NAME }).or(page.getByRole('link', { name: EXTERNAL_APPLY_NAME })));
  if (!control && opts.allowGenericApply) {
    control = await visibleOrNull(page.getByRole('button', { name: /^apply$/i }).or(page.getByRole('link', { name: /^apply$/i })));
  }
  if (!control) return null;
  const tag = await control.evaluate((e) => String((e as unknown as { tagName?: string }).tagName ?? '')).catch(() => '');
  if (tag.toLowerCase() === 'a') {
    const direct = isExternalApplyUrl(await control.getAttribute('href').catch(() => null), page.url());
    if (direct) return direct;
  }
  const popup = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
  await control.click({ timeout: 8000 }).catch(() => undefined);
  const opened = await popup;
  if (!opened) return isExternalApplyUrl(page.url());
  await opened.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
  const target = opened.url();
  await opened.close().catch(() => undefined);
  return isExternalApplyUrl(target);
}

// ── runtime config + budget store ───────────────────────────────────────────

export interface BoardStoreState {
  config: Record<string, unknown>;
  blockedUntil: Date | null;
}

export interface BoardStore {
  /** The platform's job_sources.config (+ blockedUntil). `seed` is a fallback for stores that hold no config of their own. */
  read(kind: BoardKind, seed: Record<string, unknown>): Promise<BoardStoreState>;
  /** Add to today's counters (guard.loads / guard.views / applyCounter.count). */
  bump(kind: BoardKind, d: { day: string; loads?: number; views?: number; applies?: number }): Promise<void>;
  /** A challenge was seen: pause the platform until `until` and surface it to the human. */
  challenge(kind: BoardKind, c: Challenge, until: Date): Promise<void>;
}

interface Mem {
  guard?: Record<string, unknown>;
  applyCounter?: { day: string; count: number };
  blockedUntil?: Date;
}
const memory = new Map<BoardKind, Mem>();

export const memoryBoardStore: BoardStore = {
  async read(kind, seed) {
    const m = memory.get(kind) ?? {};
    return { config: { ...seed, ...(m.guard ? { guard: m.guard } : {}), ...(m.applyCounter ? { applyCounter: m.applyCounter } : {}) }, blockedUntil: m.blockedUntil ?? null };
  },
  async bump(kind, d) {
    const m = memory.get(kind) ?? {};
    const g = readGuardState({ guard: m.guard }, d.day);
    g.loads += d.loads ?? 0;
    g.views += d.views ?? 0;
    m.guard = { ...g };
    if (d.applies) {
      const c = m.applyCounter && m.applyCounter.day === d.day ? m.applyCounter.count : 0;
      m.applyCounter = { day: d.day, count: c + d.applies };
    }
    memory.set(kind, m);
  },
  async challenge(kind, c, until) {
    const m = memory.get(kind) ?? {};
    m.blockedUntil = until;
    m.guard = { ...(m.guard ?? {}), lastChallenge: { at: new Date().toISOString(), kind: c.kind, detail: c.detail, url: c.url } };
    memory.set(kind, m);
  },
};

export interface BoardRuntime {
  store: BoardStore;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Run `fn` with the logged-in page of the platform (the worker wires its shared session manager here). Default: own real-Chrome context. */
  withPage?: <T>(kind: BoardKind, fn: (page: Page) => Promise<T>) => Promise<T>;
  /** Pause between wizard steps (ms + random spread). */
  stepDelayMs: number;
  stepSpreadMs: number;
  /** Override of the minimum gap between page loads (tests only; null = the platform limit). */
  gapMs: number | null;
  /** Accept file: URLs as apply URLs (fixture tests only). */
  allowFile: boolean;
  /** Refuse unless job_sources.config.session_ok is true (the account was connected with `npm run connect`). The worker turns this on. */
  requireSession: boolean;
}

const defaults = (): BoardRuntime => ({
  store: memoryBoardStore,
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  random: Math.random,
  stepDelayMs: 1200,
  stepSpreadMs: 1500,
  gapMs: null,
  allowFile: false,
  requireSession: false,
});
let rt: BoardRuntime = defaults();

export function configureBoardApply(patch: Partial<BoardRuntime>): void {
  rt = { ...rt, ...patch };
}
export function resetBoardApply(): void {
  rt = defaults();
  memory.clear();
  lastLoad.clear();
  chain.clear();
}
export const boardRuntime = (): BoardRuntime => rt;

const lastLoad = new Map<BoardKind, number>();
const chain = new Map<BoardKind, Promise<unknown>>();

/** The logged-in page of a platform. Serialised per platform (a Chrome profile directory cannot be opened twice). */
export async function withBoardPage<T>(kind: BoardKind, fn: (page: Page) => Promise<T>): Promise<T> {
  if (rt.withPage) return rt.withPage(kind, fn);
  const prev = chain.get(kind) ?? Promise.resolve();
  const run = async (): Promise<T> => {
    const context = await launchBoardContext(kind);
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      return await fn(page);
    } finally {
      await context.close().catch(() => undefined);
    }
  };
  const next = prev.catch(() => undefined).then(run);
  chain.set(kind, next);
  return next;
}

export function readApplyPerDay(config: Record<string, unknown>): number {
  const o = (config.limits && typeof config.limits === 'object' ? config.limits : {}) as Record<string, unknown>;
  const v = o.applyPerDay;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DEFAULT_APPLY_PER_DAY;
}

function readApplyCount(config: Record<string, unknown>, day: string): number {
  const c = config.applyCounter as { day?: unknown; count?: unknown } | undefined;
  return c && c.day === day && typeof c.count === 'number' ? c.count : 0;
}

export type Enforce = 'defer' | 'count';

/**
 * Per-operation view of the platform's daily envelope. `enforce: 'defer'` (inspect) refuses out of hours / over the
 * view cap with a BoardBudgetError; 'count' (fill, submit: the human already approved) only counts, but still honours
 * a platform pause caused by a challenge.
 */
export class BoardBudget {
  readonly kind: BoardKind;
  private seed: Record<string, unknown>;
  private enforce: Enforce;

  constructor(kind: BoardKind, seed: Record<string, unknown>, enforce: Enforce) {
    this.kind = kind;
    this.seed = seed;
    this.enforce = enforce;
  }

  private async snapshot() {
    const st = await rt.store.read(this.kind, this.seed);
    const guard = new BoardGuard(this.kind, st.config, rt.now);
    return { st, guard, day: localClock(rt.now(), guard.limits.timezone).day };
  }

  /** Is the platform paused (a challenge was seen recently)? Returns the pause end or null. */
  async pausedUntil(): Promise<Date | null> {
    const { st } = await this.snapshot();
    return st.blockedUntil && st.blockedUntil.getTime() > rt.now().getTime() ? st.blockedUntil : null;
  }

  /** Count one page load (a navigation) or wizard step. Throws BoardBudgetError when the envelope forbids it. */
  async load(o: { view?: boolean; navigation?: boolean } = {}): Promise<void> {
    const { st, guard, day } = await this.snapshot();
    const now = rt.now();
    if (st.blockedUntil && st.blockedUntil.getTime() > now.getTime()) {
      throw new BoardBudgetError(`${this.kind} is paused until ${st.blockedUntil.toISOString()} (a challenge was seen)`, Math.max(60_000, st.blockedUntil.getTime() - now.getTime()));
    }
    if (rt.requireSession && st.config.session_ok !== true) {
      throw new BoardBudgetError(`${this.kind} is not connected: run npm run connect -- ${this.kind}`, 6 * 3_600_000);
    }
    if (this.enforce === 'defer') {
      if (!guard.inHours()) throw new BoardBudgetError(`${this.kind}: outside ${guard.limits.hoursStart}:00-${guard.limits.hoursEnd}:00 ${guard.limits.timezone}`, 30 * 60_000);
      if (o.view && guard.state.views >= guard.limits.maxDetailViewsPerDay) {
        throw new BoardBudgetError(`${this.kind}: detail-view cap reached (${guard.state.views}/${guard.limits.maxDetailViewsPerDay} today)`, 60 * 60_000);
      }
    }
    if (o.navigation) {
      const gap = rt.gapMs ?? guard.limits.minGapMs;
      const last = lastLoad.get(this.kind) ?? 0;
      if (last > 0 && gap > 0) {
        const wait = last + gap + Math.floor(rt.random() * (rt.gapMs === null ? guard.limits.spreadMs : 0)) - Date.now();
        if (wait > 0) await rt.sleep(wait);
      }
      lastLoad.set(this.kind, Date.now());
    }
    await rt.store.bump(this.kind, { day, loads: 1, ...(o.view ? { views: 1 } : {}) });
  }

  async noteChallenge(c: Challenge): Promise<void> {
    const { guard } = await this.snapshot();
    await rt.store.challenge(this.kind, c, new Date(rt.now().getTime() + guard.limits.pauseHours * 3_600_000)).catch(() => undefined);
  }

  /** In-platform submissions today vs the cap. */
  async applyUsage(): Promise<{ used: number; cap: number }> {
    const { st, guard } = await this.snapshot();
    const day = localClock(rt.now(), guard.limits.timezone).day;
    return { used: readApplyCount(st.config, day), cap: readApplyPerDay(st.config) };
  }

  async recordApply(): Promise<void> {
    const { day } = await this.snapshot();
    await rt.store.bump(this.kind, { day, applies: 1 }).catch(() => undefined);
  }

  async pause(): Promise<void> {
    const ms = rt.stepDelayMs + Math.floor(rt.random() * rt.stepSpreadMs);
    if (ms > 0) await rt.sleep(ms);
  }
}

// ── platform spec ───────────────────────────────────────────────────────────

export interface BoardApplySpec {
  kind: BoardKind;
  /** Hosts the wizard may live on (plus exactly the approved apply URL's host). */
  hosts: readonly string[];
  /** Wizard root (modal / apply container). The first visible match is scanned. */
  rootSel: string;
  /** Wrapper of one question (label + control), used to find labels. */
  containerSel: string;
  /** Visible validation messages. */
  errorSel: string;
  /** Button names. */
  advanceName: RegExp;
  submitName: RegExp;
  /** Labels of controls the engine never reports (pre-checked "follow company" etc.): unchecked, never answered. */
  noiseLabel: RegExp;
  /** Confirmation text after submit. */
  successText: RegExp;
  /** Navigate to the job page, press the apply button, return the scope that holds the wizard. Counts its page load. */
  open(page: Page, applyUrl: string, budget: BoardBudget): Promise<Scope>;
  /** Leave the wizard WITHOUT saving a draft (inspect only). */
  discard(page: Page, scope: Scope): Promise<void>;
  /** Is this URL on the platform (adapter.matches)? */
  matches(url: string): boolean;
}

// ── scanning (runs in the browser) ──────────────────────────────────────────

export interface Scanned {
  label: string;
  type: FormField['type'];
  required: boolean;
  options: Array<{ label: string; value: string }>;
  /** Current value in the DOM: text, selected option label, checked option label(s), 'true'/'false' for a checkbox. null = empty. */
  current: string | null;
  /** Stamp indices of the controls (several for a radio / checkbox group). */
  idx: number[];
  combobox: boolean;
}

export interface ScanResult {
  fields: Scanned[];
  heading: string;
  progress: string;
  errors: string[];
}

interface ScanArg {
  rootSel: string;
  containerSel: string;
  errorSel: string;
  stamp: string;
}

/** Serialised into the page by Playwright: no closures, no imports. DOM lib is not in the tsconfig, hence `any`. */
function scanFn(arg: ScanArg): ScanResult {
  const g = globalThis as any;
  const doc = g.document;
  const norm = (s: unknown): string => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  // Sites render a visible label plus a visually-hidden copy ("Email addressEmail address"): collapse the repeat.
  const dedupe = (s: unknown): string => {
    const t = norm(s);
    const m = /^(.{2,}?)\s*\1$/.exec(t);
    return m ? m[1]! : t;
  };
  const roots: any[] = Array.from(doc.querySelectorAll(arg.rootSel));
  const root = roots.find((r) => r.getClientRects().length > 0) ?? roots[0] ?? doc.body;
  // Stamps are kept between scans so an index handed out earlier stays valid; only new controls get a new number.
  let next = 0;
  for (const e of Array.from(doc.querySelectorAll(`[${arg.stamp}]`)) as any[]) next = Math.max(next, Number(e.getAttribute(arg.stamp)) + 1);
  const stamp = (el: any): number => {
    const cur = el.getAttribute(arg.stamp);
    if (cur !== null && cur !== '') return Number(cur);
    const i = next++;
    el.setAttribute(arg.stamp, String(i));
    return i;
  };
  const shown = (el: any): boolean => el.getClientRects().length > 0;
  const idText = (ids: string): string =>
    ids
      .split(/\s+/)
      .map((i) => dedupe(doc.getElementById(i)?.textContent))
      .filter(Boolean)
      .join(' ');
  const rawLabel = (el: any): string => {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = idText(lb);
      if (t) return t;
    }
    if (el.id) {
      const l = doc.querySelector(`label[for="${String(el.id).replace(/"/g, '\\"')}"]`);
      if (l && norm(l.textContent)) return dedupe(l.textContent);
    }
    const wl = el.closest('label');
    if (wl) {
      const c = wl.cloneNode(true);
      for (const x of Array.from(c.querySelectorAll('input,select,textarea,option')) as any[]) x.remove();
      const t = dedupe(c.textContent);
      if (t) return t;
    }
    const al = el.getAttribute('aria-label');
    if (al && norm(al)) return norm(al);
    const c = el.closest(arg.containerSel);
    if (c) {
      const l = c.querySelector('legend, label, [class*="label"], [data-test-form-element-label]');
      if (l && l !== el) {
        const t = dedupe(l.textContent);
        if (t) return t;
      }
    }
    return norm(el.getAttribute('placeholder')) || norm(el.getAttribute('name'));
  };
  const groupLabel = (members: any[], optLabels: string[]): string => {
    const first = members[0];
    const lg = first.closest('fieldset')?.querySelector('legend');
    if (lg && norm(lg.textContent)) return dedupe(lg.textContent);
    const rg = first.closest('[role="radiogroup"],[role="group"]');
    if (rg) {
      const lb = rg.getAttribute('aria-labelledby');
      if (lb && idText(lb)) return idText(lb);
      const al = rg.getAttribute('aria-label');
      if (al && norm(al)) return norm(al);
    }
    const c = first.closest(arg.containerSel);
    if (c) {
      for (const e of Array.from(c.querySelectorAll('legend, [data-test-form-element-label], [class*="label"], [class*="title"], span, p, div')) as any[]) {
        if (e.querySelector('input,select,textarea')) continue;
        const t = dedupe(e.textContent);
        if (t && !optLabels.includes(t) && !/^(required|optional)$/i.test(t)) return t;
      }
    }
    return '';
  };
  const cleanLabel = (raw: string): { label: string; required: boolean | null } => {
    let l = raw;
    let required: boolean | null = null;
    if (/\*/.test(l) || /\brequired\b/i.test(l)) required = true;
    if (/\(optional\)|\boptional\b/i.test(l)) required = false;
    l = l.replace(/\*/g, ' ').replace(/\(?\brequired\b\)?/gi, ' ').replace(/\(?\boptional\b\)?/gi, ' ');
    return { label: norm(l), required };
  };

  const out: Scanned[] = [];
  const radios = new Map<string, any>();
  const boxes = new Map<string, any>();
  const els: any[] = Array.from(root.querySelectorAll('input, select, textarea'));
  for (const el of els) {
    const tag = String(el.tagName).toLowerCase();
    const type = String(el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
    if (tag === 'input' && ['hidden', 'submit', 'button', 'image', 'reset', 'search'].includes(type)) continue;
    if (el.disabled || el.closest('[hidden]')) continue;
    const isFile = type === 'file';
    const container = el.closest(arg.containerSel);
    if (!isFile && !shown(el) && !(['radio', 'checkbox'].includes(type) && container && shown(container))) continue;

    if (type === 'radio' || type === 'checkbox') {
      const key = `${type}:${el.getAttribute('name') || (container ? Array.from(root.querySelectorAll(arg.containerSel)).indexOf(container) : out.length)}`;
      const map = type === 'radio' ? radios : boxes;
      let grp = map.get(key);
      if (!grp) {
        grp = { members: [] as any[], index: out.length };
        map.set(key, grp);
        out.push({ label: '', type: type === 'radio' ? 'radio' : 'checkbox', required: false, options: [], current: null, idx: [], combobox: false });
      }
      grp.members.push(el);
      continue;
    }

    const rl = rawLabel(el);
    const cl = cleanLabel(rl);
    const f: Scanned = { label: cl.label, type: 'text', required: cl.required === true || el.required === true || el.getAttribute('aria-required') === 'true', options: [], current: null, idx: [stamp(el)], combobox: false };
    if (cl.required === false) f.required = false;
    if (isFile) {
      f.type = 'file';
      f.label = f.label || 'Resume';
      f.current = el.files && el.files[0] ? el.files[0].name : null;
    } else if (tag === 'select') {
      f.type = 'select';
      const opts: any[] = Array.from(el.options);
      f.options = opts
        .filter((o) => String(o.value) !== '' && !/^(select|choose|please select)\b/i.test(norm(o.textContent)))
        .map((o) => ({ label: norm(o.textContent), value: norm(o.textContent) }));
      const sel = el.selectedIndex >= 0 ? opts[el.selectedIndex] : null;
      f.current = sel && String(sel.value) !== '' && !/^(select|choose|please select)\b/i.test(norm(sel.textContent)) ? norm(sel.textContent) : null;
    } else if (tag === 'textarea') {
      f.type = 'textarea';
      f.current = norm(el.value) ? String(el.value) : null;
    } else {
      f.type = type === 'email' ? 'email' : type === 'tel' ? 'tel' : type === 'url' ? 'url' : type === 'number' ? 'number' : type === 'date' ? 'date' : 'text';
      f.current = norm(el.value) ? String(el.value) : null;
      f.combobox = el.getAttribute('role') === 'combobox' || !!el.getAttribute('aria-autocomplete');
    }
    out.push(f);
  }

  const fileName = (s: string): boolean => /\.(pdf|docx?|rtf|txt)$/i.test(norm(s));
  const finishGroup = (grp: any, isRadio: boolean): void => {
    const members: any[] = grp.members;
    const optLabels = members.map((m) => dedupe(rawLabel(m)) || norm(m.value));
    const f = out[grp.index]!;
    const gl = groupLabel(members, optLabels);
    const cl = cleanLabel(gl);
    const single = !isRadio && members.length === 1;
    // LinkedIn's resume step is a radio group whose "options" are the stored resume filenames; there is no
    // input[type=file] until "Upload resume" is pressed. Report it as the file field it is, so the worker resolves
    // the tailored PDF deterministically instead of treating the filenames as a question for the model.
    const picker = isRadio && optLabels.length > 0 && optLabels.some(fileName) && (/\b(resume|cv|curriculum)\b/i.test(cl.label) || optLabels.every(fileName));
    if (single) {
      // A lone checkbox is its own question (consent, "follow company"): the option label is the question.
      const o = cleanLabel(optLabels[0]!);
      f.label = cl.label && o.label && cl.label !== o.label ? `${cl.label}: ${o.label}` : o.label || cl.label;
      f.type = 'checkbox';
      f.required = members[0].required === true || members[0].getAttribute('aria-required') === 'true' || o.required === true || cl.required === true;
      f.current = members[0].checked ? 'true' : null;
    } else {
      f.label = cl.label || optLabels.join(' / ');
      f.type = picker ? 'file' : isRadio ? 'radio' : 'multiselect';
      f.options = optLabels.map((l) => ({ label: cleanLabel(l).label, value: cleanLabel(l).label }));
      f.required = picker || cl.required === true || members.some((m) => m.required === true || m.getAttribute('aria-required') === 'true');
      if (cl.required === false && !picker) f.required = false;
      const checked = members.map((m, i) => (m.checked ? f.options[i]!.label : null)).filter((x): x is string => x !== null);
      f.current = checked.length > 0 ? checked.join(' | ') : null;
    }
    f.idx = members.map((m) => stamp(m));
  };
  for (const grp of radios.values()) finishGroup(grp, true);
  for (const grp of boxes.values()) finishGroup(grp, false);
  // Keep DOM order: groups were appended in place, ordering by first member position is already the push order.

  const errors: string[] = [];
  const pushError = (t: string): void => {
    const v = t.slice(0, 160);
    if (v && !errors.includes(v)) errors.push(v);
  };
  for (const e of Array.from(root.querySelectorAll(arg.errorSel)) as any[]) {
    const t = norm(e.textContent);
    if (t && shown(e)) pushError(t);
  }
  // Some sites (LinkedIn's 2026-10 form) render validation as plain text with no error class/role: "Invalid input".
  // Read short visible leaf text only, so a whole question/section can never be mistaken for an error.
  const ERROR_TEXT = /^(invalid( input| value| format| entry)?|required|this field is required|please (enter|select|choose|provide|complete)\b[^]{0,80}|enter a valid\b[^]{0,80}|must be\b[^]{0,80}|not a valid\b[^]{0,80})$/i;
  for (const e of Array.from(root.querySelectorAll('p, span, div, small')) as any[]) {
    if (!shown(e) || e.children.length > 0) continue;
    const t = norm(e.textContent);
    if (t && t.length <= 120 && ERROR_TEXT.test(t)) pushError(t);
  }
  const heading = (Array.from(root.querySelectorAll('h1, h2, h3, [role="heading"]')) as any[])
    .filter(shown)
    .map((h) => norm(h.textContent))
    .filter(Boolean)
    .join(' / ');
  const pb = root.querySelector('[role="progressbar"], progress');
  const progress = pb ? norm(pb.getAttribute('aria-valuenow') ?? pb.getAttribute('value') ?? pb.textContent) : '';
  return { fields: out, heading, progress, errors };
}

// ── ids ─────────────────────────────────────────────────────────────────────

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
const hash6 = (s: string): string => createHash('sha1').update(s.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 6);

export interface Identified extends Scanned {
  id: string;
}

/** Stable ids: `s<step>:<slug>-<hash of the label>`; file inputs are `resume` / `cover_letter` / `resume_<n>`. */
export function identify(step: number, fields: Scanned[], used: Set<string>): Identified[] {
  const out: Identified[] = [];
  let files = 0;
  for (const f of fields) {
    let id: string;
    if (f.type === 'file') {
      const cover = /cover/i.test(f.label);
      id = cover ? 'cover_letter' : files === 0 ? 'resume' : `resume_${files + 1}`;
      if (!cover) files++;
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

export function toFormField(f: Identified): FormField {
  return { id: f.id, label: f.label, description: null, type: f.type, required: f.type === 'file' ? true : f.required, options: f.options, group: null };
}

// ── page helpers ────────────────────────────────────────────────────────────

const STAMP = (i: number): string => `[${STAMP_ATTR}="${i}"]`;
const loc = (scope: Scope, f: Scanned, k = 0): Locator => scope.locator(STAMP(f.idx[k]!));
const norml = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

async function scan(scope: Scope, spec: BoardApplySpec): Promise<ScanResult> {
  return (await scope.evaluate(scanFn as never, { rootSel: spec.rootSel, containerSel: spec.containerSel, errorSel: spec.errorSel, stamp: STAMP_ATTR })) as ScanResult;
}

const rootOf = (scope: Scope, spec: BoardApplySpec): Locator => scope.locator(spec.rootSel).first();

function buttons(scope: Scope, spec: BoardApplySpec, name: RegExp): Locator {
  return rootOf(scope, spec).getByRole('button', { name });
}

async function visibleCount(l: Locator): Promise<number> {
  const n = await l.count();
  let v = 0;
  for (let i = 0; i < n; i++) if (await l.nth(i).isVisible().catch(() => false)) v++;
  return v;
}

/** Throws BoardChallengeError (and pauses the platform) when the current page is a login wall / checkpoint / CAPTCHA. */
export async function checkChallenge(page: Page, budget: BoardBudget, status: number | null = null): Promise<void> {
  const html = await page.content().catch(() => '');
  const c = detectChallenge({ url: page.url(), status, html });
  if (c) {
    await budget.noteChallenge(c);
    throw new BoardChallengeError(c);
  }
}

function sigOf(step: ScanResult, ids: string[]): string {
  return `${step.heading}|${step.progress}|${ids.join(',')}`;
}

/** Click Next/Continue/Review and wait for the step to change. Returns true if the wizard advanced. */
async function advance(page: Page, scope: Scope, spec: BoardApplySpec, budget: BoardBudget, before: string): Promise<{ advanced: boolean; errors: string[] }> {
  const btn = buttons(scope, spec, spec.advanceName);
  const n = await btn.count();
  let target: Locator | null = null;
  for (let i = 0; i < n; i++) {
    const b = btn.nth(i);
    if ((await b.isVisible().catch(() => false)) && (await b.isEnabled().catch(() => false))) {
      target = b;
      break;
    }
  }
  if (!target) return { advanced: false, errors: ['no Next/Continue/Review button'] };
  await budget.load({});
  await target.click({ timeout: 8000 });
  const start = Date.now();
  let errors: string[] = [];
  while (Date.now() - start < 8000) {
    await page.waitForTimeout(250).catch(() => undefined);
    await checkChallenge(page, budget);
    try {
      const s = await scan(scope, spec);
      const ids = s.fields.map((f) => f.label);
      if (sigOf(s, ids) !== before) return { advanced: true, errors: [] };
      errors = s.errors;
      if (errors.length > 0 && Date.now() - start > 900) return { advanced: false, errors };
    } catch {
      // navigation in flight (Indeed steps are page loads): poll again
    }
  }
  return { advanced: false, errors };
}

async function atReview(scope: Scope, spec: BoardApplySpec): Promise<boolean> {
  return (await visibleCount(buttons(scope, spec, spec.submitName))) > 0;
}

/**
 * The wizard's controls may render a moment after the modal/container becomes visible (LinkedIn's single-page
 * "Submit application" form does). Wait for a navigation OR submit button (or at least a form control) before the
 * first scan, so a form that is already on its final page is not mistaken for "no Next button".
 */
async function waitForWizard(page: Page, scope: Scope, spec: BoardApplySpec): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if ((await atReview(scope, spec)) || (await visibleCount(buttons(scope, spec, spec.advanceName))) > 0) return;
    await page.waitForTimeout(200).catch(() => undefined);
  }
}

/** Put neutral placeholder answers into empty required controls so the wizard lets inspect see the next step. Never persisted: the wizard is discarded. */
async function probe(scope: Scope, fields: Scanned[]): Promise<void> {
  for (const f of fields) {
    if (!f.required || f.current !== null || f.type === 'file') continue;
    try {
      if (f.type === 'select') {
        if (f.options[0]) await selectByLabel(loc(scope, f), f.options[0].label);
      } else if (f.type === 'radio') {
        await loc(scope, f, 0).check({ force: true, timeout: 3000 });
      } else if (f.type === 'checkbox') {
        await loc(scope, f).setChecked(true, { force: true, timeout: 3000 });
      } else if (f.type === 'multiselect') {
        await loc(scope, f, 0).setChecked(true, { force: true, timeout: 3000 });
      } else {
        // "How many years ..." questions are plain text inputs on LinkedIn but only accept a number; a neutral
        // "N/A" leaves the step blocked on "Invalid input". The probe is never persisted (the wizard is discarded).
        const numeric = f.type === 'number' || /\b(how many|years?|months?|number of|count|salary|amount|percentage|percent|rate)\b/i.test(f.label);
        const v = numeric ? '1' : f.type === 'email' ? 'probe@example.com' : f.type === 'tel' ? '5555550100' : f.type === 'url' ? 'https://example.com' : f.type === 'date' ? '2020-01-01' : 'N/A';
        await loc(scope, f).fill(v, { timeout: 3000 });
      }
    } catch {
      /* best effort */
    }
  }
}

async function selectByLabel(select: Locator, label: string): Promise<void> {
  const idx = await select.evaluate((n, wanted) => {
    const opts: any[] = Array.from((n as any).options);
    return opts.findIndex((o) => String(o.textContent).replace(/\s+/g, ' ').trim().toLowerCase() === String(wanted).replace(/\s+/g, ' ').trim().toLowerCase());
  }, label);
  if (idx < 0) throw new Error(`no option "${label}"`);
  await select.selectOption({ index: idx }, { timeout: 5000 });
}

// ── fill one field ──────────────────────────────────────────────────────────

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

async function readBack(scope: Scope, spec: BoardApplySpec, f: Identified): Promise<string | null> {
  const fresh = (await scan(scope, spec)).fields;
  // The stamps were re-assigned by the scan; find the same field again by label + type.
  const again = fresh.find((x) => x.type === f.type && norml(x.label) === norml(f.label));
  if (!again) return null;
  if (f.type === 'checkbox') return again.current === 'true' ? 'true' : 'false';
  return again.current;
}

/** A shown filename may be decorated ("PDF<name>.pdf11/13/2026", "<name>.pdf (selected)"): match on the basename. */
function sameFileLabel(shown: string | null | undefined, path: string): boolean {
  const s = norml(shown);
  if (!s) return false;
  const b = norml(basename(path));
  if (s === b || s.includes(b)) return true;
  const stem = b.replace(/\.(pdf|docx?|rtf|txt)$/i, '');
  return stem.length >= 10 && s.includes(stem);
}

/**
 * Upload a resume through a board's "Upload resume" button. LinkedIn's resume picker has no input[type=file] until
 * that button is pressed, and the chooser is the only way in; other forms expose a (hidden) file input.
 */
async function uploadViaButton(page: Page, scope: Scope, spec: BoardApplySpec, path: string): Promise<void> {
  const root = rootOf(scope, spec);
  const btn = root.getByRole('button', { name: /upload (a )?(resume|cv)|choose (a )?file/i }).first();
  if (!(await btn.isVisible().catch(() => false))) throw new Error('no "Upload resume" button');
  const chooser = page.waitForEvent('filechooser', { timeout: 10_000 }).catch(() => null);
  await btn.click({ timeout: 8000 });
  const picked = await chooser;
  if (picked) await picked.setFiles(path);
  else {
    const input = root.locator('input[type="file"]').first();
    if ((await input.count()) === 0) throw new Error('"Upload resume" did not open a file chooser');
    await input.setInputFiles(path, { timeout: 15_000 });
  }
  await page.waitForTimeout(1200);
}

async function fillOne(page: Page, scope: Scope, spec: BoardApplySpec, f: Identified, value: string, files: { resumePath: string; coverLetterPath?: string }): Promise<FieldFillResult> {
  const fail = (e: unknown): FieldFillResult => ({ fieldId: f.id, filled: false, readBack: null, error: (e instanceof Error ? e.message : String(e)).split('\n')[0]! });
  try {
    if (f.type === 'file') {
      const path = f.id.startsWith('cover') ? files.coverLetterPath ?? value : files.resumePath || value;
      // A resume picker (no file input): select the tailored file when it is already among the stored resumes,
      // otherwise upload it through the board's own button and then select it. Never answer it as a question.
      if (f.options.length > 0) {
        const offered = f.options.findIndex((o) => sameFileLabel(o.label, path));
        if (offered >= 0) {
          await loc(scope, f, offered).check({ force: true, timeout: 5000 });
        } else {
          await uploadViaButton(page, scope, spec, path);
          const fresh = (await scan(scope, spec)).fields.find((x) => x.type === 'file' && norml(x.label) === norml(f.label));
          const i = fresh ? fresh.options.findIndex((o) => sameFileLabel(o.label, path)) : -1;
          if (fresh && i >= 0) await loc(scope, fresh, i).check({ force: true, timeout: 5000 });
        }
      } else {
        await loc(scope, f).setInputFiles(path, { timeout: 15000 });
      }
      await page.waitForTimeout(800);
      let shown = await readBack(scope, spec, f);
      if (shown === null) {
        const text = await rootOf(scope, spec).innerText({ timeout: 4000 }).catch(() => '');
        if (text.includes(basename(path))) shown = basename(path);
      }
      const ok = shown !== null && sameFileLabel(shown, path);
      return { fieldId: f.id, filled: ok, readBack: shown, error: ok ? null : shown === null ? 'file not attached after upload' : `file shows "${shown}", expected ${basename(path)}` };
    }
    if (f.type === 'select') {
      await selectByLabel(loc(scope, f), value);
    } else if (f.type === 'radio') {
      const i = f.options.findIndex((o) => norml(o.label) === norml(value));
      if (i < 0) throw new Error(`no radio option "${value}"`);
      await loc(scope, f, i).check({ force: true, timeout: 5000 });
    } else if (f.type === 'multiselect') {
      const wanted = new Set(parseMulti(value).map(norml));
      for (const w of wanted) if (!f.options.some((o) => norml(o.label) === w)) throw new Error(`no checkbox option "${w}"`);
      for (let i = 0; i < f.options.length; i++) await loc(scope, f, i).setChecked(wanted.has(norml(f.options[i]!.label)), { force: true, timeout: 5000 });
    } else if (f.type === 'checkbox') {
      await loc(scope, f).setChecked(/^(true|yes|checked|1)$/i.test(value.trim()), { force: true, timeout: 5000 });
    } else {
      const el = loc(scope, f);
      await el.fill(f.type === 'textarea' ? stripControl(value, true) : stripControl(value), { timeout: 8000 });
      if (f.combobox) await settleCombobox(page, scope, el, value);
    }
    const rb = await readBack(scope, spec, f);
    return { fieldId: f.id, filled: true, readBack: f.type === 'multiselect' && rb !== null && norml(rb) === parseMulti(value).map(norml).join(' | ') ? value : rb, error: null };
  } catch (e) {
    return fail(e);
  }
}

/** Typeahead (e.g. city): choose only a suggestion that matches; otherwise the typed text stays. */
async function settleCombobox(page: Page, scope: Scope, el: Locator, wanted: string): Promise<void> {
  const options = scope.locator('[role="listbox"] [role="option"]');
  const shown = await options.first().waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false);
  if (!shown) return;
  const texts = (await options.allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
  const i = matchLocationOption(texts, wanted);
  if (i >= 0) await options.nth(i).click();
  else await el.press('Escape').catch(() => undefined);
  await page.waitForTimeout(150);
}

// ── adapter factory ─────────────────────────────────────────────────────────

export interface WalkState {
  /** Controls found on some step that the approved package does not account for. */
  unexpected: string[];
}
const walkStates = new WeakMap<object, WalkState>();

const isNoise = (spec: BoardApplySpec, f: Scanned): boolean => spec.noiseLabel.test(f.label);

async function uncheckNoise(scope: Scope, spec: BoardApplySpec, fields: Scanned[]): Promise<void> {
  for (const f of fields) {
    if (f.type === 'checkbox' && isNoise(spec, f) && f.current === 'true') await loc(scope, f).setChecked(false, { force: true, timeout: 3000 }).catch(() => undefined);
  }
}

function applyHostOk(spec: BoardApplySpec, url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return rt.allowFile;
    return u.protocol === 'https:' && spec.hosts.includes(u.host);
  } catch {
    return false;
  }
}

/** Walk the wizard without submitting; returns every step's fields. Always discards the wizard afterwards. */
async function inspectWalk(page: Page, scope: Scope, spec: BoardApplySpec, budget: BoardBudget): Promise<Identified[]> {
  const all: Identified[] = [];
  const used = new Set<string>();
  for (let step = 1; step <= MAX_STEPS; step++) {
    await checkChallenge(page, budget);
    const s = await scan(scope, spec);
    // Collect this step's fields BEFORE deciding it is the review page: a single-page form (LinkedIn's
    // "Contact info + Resume + Submit") is its own final step, and its answers must still be inspected/filled.
    const ids = identify(step, s.fields.filter((f) => !isNoise(spec, f)), used);
    all.push(...ids);
    if (await atReview(scope, spec)) return all;
    const before = sigOf(s, s.fields.map((f) => f.label));
    await budget.pause();
    let r = await advance(page, scope, spec, budget, before);
    if (!r.advanced) {
      // Required answers block "Next": type neutral placeholders (never persisted, the wizard is discarded) and try once more.
      await probe(scope, s.fields);
      await budget.pause();
      r = await advance(page, scope, spec, budget, before);
    }
    if (!r.advanced) throw new BoardWizardError(`step ${step} did not advance: ${r.errors.join('; ') || 'no change after Next'}`);
  }
  throw new BoardWizardError(`more than ${MAX_STEPS} steps: giving up`);
}

export function createBoardAdapter(spec: BoardApplySpec): AtsAdapter {
  const kind = spec.kind;
  const blockOf = (e: unknown): { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } => {
    if (e instanceof BoardChallengeError) return { kind: e.challenge.kind === 'login_required' ? 'auth' : 'captcha', detail: e.challenge.detail };
    if (e instanceof BoardBudgetError) return { kind: 'captcha', detail: e.message };
    return { kind: 'unsupported', detail: (e instanceof Error ? e.message : String(e)).split('\n')[0]! };
  };

  return {
    ats: kind,

    matches(url: string): boolean {
      return spec.matches(url);
    },

    async extractForm(job): Promise<FormSchema> {
      const applyUrl = job.applicationUrl ?? job.url;
      if (!applyHostOk(spec, applyUrl)) throw new Error(`${kind} apply URL is not on ${spec.hosts.join('/')}: ${applyUrl}`);
      const budget = new BoardBudget(kind, job.sourceConfig, 'defer');
      const paused = await budget.pausedUntil();
      if (paused) throw new BoardBudgetError(`${kind} is paused until ${paused.toISOString()} (a challenge was seen)`, Math.max(60_000, paused.getTime() - rt.now().getTime()));
      const fields = await withBoardPage(kind, async (page) => {
        const scope = await spec.open(page, applyUrl, budget);
        try {
          await waitForWizard(page, scope, spec);
          return await inspectWalk(page, scope, spec, budget);
        } finally {
          // Never after a challenge: the page is left as is. Discard so no draft remains.
          if (!(await budget.pausedUntil())) await spec.discard(page, scope).catch(() => undefined);
        }
      });
      return { ats: kind, jobUrl: job.url, applyUrl, source: 'browser', fetchedAt: new Date().toISOString(), fields: fields.map(toFormField) };
    },

    async fill(pageArg, schema, values, files) {
      const page = pageArg as Page;
      const results: FieldFillResult[] = [];
      fillContexts.delete(page);
      walkStates.delete(page);
      const budget = new BoardBudget(kind, {}, 'count');
      const byValue = new Map<string, ResolvedField>(values.map((v) => [v.fieldId, v]));
      const packageIds = new Set<string>();
      for (const v of values) if (v.value !== null && !v.needsHuman) packageIds.add(v.fieldId);
      const state: WalkState = { unexpected: [] };
      const done = new Set<string>();
      const finish = (blocked: { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } | null) => {
        for (const f of schema.fields) if (!done.has(f.id)) results.push({ fieldId: f.id, filled: false, readBack: null, error: blocked ? 'step not reached' : null });
        results.sort((a, b) => schema.fields.findIndex((f) => f.id === a.fieldId) - schema.fields.findIndex((f) => f.id === b.fieldId));
        return { results, blocked };
      };
      try {
        const paused = await budget.pausedUntil();
        if (paused) return finish({ kind: 'captcha', detail: `${kind} is paused until ${paused.toISOString()} (a challenge was seen)` });
        const scope = await spec.open(page, schema.applyUrl, budget);
        await waitForWizard(page, scope, spec);
        const used = new Set<string>();
        let reached = false;
        for (let step = 1; step <= MAX_STEPS; step++) {
          await checkChallenge(page, budget);
          const s = await scan(scope, spec);
          await uncheckNoise(scope, spec, s.fields);
          const ids = identify(step, s.fields.filter((f) => !isNoise(spec, f)), used);
          for (const f of ids) {
            const rv = byValue.get(f.id);
            const known = schema.fields.some((x) => x.id === f.id);
            if (!known) {
              if (f.current !== null) state.unexpected.push(f.id);
              continue;
            }
            done.add(f.id);
            if (!rv || rv.value === null || rv.needsHuman) {
              // No approved value: empty text controls are cleared; anything else pre-filled by the site cannot be un-answered.
              if (f.current !== null) {
                if (['text', 'textarea', 'number', 'email', 'tel', 'url', 'date'].includes(f.type)) await loc(scope, f).fill('', { timeout: 5000 }).catch(() => undefined);
                else if (f.type !== 'file') state.unexpected.push(f.id);
              }
              results.push({ fieldId: f.id, filled: false, readBack: null, error: null });
              continue;
            }
            results.push(await fillOne(page, scope, spec, f, rv.value, files));
          }
          // A single-page form is its own final step: fill it first, then stop. On a multi-step wizard this is the
          // read-only Review page, whose fields (if any) were already reconciled above.
          if (await atReview(scope, spec)) {
            reached = true;
            break;
          }
          const before = sigOf(s, s.fields.map((f) => f.label));
          await budget.pause();
          const r = await advance(page, scope, spec, budget, before);
          if (!r.advanced) {
            // The site rejected one of the values we just filled: retryable, never "apply yourself".
            if (r.errors.length > 0) throw new BoardValidationError(`step ${step} rejected the filled answers: ${r.errors.join('; ')}`);
            return finish({ kind: 'unsupported', detail: `step ${step} did not advance: no change after Next` });
          }
        }
        if (!reached) return finish({ kind: 'unsupported', detail: 'review step not reached' });
        walkStates.set(page, state);
        const block = finish(null);
        if (!hostAllowed(page.url(), schema.applyUrl, spec.hosts)) return { results: block.results, blocked: { kind: 'unsupported', detail: `unexpected page host: ${page.url()}` } };
        const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
        fillContexts.set(page, {
          applyUrl: schema.applyUrl,
          hosts: spec.hosts,
          resolveForm: (p) => resolveReview(p, spec, scopeOfPage(p, spec)),
          settledKey: pathKey(page.url()),
          anchorId: anchor?.fieldId ?? results[0]?.fieldId ?? 'resume',
          packageIds,
        });
        return block;
      } catch (e) {
        // A validation error on our own answer must reach the runner: it retries once, then FAILED with this reason.
        if (e instanceof BoardValidationError) throw e;
        if (e instanceof BoardChallengeError || e instanceof BoardBudgetError || e instanceof BoardWizardError) return finish(blockOf(e));
        throw e;
      }
    },

    /** Re-verifies host/path, the Review step, exactly one Submit button, no unaccounted field, and the daily in-platform cap; throws SubmitGuardError BEFORE clicking. */
    async submit(pageArg: unknown): Promise<void> {
      const page = pageArg as Page;
      const button = await verifyReview(page);
      const budget = new BoardBudget(kind, {}, 'count');
      // Anything that goes wrong before the click is a clean pre-click abort (SubmitGuardError), never an unconfirmed submit.
      try {
        const { used, cap } = await budget.applyUsage();
        if (cap > 0 && used >= cap) throw new SubmitGuardError(`daily in-platform apply cap reached for ${kind} (${used}/${cap}); approval stays valid, retry tomorrow`);
        await budget.load({});
      } catch (e) {
        if (e instanceof SubmitGuardError) throw e;
        throw new SubmitGuardError(`${kind} budget check failed: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
      }
      await button.click({ timeout: 10000 });
      await budget.recordApply();
    },

    async detectOutcome(pageArg: unknown): Promise<Evidence | null> {
      const page = pageArg as Page;
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      if (!applyHostOk(spec, page.url())) return null;
      const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
      const m = body.match(spec.successText);
      if (!m) return null;
      // A success message while the Submit button is still showing is not a confirmation.
      const scope = scopeOfPage(page, spec);
      if (await atReview(scope, spec).catch(() => false)) return null;
      const ref = body.match(/(?:reference|confirmation|application)\s*(?:id|number|#)[^\n:#]*[:#]\s*([A-Za-z0-9-]{4,})/i);
      return { confirmationText: m[0].trim(), referenceNumber: ref ? ref[1]! : null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
    },
  };

  function scopeOfPage(page: Page, s: BoardApplySpec): Scope {
    // Indeed Apply may live in an iframe; everything else is the page itself.
    const frame = page.frames().find((f) => f !== page.mainFrame() && /smartapply\.indeed\.com/.test(f.url()));
    return s.kind === 'indeed' && frame ? frame : page;
  }

  async function resolveReview(page: Page, s: BoardApplySpec, scope: Scope): Promise<{ form: Locator; button: Locator }> {
    const root = rootOf(scope, s);
    if ((await root.count()) === 0) throw new SubmitGuardError('application wizard is not open');
    const submit = buttons(scope, s, s.submitName);
    const n = await visibleCount(submit);
    if (n !== 1) throw new SubmitGuardError(`expected exactly one Submit application button in the wizard, found ${n}`);
    if ((await visibleCount(buttons(scope, s, s.advanceName))) > 0) throw new SubmitGuardError('the wizard is not on its final Review step (a Next/Continue button is still showing)');
    const st = walkStates.get(page);
    if (st && st.unexpected.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${st.unexpected.slice(0, 8).join(', ')}`);
    let button: Locator | null = null;
    for (let i = 0; i < (await submit.count()); i++) if (await submit.nth(i).isVisible().catch(() => false)) button = submit.nth(i);
    if (!button) throw new SubmitGuardError('Submit button is not visible');
    return { form: root, button };
  }

  async function verifyReview(page: Page): Promise<Locator> {
    const ctx = fillContexts.get(page);
    if (!ctx) throw new SubmitGuardError('page was not filled by this adapter');
    const url = page.url();
    if (!hostAllowed(url, ctx.applyUrl, ctx.hosts)) throw new SubmitGuardError(`unexpected page host: ${(() => { try { return new URL(url).host; } catch { return url; } })()}`);
    if (pathKey(url) !== ctx.settledKey) throw new SubmitGuardError('page navigated between fill and click');
    const { form, button } = await ctx.resolveForm(page, ctx.anchorId);
    const extra = await unexpectedPrefilled(form, [...ctx.packageIds]).then((x) => x.filter((id) => !spec.noiseLabel.test(id)));
    // Review summaries are read-only text; any live, non-empty control on the Review step is something we did not approve.
    if (extra.length > 0) throw new SubmitGuardError(`unexpected pre-filled field(s) not in the approved package: ${extra.slice(0, 8).join(', ')}`);
    const chal = detectChallenge({ url, status: null, html: await page.content().catch(() => '') });
    if (chal) throw new SubmitGuardError(`challenge on the page: ${chal.detail}`);
    return button;
  }
}
