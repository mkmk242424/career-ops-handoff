// ZipRecruiter 1-Click Apply. Unlike LinkedIn / Indeed there is no wizard: when the candidate's ZipRecruiter profile
// is complete, ONE click sends the application with the resume stored on that profile. So inspect and fill only
// load the job page and confirm the button is there (no fields, nothing clicked); the click happens solely in submit,
// after the approval was verified. Runs in the signed-in real-Chrome profile (data/browser-profile/ziprecruiter).
// Selectors are first guesses until a live run confirms them; they are kept here, in one place.
import type { Locator, Page } from 'playwright';
import type { AtsAdapter, Evidence, FormSchema } from '@career-ops/core';
import { BoardBudget, BoardBudgetError, BoardChallengeError, BoardExternalApplyError, BoardWizardError, checkChallenge, externalApplyTarget, withBoardPage } from './board-apply.ts';
import { SubmitGuardError } from './greenhouse.ts';

export const ZIPRECRUITER_APPLY_SELECTORS = {
  /** The in-platform apply button (1-Click / Quick Apply). "Apply on company site" is NOT this one. */
  applyButtonName: /^(1-click apply|quick apply|apply now|apply)$/i,
  externalName: /(company|employer)('s)? (site|website)/i,
  alreadyApplied: /\b(you applied|applied on|application (was )?(sent|submitted))\b/i,
  /** Shown after the click. */
  successText: /(application (has been |was )?(sent|submitted)[^\n]*|you('ve| have)? applied[^\n]*|applied!?)/i,
} as const;

const S = ZIPRECRUITER_APPLY_SELECTORS;

export function isZipRecruiterUrl(url: string): boolean {
  try {
    return /(^|\.)ziprecruiter\.(com|ca)$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function applyButton(page: Page): Promise<Locator | null> {
  const candidates = page.getByRole('button', { name: S.applyButtonName });
  const n = await candidates.count();
  for (let i = 0; i < n; i++) {
    const b = candidates.nth(i);
    if (await b.isVisible().catch(() => false)) return b;
  }
  return null;
}

/** Load the job page and confirm the 1-Click button is there. Never clicks. */
async function openJob(page: Page, applyUrl: string, budget: BoardBudget, view: boolean): Promise<Locator> {
  await budget.load({ view, navigation: true });
  const res = await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
  await checkChallenge(page, budget, res?.status() ?? null);
  const body = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (S.alreadyApplied.test(body.slice(0, 4000))) throw new BoardWizardError('ZipRecruiter says you already applied to this job');
  const btn = await applyButton(page);
  if (!btn) {
    const target = await externalApplyTarget(page).catch(() => null);
    const external = target !== null || (await page.getByRole('link', { name: S.externalName }).first().isVisible().catch(() => false));
    throw new BoardExternalApplyError(
      external ? 'ZipRecruiter sends this one to the employer site (no 1-Click Apply)' : 'no 1-Click Apply button on the job page (closed, or not a ZipRecruiter apply job)',
      target,
    );
  }
  return btn;
}

function blockOf(e: unknown): { kind: 'captcha' | 'auth' | 'unsupported'; detail: string } | null {
  if (e instanceof BoardChallengeError) return { kind: e.challenge.kind === 'login_required' ? 'auth' : 'captcha', detail: e.challenge.detail };
  if (e instanceof BoardBudgetError) return { kind: 'captcha', detail: e.message };
  if (e instanceof BoardWizardError) return { kind: 'unsupported', detail: e.message };
  return null;
}

export const ziprecruiterApplyAdapter: AtsAdapter = {
  ats: 'ziprecruiter',

  matches: isZipRecruiterUrl,

  async extractForm(job): Promise<FormSchema> {
    const applyUrl = job.applicationUrl ?? job.url;
    if (!isZipRecruiterUrl(applyUrl)) throw new Error(`ZipRecruiter apply URL is not on ziprecruiter: ${applyUrl}`);
    const budget = new BoardBudget('ziprecruiter', job.sourceConfig, 'defer');
    await withBoardPage('ziprecruiter', async (page) => {
      await openJob(page, applyUrl, budget, true);
    });
    // No questions: the application is the candidate's ZipRecruiter profile + its stored resume.
    return { ats: 'ziprecruiter', jobUrl: job.url, applyUrl, source: 'browser', fetchedAt: new Date().toISOString(), fields: [] };
  },

  async fill(pageArg, schema) {
    const page = pageArg as Page;
    try {
      await openJob(page, schema.applyUrl, new BoardBudget('ziprecruiter', {}, 'count'), false);
      return { results: [], blocked: null };
    } catch (e) {
      const b = blockOf(e);
      if (b) return { results: [], blocked: b };
      throw e;
    }
  },

  async guard(pageArg) {
    const page = pageArg as Page;
    if (!isZipRecruiterUrl(page.url())) return `unexpected page: ${page.url()}`;
    return (await applyButton(page)) ? null : 'the 1-Click Apply button is gone';
  },

  async submit(pageArg) {
    const page = pageArg as Page;
    const budget = new BoardBudget('ziprecruiter', {}, 'count');
    const btn = await applyButton(page);
    if (!btn) throw new SubmitGuardError('the 1-Click Apply button is gone; nothing was clicked');
    try {
      const { used, cap } = await budget.applyUsage();
      if (cap > 0 && used >= cap) throw new SubmitGuardError(`daily ZipRecruiter apply cap reached (${used}/${cap}); approval stays valid, retry tomorrow`);
    } catch (e) {
      if (e instanceof SubmitGuardError) throw e;
      throw new SubmitGuardError(`ZipRecruiter budget check failed: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
    }
    await btn.click({ timeout: 10_000 });
    await budget.recordApply();
  },

  async detectOutcome(pageArg): Promise<Evidence | null> {
    const page = pageArg as Page;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
      const hit = S.successText.exec(body);
      if (hit) return { confirmationText: hit[0].slice(0, 200), referenceNumber: null, finalUrl: page.url(), screenshotSha: null, traceSha: null };
      await page.waitForTimeout(500);
    }
    return null;
  },
};
