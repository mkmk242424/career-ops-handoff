import type { Locator, Page } from 'playwright';
import { BoardExternalApplyError, BoardWizardError, checkChallenge, createBoardAdapter, externalApplyTarget, type BoardApplySpec, type BoardBudget, type Scope } from './board-apply.ts';

// Indeed Apply adapter (the smartapply.indeed.com wizard, opened from the job page's "Apply now" button). Runs in the
// same logged-in, real-Chrome persistent profile as discovery (data/browser-profile/indeed). ALL SELECTORS ARE GUESSES
// until the first live run; they are kept here, in one place, so they can be fixed quickly.

export const INDEED_APPLY_HOSTS: readonly string[] = ['www.indeed.com', 'indeed.com', 'ca.indeed.com', 'uk.indeed.com', 'au.indeed.com', 'smartapply.indeed.com'];

export const INDEED_APPLY_SELECTORS = {
  /** The Indeed Apply button on the job page (an "Apply on company site" link is NOT this and is unsupported). */
  applyButtonCss: '#indeedApplyButton, button[id*="indeedApplyButton"], button[data-testid="indeedApplyButton"]',
  applyButtonName: /^apply now$/i,
  /** The wizard root (page container on smartapply, or the in-page container for the modal variant). */
  root: '#ia-container, [data-testid="ia-container"], main#ia-main, form[data-testid="ia-form"]',
  /** One question (label + control). */
  container: '.ia-Questions-item, [data-testid="field"], [class*="Questions-item"], fieldset',
  /** Validation messages. */
  error: '[id$="-error"], [data-testid*="error"], [role="alert"], .ia-FormError',
  advanceName: /^(continue|next|review your application)$/i,
  submitName: /^submit( your)? application$/i,
  noiseLabel: /$^/,
  /** Confirmation page after Submit. */
  successText: /(your application has been submitted[^\n]*|application submitted[^\n]*)/i,
} as const;

const S = INDEED_APPLY_SELECTORS;

async function firstVisible(l: Locator): Promise<Locator | null> {
  const n = await l.count();
  for (let i = 0; i < n; i++) if (await l.nth(i).isVisible().catch(() => false)) return l.nth(i);
  return null;
}

function wizardScope(page: Page): Scope {
  const frame = page.frames().find((f) => f !== page.mainFrame() && /smartapply\.indeed\.com/.test(f.url()));
  return frame ?? page;
}

export const indeedSpec: BoardApplySpec = {
  kind: 'indeed',
  hosts: INDEED_APPLY_HOSTS,
  rootSel: S.root,
  containerSel: S.container,
  errorSel: S.error,
  advanceName: S.advanceName,
  submitName: S.submitName,
  noiseLabel: S.noiseLabel,
  successText: S.successText,

  matches(url: string): boolean {
    try {
      const u = new URL(url);
      return u.host === 'indeed.com' || u.host.endsWith('.indeed.com');
    } catch {
      return false;
    }
  },

  async open(page: Page, applyUrl: string, budget: BoardBudget) {
    await budget.load({ view: true, navigation: true });
    const res = await page.goto(applyUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
    await checkChallenge(page, budget, res?.status() ?? null);
    const btn = (await firstVisible(page.locator(S.applyButtonCss))) ?? (await firstVisible(page.getByRole('button', { name: S.applyButtonName })));
    if (!btn) {
      const target = await externalApplyTarget(page).catch(() => null);
      throw new BoardExternalApplyError(
        target ? `Indeed sends this application to ${new URL(target).host} (no Indeed Apply form)` : 'no Indeed Apply button on the job page (apply on company site, already applied, or the job closed)',
        target,
      );
    }
    await budget.pause();
    const popup = page.waitForEvent('popup', { timeout: 6000 }).catch(() => null);
    await btn.click({ timeout: 8000 });
    const opened = await popup;
    if (opened) {
      // The wizard opened in a new tab: carry it into the one tab we work in.
      await opened.waitForLoadState('domcontentloaded').catch(() => undefined);
      const target = opened.url();
      await opened.close().catch(() => undefined);
      if (target && target !== 'about:blank') {
        await budget.load({ navigation: true });
        const r2 = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await checkChallenge(page, budget, r2?.status() ?? null);
      }
    }
    const deadline = Date.now() + 15_000;
    for (;;) {
      const scope = wizardScope(page);
      if (await scope.locator(S.root).first().isVisible().catch(() => false)) {
        await checkChallenge(page, budget);
        return scope;
      }
      if (Date.now() > deadline) break;
      await page.waitForTimeout(300);
    }
    await checkChallenge(page, budget);
    throw new BoardWizardError('the Indeed Apply wizard did not open');
  },

  /** Indeed keeps no client-side draft we can discard: leave the wizard by navigating away. */
  async discard(page: Page) {
    await page.goto('about:blank').catch(() => undefined);
  },
};

export const indeedApplyAdapter = createBoardAdapter(indeedSpec);
