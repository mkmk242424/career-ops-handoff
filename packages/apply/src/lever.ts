import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectAts } from '@career-ops/core';
import { detectBlock, fillContexts, hostAllowed, matchLocationOption, normText, pathKey, stripControl, SubmitGuardError, unexpectedPrefilled, verifySubmittable } from './greenhouse.ts';

// Lever application adapter. The apply page (https://jobs.lever.co/<slug>/<id>/apply) is a plain
// server-rendered HTML form, so extractForm GETs it and parses the markup (no browser, no JS);
// a headless-browser fallback exists for the rare page that does not serve the form in the HTML.
// Field ids are the inputs' `name` attributes (name, email, phone, org, urls[LinkedIn],
// cards[<uuid>][field0], surveysResponses[...], consent[...]). fill() NEVER touches the submit button.

export const LEVER_APPLY_HOSTS: readonly string[] = ['jobs.lever.co', 'jobs.eu.lever.co'];

// ── tiny HTML tokenizer (no parser dependency in the repo) ──────────────────

type Tok = { k: 'open'; name: string; attrs: Record<string, string> } | { k: 'close'; name: string } | { k: 'text'; text: string };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '\u2019', lsquo: '\u2018', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const TAG_RE = /<!--[\s\S]*?-->|<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)|</g;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

export function tokenize(html: string): Tok[] {
  const out: Tok[] = [];
  for (const m of html.matchAll(TAG_RE)) {
    if (m[5] !== undefined) {
      out.push({ k: 'text', text: decodeEntities(m[5]) });
    } else if (m[3] !== undefined) {
      const name = m[3].toLowerCase();
      if (m[2] === '/') {
        out.push({ k: 'close', name });
      } else {
        const attrs: Record<string, string> = {};
        for (const a of (m[4] ?? '').matchAll(ATTR_RE)) attrs[a[1]!.toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
        out.push({ k: 'open', name, attrs });
      }
    }
  }
  return out;
}

const clean = (s: string): string => s.replace(/[\u2731*]/g, ' ').replace(/\s+/g, ' ').trim();
const hasClass = (attrs: Record<string, string>, c: string): boolean => (attrs.class ?? '').split(/\s+/).includes(c);

interface Ctl {
  tag: 'input' | 'select' | 'textarea';
  type: string;
  name: string;
  value: string;
  required: boolean;
  optionLabel: string | null;
  options: Array<{ label: string; value: string }>;
}
interface Block {
  label: string;
  description: string | null;
  required: boolean;
  controls: Ctl[];
}

/** Parse the Lever apply page markup into a FormSchema. Pure. Exported for tests. */
export function parseLeverForm(html: string, jobUrl: string, applyUrl: string, fetchedAt = new Date().toISOString(), source: FormSchema['source'] = 'html'): FormSchema {
  const toks = tokenize(html);
  const start = toks.findIndex((t) => t.k === 'open' && t.name === 'form' && t.attrs.id === 'application-form');
  if (start < 0) throw new Error('Lever application form (#application-form) not found in the page');
  const blocks: Block[] = [];
  let cur: Block | null = null;
  let liDepth = 0;
  let labelDepth = 0; // inside .application-label
  let labelDivs = 0;
  let labelBuf = '';
  let descDepth = false;
  let descBuf = '';
  let altDepth = false; // inside .application-answer-alternative
  let altBuf = '';
  let altCtl: Ctl | null = null;
  let htmlLabel: { buf: string; ctls: Ctl[] } | null = null;
  let curSelect: Ctl | null = null;
  let curOption: { value: string; buf: string } | null = null;
  let formDepth = 0;

  const finishBlock = (): void => {
    if (cur) blocks.push(cur);
    cur = null;
  };

  for (let i = start; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.k === 'open' && t.name === 'form') formDepth++;
    if (t.k === 'close' && t.name === 'form') {
      formDepth--;
      if (formDepth === 0) break;
    }
    if (t.k === 'open') {
      if (t.name === 'li' && hasClass(t.attrs, 'application-question') && !cur) {
        cur = { label: '', description: null, required: false, controls: [] };
        liDepth = 1;
        continue;
      }
      if (t.name === 'li' && cur) liDepth++;
      if (!cur) continue;
      if (t.name === 'div' && hasClass(t.attrs, 'application-label') && labelDepth === 0) {
        labelDepth = 1;
        labelDivs = 1;
        labelBuf = '';
        continue;
      }
      if (labelDepth > 0) {
        if (t.name === 'div') labelDivs++;
        if (t.name === 'span' && hasClass(t.attrs, 'required')) cur.required = true;
        continue;
      }
      if (t.name === 'p' && hasClass(t.attrs, 'description')) {
        descDepth = true;
        descBuf = '';
        continue;
      }
      if (t.name === 'label') htmlLabel = { buf: '', ctls: [] };
      if (t.name === 'span' && hasClass(t.attrs, 'application-answer-alternative')) {
        altDepth = true;
        altBuf = '';
      }
      if (t.name === 'input') {
        const type = (t.attrs.type ?? 'text').toLowerCase();
        const name = t.attrs.name ?? '';
        if (!name || ['submit', 'button', 'image', 'reset'].includes(type)) continue;
        const ctl: Ctl = { tag: 'input', type, name, value: t.attrs.value ?? '', required: 'required' in t.attrs, optionLabel: null, options: [] };
        cur.controls.push(ctl);
        if (type === 'radio' || type === 'checkbox') {
          altCtl = ctl;
          htmlLabel?.ctls.push(ctl);
        }
        continue;
      }
      if (t.name === 'textarea') {
        const name = t.attrs.name ?? '';
        if (name) cur.controls.push({ tag: 'textarea', type: 'textarea', name, value: '', required: 'required' in t.attrs, optionLabel: null, options: [] });
        continue;
      }
      if (t.name === 'select') {
        const name = t.attrs.name ?? '';
        if (name) {
          curSelect = { tag: 'select', type: 'select', name, value: '', required: 'required' in t.attrs, optionLabel: null, options: [] };
          cur.controls.push(curSelect);
        }
        continue;
      }
      if (t.name === 'option' && curSelect) curOption = { value: t.attrs.value ?? '', buf: '' };
    } else if (t.k === 'text') {
      if (!cur) continue;
      if (labelDepth > 0) labelBuf += t.text;
      if (descDepth) descBuf += t.text;
      if (altDepth) altBuf += t.text;
      if (htmlLabel) htmlLabel.buf += t.text;
      if (curOption) curOption.buf += t.text;
    } else if (t.k === 'close') {
      if (!cur) continue;
      if (t.name === 'div' && labelDepth > 0) {
        labelDivs--;
        if (labelDivs === 0) {
          labelDepth = 0;
          const l = clean(labelBuf);
          if (l && !cur.label) cur.label = l;
        }
        continue;
      }
      if (t.name === 'p' && descDepth) {
        descDepth = false;
        const d = clean(descBuf);
        if (d) cur.description = d;
      } else if (t.name === 'span' && altDepth) {
        altDepth = false;
        if (altCtl) altCtl.optionLabel = clean(altBuf) || null;
      } else if (t.name === 'label' && htmlLabel) {
        const buf = clean(htmlLabel.buf);
        for (const c of htmlLabel.ctls) if (!c.optionLabel) c.optionLabel = buf || null;
        htmlLabel = null;
      } else if (t.name === 'option' && curOption && curSelect) {
        if (curOption.value !== '') curSelect.options.push({ label: clean(curOption.buf), value: curOption.value });
        curOption = null;
      } else if (t.name === 'select') {
        curSelect = null;
      } else if (t.name === 'li') {
        liDepth--;
        if (liDepth === 0) {
          altCtl = null;
          finishBlock();
        }
      }
    }
  }
  finishBlock();

  const fields: FormField[] = [];
  const seen = new Set<string>();
  for (const b of blocks) {
    const byName = new Map<string, Ctl[]>();
    for (const c of b.controls) {
      if (c.type === 'hidden') continue;
      byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
    }
    for (const [name, ctls] of byName) {
      if (seen.has(name)) continue;
      const boxes = ctls.filter((c) => c.type === 'checkbox');
      const radios = ctls.filter((c) => c.type === 'radio');
      const first = ctls[0]!;
      const required = b.required || ctls.some((c) => c.required);
      let type: FormField['type'];
      let options: FormField['options'] = [];
      let label = b.label;
      if (first.type === 'file') type = 'file';
      else if (first.tag === 'select') {
        type = 'select';
        options = first.options;
      } else if (radios.length > 0) {
        type = 'radio';
        options = radios.map((c) => ({ label: c.optionLabel ?? c.value, value: c.value }));
      } else if (boxes.length > 1) {
        type = 'multiselect'; // the free-text "custom" sibling sharing the name is dropped: only listed options are fillable
        options = boxes.map((c) => ({ label: c.optionLabel ?? c.value, value: c.value }));
      } else if (boxes.length === 1) {
        type = 'checkbox';
        if (!label) label = boxes[0]!.optionLabel ?? name;
        else if (boxes[0]!.optionLabel && !b.label.includes(boxes[0]!.optionLabel)) label = `${label}: ${boxes[0]!.optionLabel}`;
      } else if (first.tag === 'textarea') type = 'textarea';
      else if (first.type === 'email') type = 'email';
      else if (first.type === 'tel') type = 'tel';
      else if (first.type === 'url') type = 'url';
      else if (first.type === 'number') type = 'number';
      else type = 'text';
      if (!label) label = name;
      seen.add(name);
      fields.push({ id: name, label, description: b.description, type, required, options, group: null });
    }
  }
  return { ats: 'lever', jobUrl, applyUrl, source, fetchedAt, fields };
}

// ── refs ────────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** slug + posting id + hosting region from a Lever URL, the source config and the stored job id. */
export function parseLeverRef(url: string, cfg: Record<string, unknown>, sourceJobId: string): { slug: string; id: string; host: string } {
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  const onLever = u !== null && (LEVER_APPLY_HOSTS.includes(u.host) || u.host === 'api.lever.co' || u.host === 'api.eu.lever.co');
  const segs = (u?.pathname ?? '').split('/').filter(Boolean);
  let slug: string | undefined;
  let id: string | undefined;
  if (onLever && u) {
    if (u.host.startsWith('api.')) {
      const i = segs.indexOf('postings');
      slug = segs[i + 1];
      id = segs[i + 2];
    } else {
      slug = segs[0];
      id = segs[1];
    }
  }
  if (!slug && typeof cfg.slug === 'string') slug = cfg.slug;
  if (!id || !UUID.test(id)) id = UUID.test(sourceJobId) ? sourceJobId : (u?.searchParams.get('lever-origin') ? undefined : id);
  const eu = (u?.host ?? '').includes('.eu.') || cfg.region === 'eu';
  if (!slug || !id || !UUID.test(id)) throw new Error(`cannot derive Lever slug/posting id from ${url}`);
  return { slug, id, host: eu ? 'jobs.eu.lever.co' : 'jobs.lever.co' };
}

export function leverApplyUrl(ref: { slug: string; id: string; host: string }): string {
  return `https://${ref.host}/${encodeURIComponent(ref.slug)}/${ref.id}/apply`;
}

// ── DOM helpers ─────────────────────────────────────────────────────────────

const FORM = 'form#application-form';
const byName = (page: Page, name: string): Locator => page.locator(`${FORM} [name="${name.replace(/(["\\])/g, '\\$1')}"]`);

const SUBMIT = '[data-qa="btn-submit"]';

/** The Lever form containing the anchor field and its ONE visible submit button (#btn-submit). The hidden captcha relay button is not counted. */
async function leverForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  const form = page.locator(FORM).filter({ has: page.locator(`[name="${anchorId.replace(/(["\\])/g, '\\$1')}"]`) });
  const forms = await form.count();
  if (forms !== 1) throw new SubmitGuardError(`expected exactly one application form containing [name="${anchorId}"], found ${forms}`);
  const primary = form.locator(SUBMIT);
  const n = await primary.count();
  if (n === 1) {
    // Anything else that can submit the form (other than the hidden relay Lever uses after hCaptcha) is a second button.
    const others = await form.locator('button[type="submit"]:not(.hidden):not(#hcaptchaSubmitBtn), input[type="submit"]').count();
    if (others > 0) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${1 + others}`);
    return { form, button: primary };
  }
  if (n > 1) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${n}`);
  const generic = form.locator('button[type="submit"]:not(.hidden), input[type="submit"]');
  const g = await generic.count();
  if (g !== 1) throw new SubmitGuardError(`expected exactly one submit button in the application form, found ${g}`);
  return { form, button: generic };
}

async function readField(page: Page, field: FormField): Promise<string | null> {
  const els = byName(page, field.id);
  if (field.type === 'file') return els.first().evaluate((n) => (n as any).files?.[0]?.name ?? null);
  if (field.type === 'checkbox') return (await els.first().isChecked()) ? 'true' : 'false';
  if (field.type === 'radio') {
    const checked = await els.evaluateAll((nodes) => nodes.filter((n: any) => n.checked).map((n: any) => n.value as string));
    return field.options.find((o) => o.value === checked[0])?.label ?? checked[0] ?? null;
  }
  if (field.type === 'multiselect') {
    const checked = await els.evaluateAll((nodes) => nodes.filter((n: any) => n.checked).map((n: any) => n.value as string));
    return checked.join(' | ');
  }
  const el = els.first();
  const tag = await el.evaluate((n) => n.tagName.toLowerCase());
  if (tag === 'select') {
    return el.evaluate((n) => {
      const s = n as any;
      return s.selectedIndex >= 0 ? String(s.options[s.selectedIndex].text ?? '').trim() : null;
    });
  }
  return el.inputValue();
}

function parseMulti(value: string): string[] {
  const v = value.trim();
  if (v.startsWith('[')) {
    try {
      const a = JSON.parse(v) as unknown;
      if (Array.isArray(a)) return a.map(String);
    } catch {
      // fall through: treat as one value
    }
  }
  return [value];
}

/** Lever's location autocomplete: pick only a dropdown entry that matches; otherwise the typed text stays (never a first-hit guess). */
async function settleLocation(page: Page, el: Locator, wanted: string): Promise<void> {
  const results = page.locator(`${FORM} .dropdown-results > *`);
  const shown = await results.first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
  if (!shown) return;
  const texts = (await results.allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
  const idx = matchLocationOption(texts, wanted);
  if (idx >= 0) await results.nth(idx).click();
  else await el.press('Escape').catch(() => undefined);
}

const AUTOFILL_SETTLE = '.resume-upload-success, .resume-upload-failure';

// ── adapter ─────────────────────────────────────────────────────────────────

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export const leverAdapter: AtsAdapter = {
  ats: 'lever',

  matches(url: string): boolean {
    return detectAts(url).kind === 'lever';
  },

  async extractForm(job): Promise<FormSchema> {
    const ref = parseLeverRef(job.applicationUrl ?? job.url, job.sourceConfig, job.sourceJobId);
    const applyUrl = leverApplyUrl(ref);
    const res = await fetch(applyUrl, { headers: { 'user-agent': UA, accept: 'text/html' }, redirect: 'follow' });
    if (res.status === 404) throw new Error(`Lever posting ${ref.slug}/${ref.id} not found (closed?)`);
    if (res.ok) {
      const html = await res.text();
      if (html.includes('id="application-form"')) return parseLeverForm(html, job.url, applyUrl);
    }
    // Fallback: render in a headless browser (e.g. when the plain GET is bot-challenged).
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ userAgent: UA });
      await page.goto(applyUrl, { waitUntil: 'domcontentloaded' });
      await page.locator(FORM).first().waitFor({ state: 'attached', timeout: 15000 });
      return parseLeverForm(await page.content(), job.url, applyUrl, new Date().toISOString(), 'browser');
    } finally {
      await browser.close();
    }
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hostBlock = (): { kind: 'unsupported'; detail: string } | null =>
      hostAllowed(page.url(), schema.applyUrl, LEVER_APPLY_HOSTS) ? null : { kind: 'unsupported', detail: `unexpected page host: ${(() => { try { return new URL(page.url()).host; } catch { return page.url(); } })()}` };
    const badHost0 = hostBlock();
    if (badHost0) return { results, blocked: badHost0 };

    const early = await detectBlock(page);
    if (early) return { results, blocked: early };
    try {
      await page.locator(FORM).first().waitFor({ state: 'attached', timeout: 15000 });
    } catch {
      const late = await detectBlock(page);
      return { results, blocked: late ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    await page.waitForTimeout(300);
    const mid = await detectBlock(page);
    if (mid) return { results, blocked: mid };

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    const packageIds = new Set<string>();
    for (const v of values) if (v.value !== null && !v.needsHuman) packageIds.add(v.fieldId);

    // Order: resume first (Lever parses it and may auto-fill other inputs), wait for that to settle, then wipe
    // any auto-filled text control that is not in the approved package, then fill the package fields.
    const ordered = [...schema.fields].sort((a, b) => Number(b.type === 'file') - Number(a.type === 'file'));
    let uploaded = false;
    for (const field of ordered) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      if (!rv || rv.value === null || rv.needsHuman) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        const els = byName(page, field.id);
        if ((await els.count()) === 0) throw new Error('element not found on page');
        const el = els.first();
        if (field.type === 'file') {
          const path = /cover/i.test(field.id) || /cover[ _-]?letter/i.test(field.label) ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          await el.setInputFiles(path);
          uploaded = true;
          await page.locator(`:is(${AUTOFILL_SETTLE}):visible`).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
          const name = await el.evaluate((n) => (n as any).files?.[0]?.name ?? null).catch(() => null);
          results.push({ fieldId: field.id, filled: name !== null, readBack: name ?? basename(path), error: name === null ? 'file not attached after upload' : null });
          continue;
        }
        if (uploaded) {
          uploaded = false;
          await wipeAutofill(page, packageIds);
        }
        if (field.type === 'select') {
          await el.selectOption({ value: rv.value });
        } else if (field.type === 'radio') {
          const target = page.locator(`${FORM} input[type="radio"][name="${field.id.replace(/(["\\])/g, '\\$1')}"]`);
          const all = await target.evaluateAll((nodes, v) => nodes.findIndex((n: any) => n.value === v), rv.value);
          if (all < 0) throw new Error(`no radio option "${rv.value}"`);
          await target.nth(all).check();
        } else if (field.type === 'checkbox') {
          await el.setChecked(rv.value === 'true');
        } else if (field.type === 'multiselect') {
          const wanted = new Set(parseMulti(rv.value));
          const boxes = page.locator(`${FORM} input[type="checkbox"][name="${field.id.replace(/(["\\])/g, '\\$1')}"]`);
          const vals = await boxes.evaluateAll((nodes) => nodes.map((n: any) => n.value as string));
          for (const w of wanted) if (!vals.includes(w)) throw new Error(`no checkbox option "${w}"`);
          for (let i = 0; i < vals.length; i++) await boxes.nth(i).setChecked(wanted.has(vals[i]!));
        } else {
          await el.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value));
          if (field.id === 'location') await settleLocation(page, el, rv.value);
        }
        let rb = await readField(page, field);
        if (field.type === 'multiselect' && rb !== null && rb === parseMulti(rv.value).join(' | ')) rb = rv.value;
        results.push({ fieldId: field.id, filled: true, readBack: rb, error: null });
      } catch (e) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: (e as Error).message.split('\n')[0]! });
      }
    }
    // Restore schema order for callers that zip results with fields.
    results.sort((a, b) => schema.fields.findIndex((f) => f.id === a.fieldId) - schema.fields.findIndex((f) => f.id === b.fieldId));
    const after = await detectBlock(page);
    const badHost1 = hostBlock();
    if (badHost1) return { results, blocked: badHost1 };
    const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
    if (anchor) {
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts: LEVER_APPLY_HOSTS, resolveForm: leverForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
    }
    return { results, blocked: after };
  },

  /** M5 only. Re-verifies host/path, one form, one submit button, no unaccounted pre-filled control; throws SubmitGuardError BEFORE clicking. */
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
    if (!LEVER_APPLY_HOSTS.includes(u.host) && u.protocol !== 'file:') return null;
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(/(application submitted[^\n]*|thank you for (applying|your application)[^\n]*|your application has been (submitted|received)[^\n]*)/i);
    const thanksUrl = /\/thanks\/?$/i.test(u.pathname) || /lever-thanks/i.test(u.pathname);
    const formStillThere = (await page.locator(FORM).count().catch(() => 0)) > 0;
    // Real confirmation = the /thanks page, or confirmation text with the application form gone.
    if (!thanksUrl && !(m && !formStillThere)) return null;
    const ref = body.match(/(?:reference|confirmation|application id)[^\n:#]*[:#]\s*([A-Za-z0-9-]{4,})/i);
    return { confirmationText: m ? m[0].trim() : null, referenceNumber: ref ? ref[1]! : null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};

/** After Lever's resume parsing, clear text controls it auto-filled that the approved package does not own. */
async function wipeAutofill(page: Page, packageIds: Set<string>): Promise<void> {
  await page.locator(FORM).first().evaluate((root, ids) => {
    const known = new Set<string>(ids);
    for (const el of Array.from((root as any).querySelectorAll('input, textarea')) as any[]) {
      const type = String(el.type ?? '').toLowerCase();
      if (['hidden', 'file', 'submit', 'button', 'checkbox', 'radio', 'image', 'reset'].includes(type)) continue;
      if (known.has(el.name)) continue;
      if (String(el.value ?? '') !== '') {
        el.value = '';
        el.dispatchEvent(new (globalThis as any).Event('input', { bubbles: true }));
        el.dispatchEvent(new (globalThis as any).Event('change', { bubbles: true }));
      }
    }
  }, [...packageIds]);
}

export { normText, unexpectedPrefilled };
