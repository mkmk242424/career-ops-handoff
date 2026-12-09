import { basename } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FieldFillResult, FormField, FormSchema, ResolvedField } from '@career-ops/core';
import { detectBlock, fillContexts, hostAllowed, normText, pathKey, stripControl, SubmitGuardError, verifySubmittable } from './greenhouse.ts';

// Eightfold application adapter (Insight and other Eightfold career sites: <tenant>.eightfold.ai, or a company domain
// serving the same app with ?domain=<company>). The apply page is /careers/apply?domain=<d>&pid=<pid>, one page, no
// account. Its form definition comes from the same JSON endpoint the page calls (POST /api/application/v2/questions)
// with the page's CSRF token, so extractForm needs no browser. Field ids are Eightfold `questionId`s; every control
// is found by its id suffix / aria-labelledby. Questions shown only under a parent answer (parentDependencies) are
// kept only when the parent is the Country question and the parent value is the candidate's country. fill() NEVER
// touches the submit button.

export interface EightfoldRef {
  origin: string;
  domain: string;
  pid: string;
}

/** origin + company domain + position id from an Eightfold job / apply URL. null = not Eightfold. */
export function parseEightfoldUrl(url: string): EightfoldRef | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const segs = u.pathname.split('/').filter(Boolean);
  if (segs[0] !== 'careers') return null;
  const pid = segs[1] === 'job' && segs[2] && /^\d{6,}$/.test(segs[2]) ? segs[2] : u.searchParams.get('pid');
  if (!pid || !/^\d{6,}$/.test(pid)) return null;
  const host = u.hostname.toLowerCase();
  const domain = u.searchParams.get('domain') ?? (host.endsWith('.eightfold.ai') ? '' : null);
  if (domain === null) return null;
  return { origin: u.origin, domain: domain || host.replace(/\.eightfold\.ai$/, '') + '.com', pid };
}

export const eightfoldApplyUrl = (r: EightfoldRef): string => `${r.origin}/careers/apply?domain=${encodeURIComponent(r.domain)}&pid=${r.pid}`;

// ── form definition ─────────────────────────────────────────────────────────

interface EfChoice {
  label: string;
  value: string;
}
export interface EfQuestion {
  questionId: string;
  label: string;
  required?: boolean;
  type: string;
  configType?: string;
  selectOptions?: { choices?: EfChoice[] };
  radioOptions?: { choices?: EfChoice[] };
  parentDependencies?: Array<{ questionId: string; values: string[] }>;
}
export interface EfQuestions {
  fields?: Array<{ title?: string; questions?: EfQuestion[] }>;
}

const stripHtml = (s: string): string =>
  s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/**
 * Pure mapping of the questions payload to a FormSchema. `country` is the candidate's country (profile.yml): the only
 * parent answer known before filling, so Country-dependent questions (State/Province) are kept for it alone; every
 * other dependent question is kept but optional (it is filled only if it shows up on the page).
 */
export function mapEightfoldQuestions(q: EfQuestions, jobUrl: string, applyUrl: string, country: string | null, fetchedAt = new Date().toISOString()): FormSchema {
  const all = (q.fields ?? []).flatMap((s) => s.questions ?? []);
  const byId = new Map(all.map((x) => [x.questionId, x]));
  const fields: FormField[] = [];
  for (const x of all) {
    if (x.type === 'instruction' || !x.questionId) continue;
    let required = x.required === true;
    const deps = x.parentDependencies ?? [];
    if (deps.length > 0) {
      const parent = byId.get(deps[0]!.questionId);
      if (parent && /^country$/i.test(stripHtml(parent.label))) {
        const want = (parent.selectOptions?.choices ?? []).find((c) => country !== null && normText(c.label) === normText(country));
        if (!want || !deps[0]!.values.includes(want.value)) continue;
      } else {
        required = false;
      }
    }
    let type: FormField['type'];
    let options: FormField['options'] = [];
    switch (x.type) {
      case 'resumeUpload':
      case 'file':
        type = 'file';
        break;
      case 'phone':
        type = 'tel';
        break;
      case 'textarea':
        type = 'textarea';
        break;
      case 'select':
        type = 'select';
        options = (x.selectOptions?.choices ?? []).map((c) => ({ label: c.label, value: c.label }));
        break;
      case 'radio':
        type = 'radio';
        options = (x.radioOptions?.choices ?? x.selectOptions?.choices ?? []).map((c) => ({ label: c.label, value: c.label }));
        break;
      case 'multiselect':
      case 'checkbox':
        type = 'multiselect';
        options = (x.selectOptions?.choices ?? []).map((c) => ({ label: c.label, value: c.label }));
        break;
      default:
        type = x.questionId === 'email' ? 'email' : 'text';
    }
    fields.push({ id: x.questionId, label: stripHtml(x.label).replace(/\s*\*\s*$/, ''), description: null, type, required, options, group: null });
  }
  return { ats: 'eightfold', jobUrl, applyUrl, source: 'api', fetchedAt, fields };
}

async function fetchQuestions(ref: EightfoldRef): Promise<EfQuestions> {
  const page = await fetch(eightfoldApplyUrl(ref), { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 career-ops' } });
  if (!page.ok) throw new Error(`Eightfold apply page ${page.status} for ${ref.pid}`);
  const html = await page.text();
  const token = /name="_csrf" content="([^"]+)"|csrf" content="([^"]+)"/.exec(html);
  const csrf = token?.[1] ?? token?.[2];
  if (!csrf) throw new Error('Eightfold apply page has no CSRF token');
  const cookies = (page.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const api = `${ref.origin}/api/application/v2/questions?domain=${encodeURIComponent(ref.domain)}&pids=${ref.pid}&user_mode=logged_out_candidate&skip_prepopulate=true`;
  const res = await fetch(api, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf, cookie: cookies, referer: eightfoldApplyUrl(ref), 'user-agent': 'Mozilla/5.0 career-ops' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`Eightfold questions API ${res.status} for ${ref.pid}`);
  const body = (await res.json()) as { status?: number; data?: EfQuestions; error?: { message?: string } };
  if (!body.data?.fields?.length) throw new Error(`Eightfold position ${ref.pid} has no application form${body.error?.message ? `: ${body.error.message}` : ''}`);
  return body.data;
}

// ── DOM ─────────────────────────────────────────────────────────────────────

const css = (s: string): string => s.replace(/(["\\])/g, '\\$1');
const textControl = (page: Page, qid: string): Locator => page.locator(`input[id$="_${css(qid)}"]:not([type="radio"]):not([type="checkbox"]), textarea[id$="_${css(qid)}"]`).first();
const comboControl = (page: Page, qid: string): Locator => page.locator(`input[role="combobox"][aria-labelledby$="_${css(qid)}_label"]`).first();
const radioControls = (page: Page, qid: string): Locator => page.locator(`input[type="radio"][name$="_${css(qid)}"]`);
const SUBMIT_NAME = /^submit application$/i;

async function chooseFromCombo(page: Page, input: Locator, label: string): Promise<string> {
  await input.scrollIntoViewIfNeeded();
  const listId = await input.getAttribute('aria-controls', { timeout: 2000 }).catch(() => null);
  await input.click({ timeout: 5000 });
  const scope = listId ? page.locator(`[id="${listId}"]`) : page.locator('[role="listbox"]').filter({ visible: true }).last();
  const opts = scope.locator('[role="option"]');
  await opts.first().waitFor({ state: 'visible', timeout: 5000 });
  const texts = (await opts.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
  const i = texts.findIndex((t) => normText(t) === normText(label));
  if (i < 0) {
    await page.keyboard.press('Escape').catch(() => undefined);
    throw new Error(`no option "${label}" in [${texts.slice(0, 8).join(' | ')}]`);
  }
  await opts.nth(i).click({ timeout: 5000 });
  await page.waitForTimeout(150);
  return (await input.inputValue().catch(() => '')).trim();
}

async function readRadio(page: Page, qid: string): Promise<string | null> {
  const labels = await radioControls(page, qid).evaluateAll((nodes) =>
    nodes.filter((n: any) => n.checked).map((n: any) => String(n.getAttribute('aria-label') ?? n.value ?? '').split(',')[0]!.trim()),
  );
  return labels[0] ?? null;
}

/** The application <form> holding the anchor field and its one "Submit application" button. */
async function eightfoldForm(page: Page, anchorId: string): Promise<{ form: Locator; button: Locator }> {
  const anchor = page.locator(`[id$="_${css(anchorId)}"], input[aria-labelledby$="_${css(anchorId)}_label"], input[name$="_${css(anchorId)}"]`).first();
  const form = page.locator('form').filter({ has: anchor });
  const n = await form.count();
  if (n !== 1) throw new SubmitGuardError(`expected exactly one application form containing ${anchorId}, found ${n}`);
  const button = form.getByRole('button', { name: SUBMIT_NAME });
  const b = await button.count();
  if (b !== 1) throw new SubmitGuardError(`expected exactly one "Submit application" button, found ${b}`);
  return { form, button };
}

async function uploadResume(page: Page, path: string): Promise<string | null> {
  const input = page.locator('input[type="file"]').first();
  await input.setInputFiles(path, { timeout: 15000 });
  // The tenant's privacy notice for resume upload ("I agree to the Terms ..."): a required acknowledgement.
  const confirm = page.locator('#confirmUploadResume');
  if (await confirm.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) await confirm.click({ timeout: 5000 });
  const name = basename(path);
  const shown = page.getByRole('button', { name: new RegExp(`download file:?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i') }).or(page.getByText(name, { exact: true }));
  return (await shown.first().waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false)) ? name : null;
}

// ── adapter ─────────────────────────────────────────────────────────────────

export interface EightfoldRuntime {
  /** The candidate's country (profile.yml location.country); decides which State/Province question applies. */
  candidateCountry: () => string | null;
}
let rt: EightfoldRuntime = { candidateCountry: () => null };
export function configureEightfold(patch: Partial<EightfoldRuntime>): void {
  rt = { ...rt, ...patch };
}

export const eightfoldAdapter: AtsAdapter = {
  ats: 'eightfold',

  matches(url: string): boolean {
    return parseEightfoldUrl(url) !== null;
  },

  async extractForm(job): Promise<FormSchema> {
    const ref = parseEightfoldUrl(job.applicationUrl ?? job.url);
    if (!ref) throw new Error(`not an Eightfold posting: ${job.applicationUrl ?? job.url}`);
    return mapEightfoldQuestions(await fetchQuestions(ref), job.url, eightfoldApplyUrl(ref), rt.candidateCountry());
  },

  async fill(pageArg, schema, values, files) {
    const page = pageArg as Page;
    const results: FieldFillResult[] = [];
    fillContexts.delete(page);
    await page.goto(schema.applyUrl, { waitUntil: 'domcontentloaded' });
    const hosts = [new URL(schema.applyUrl).host];
    const hostBlock = () => (hostAllowed(page.url(), schema.applyUrl, hosts) ? null : { kind: 'unsupported' as const, detail: `unexpected page host: ${page.url()}` });
    const bad0 = hostBlock();
    if (bad0) return { results, blocked: bad0 };
    try {
      await page.getByRole('button', { name: SUBMIT_NAME }).first().waitFor({ state: 'visible', timeout: 30000 });
    } catch {
      return { results, blocked: (await detectBlock(page)) ?? { kind: 'unsupported', detail: `application form not found on ${page.url()}` } };
    }
    const early = await detectBlock(page);
    if (early) return { results, blocked: early };

    const byField = new Map(values.map((v) => [v.fieldId, v]));
    // Resume first: the upload may pre-fill contact fields, which the values below then overwrite.
    const ordered = [...schema.fields].sort((a, b) => Number(b.type === 'file') - Number(a.type === 'file'));
    for (const field of ordered) {
      const rv: ResolvedField | undefined = byField.get(field.id);
      if (!rv || rv.value === null || rv.needsHuman) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
        continue;
      }
      try {
        if (field.type === 'file') {
          const path = /cover/i.test(field.label) ? files.coverLetterPath ?? rv.value : files.resumePath || rv.value;
          const rb = await uploadResume(page, path);
          results.push({ fieldId: field.id, filled: rb !== null, readBack: rb, error: rb === null ? 'file name not shown after upload' : null });
          continue;
        }
        const label = field.options.find((o) => o.value === rv.value)?.label ?? rv.value;
        let rb: string | null;
        if (field.type === 'radio') {
          const radios = radioControls(page, field.id);
          const labels = await radios.evaluateAll((nodes) => nodes.map((n: any) => String(n.getAttribute('aria-label') ?? n.value ?? '').split(',')[0]!.trim()));
          const i = labels.findIndex((l) => normText(l) === normText(label));
          if (i < 0) throw new Error(`no radio option "${label}" in [${labels.join(' | ')}]`);
          await radios.nth(i).check({ force: true, timeout: 5000 });
          rb = await readRadio(page, field.id);
        } else if (field.type === 'select') {
          const combo = comboControl(page, field.id);
          if ((await combo.count()) === 0) {
            // Optional dependent question that the page does not show for these answers.
            if (!field.required) {
              results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
              continue;
            }
            throw new Error('element not found on page');
          }
          rb = await chooseFromCombo(page, combo, label);
        } else {
          const input = textControl(page, field.id);
          if ((await input.count()) === 0) {
            if (!field.required) {
              results.push({ fieldId: field.id, filled: false, readBack: null, error: null });
              continue;
            }
            throw new Error('element not found on page');
          }
          if (field.type === 'tel') {
            // The country-code picker defaults to the US: a Canadian number is +1 either way, but pick Canada if offered.
            const cc = page.locator('input[role="combobox"][aria-label="Country code"]').first();
            if ((await cc.count()) > 0 && !/canada/i.test(await cc.inputValue().catch(() => ''))) {
              await chooseFromCombo(page, cc, (await canadaOption(page, cc)) ?? '').catch(() => undefined);
            }
            const digits = rv.value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
            await input.fill(digits, { timeout: 8000 });
            const got = (await input.inputValue()).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
            rb = got === digits ? rv.value : got;
          } else {
            await input.fill(field.type === 'textarea' ? stripControl(rv.value, true) : stripControl(rv.value), { timeout: 8000 });
            rb = await input.inputValue();
          }
        }
        results.push({ fieldId: field.id, filled: true, readBack: rb, error: null });
      } catch (e) {
        results.push({ fieldId: field.id, filled: false, readBack: null, error: (e as Error).message.split('\n')[0]! });
      }
    }
    const after = await detectBlock(page);
    const bad1 = hostBlock();
    if (bad1) return { results, blocked: bad1 };
    const anchor = results.find((r) => r.filled && schema.fields.find((f) => f.id === r.fieldId)?.type !== 'file');
    if (anchor) {
      // Control ids on the page are "<Section>_<questionId>": account for both forms.
      const packageIds = new Set<string>();
      const ids = await page.evaluate(() => Array.from((globalThis as any).document.querySelectorAll('input, textarea, select')).map((e: any) => String(e.id || e.getAttribute('name') || '')));
      for (const v of values) {
        if (v.value === null || v.needsHuman) continue;
        packageIds.add(v.fieldId);
        for (const id of ids) if (id.endsWith(`_${v.fieldId}`)) packageIds.add(id);
      }
      // The phone country-code picker and combobox inputs of filled selects are accounted for by their question.
      for (const f of schema.fields) {
        if (f.type !== 'select' || !packageIds.has(f.id)) continue;
        const cid = await comboControl(page, f.id).getAttribute('id', { timeout: 1000 }).catch(() => null);
        if (cid) packageIds.add(cid);
      }
      const ccId = await page.locator('input[role="combobox"][aria-label="Country code"]').first().getAttribute('id', { timeout: 1000 }).catch(() => null);
      if (ccId) packageIds.add(ccId);
      fillContexts.set(page, { applyUrl: schema.applyUrl, hosts, resolveForm: eightfoldForm, settledKey: pathKey(page.url()), anchorId: anchor.fieldId, packageIds });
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
    const body = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');
    const m = body.match(/(thank you for (applying|your application)[^\n]*|your application (has been|was) (successfully )?(submitted|received)[^\n]*|application (successfully )?submitted[^\n]*)/i);
    const stillForm = (await page.getByRole('button', { name: SUBMIT_NAME }).count().catch(() => 0)) > 0;
    if (!m || stillForm) return null;
    return { confirmationText: m[0].trim(), referenceNumber: null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
  },
};

async function canadaOption(page: Page, cc: Locator): Promise<string | null> {
  const listId = await cc.getAttribute('aria-controls', { timeout: 1000 }).catch(() => null);
  await cc.click({ timeout: 5000 });
  const scope = listId ? page.locator(`[id="${listId}"]`) : page.locator('[role="listbox"]').filter({ visible: true }).last();
  const texts = (await scope.locator('[role="option"]').allInnerTexts().catch(() => [] as string[])).map((t) => t.replace(/\s+/g, ' ').trim());
  await page.keyboard.press('Escape').catch(() => undefined);
  return texts.find((t) => /\bcanada\b/i.test(t)) ?? null;
}
