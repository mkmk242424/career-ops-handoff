import type { Locator, Page } from 'playwright';
import { BoardExternalApplyError, BoardWizardError, checkChallenge, createBoardAdapter, externalApplyTarget, type BoardApplySpec, type BoardBudget } from './board-apply.ts';

// LinkedIn Easy Apply adapter (multi-step modal on the job page). Runs in the same logged-in, real-Chrome persistent
// profile as discovery (data/browser-profile/linkedin). ALL SELECTORS ARE GUESSES until the first live run; they are
// kept here, in one place, so they can be fixed quickly. Where possible the engine falls back on structure
// (labels, roles, button names) rather than LinkedIn's generated class names.

export const LINKEDIN_APPLY_HOSTS: readonly string[] = ['www.linkedin.com', 'linkedin.com'];

export const LINKEDIN_APPLY_SELECTORS = {
  /** The Easy Apply button on the job page (opens the modal; never submits anything). */
  applyButtonName: /easy apply/i,
  applyButtonCss: 'button.jobs-apply-button, button[aria-label*="Easy Apply" i]',
  /** The modal root: scanned for fields, searched for the Next/Review/Submit buttons. */
  // 2026-10 redesign (seen live): a native <dialog aria-labelledby="dialog-header"> ("Apply to <company>", "1/4 pages")
  // with generated class names; the old classes are kept for the previous UI.
  modal: 'dialog[aria-labelledby="dialog-header"], div.jobs-easy-apply-modal, [data-test-modal-id="easy-apply-modal"], [role="dialog"][aria-labelledby*="easy-apply"]',
  /** One question (label + control). */
  container: '.jobs-easy-apply-form-section__grouping, .fb-dash-form-element, [data-test-form-element], fieldset',
  /** Validation messages. */
  error: '.artdeco-inline-feedback--error, [data-test-form-element-error-messages], [role="alert"]',
  /** Button accessible names (aria-label wins over text). */
  advanceName: /^(next|continue( to next step)?|review( your application)?)$/i,
  submitName: /^submit application$/i,
  dismissName: /^(dismiss|close)$/i,
  discardName: /^discard$/i,
  /** Pre-checked "Follow <company> to stay up to date": unchecked, never reported as a question. */
  noiseLabel: /\bfollow\b.*\b(stay up to date|for updates|company)\b|^follow\b/i,
  /** Confirmation dialog after Submit. */
  successText: /(your application was sent[^\n]*|application sent[^\n]*|application submitted[^\n]*)/i,
} as const;

const S = LINKEDIN_APPLY_SELECTORS;

async function firstVisible(l: Locator): Promise<Locator | null> {
  const n = await l.count();
  for (let i = 0; i < n; i++) if (await l.nth(i).isVisible().catch(() => false)) return l.nth(i);
  return null;
}

export const linkedinSpec: BoardApplySpec = {
  kind: 'linkedin',
  hosts: LINKEDIN_APPLY_HOSTS,
  rootSel: S.modal,
  containerSel: S.container,
  errorSel: S.error,
  advanceName: S.advanceName,
  submitName: S.submitName,
  noiseLabel: S.noiseLabel,
  successText: S.successText,

  matches(url: string): boolean {
    try {
      const u = new URL(url);
      return LINKEDIN_APPLY_HOSTS.includes(u.host) && u.pathname.startsWith('/jobs');
    } catch {
      return false;
    }
  },

  async open(page: Page, applyUrl: string, budget: BoardBudget) {
    await budget.load({ view: true, navigation: true });
    const res = await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
    await checkChallenge(page, budget, res?.status() ?? null);
    const btn = (await firstVisible(page.getByRole('button', { name: S.applyButtonName }))) ?? (await firstVisible(page.locator(S.applyButtonCss)));
    if (!btn) {
      // No in-platform form: the posting applies on the employer's site. Resolve where it goes so the worker can
      // switch to that ATS (or park the application as APPLY_MANUALLY) instead of retrying this dead end. LinkedIn's
      // external control is a plain "Apply" button; Easy Apply was already ruled out above.
      const target = await externalApplyTarget(page, { allowGenericApply: true }).catch(() => null);
      throw new BoardExternalApplyError(
        target ? `LinkedIn sends this application to ${new URL(target).host} (no Easy Apply form)` : 'no Easy Apply button on the job page (external apply, already applied, or the job closed)',
        target,
      );
    }
    await budget.pause();
    await btn.click({ timeout: 8000 });
    const modal = page.locator(S.modal).first();
    try {
      await modal.waitFor({ state: 'visible', timeout: 12_000 });
    } catch {
      await checkChallenge(page, budget);
      throw new BoardWizardError('the Easy Apply modal did not open');
    }
    await checkChallenge(page, budget);
    return page;
  },

  /** Dismiss (X) and answer the "Save this application?" prompt with Discard so no draft remains. */
  async discard(page: Page) {
    const modal = page.locator(S.modal).first();
    const x = await firstVisible(modal.getByRole('button', { name: S.dismissName }));
    if (!x) return;
    await x.click({ timeout: 5000 });
    const discard = page.getByRole('button', { name: S.discardName }).first();
    if (await discard.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await discard.click({ timeout: 5000 });
    await modal.waitFor({ state: 'hidden', timeout: 4000 }).catch(() => undefined);
  },
};

export const linkedinEasyApplyAdapter = createBoardAdapter(linkedinSpec);
