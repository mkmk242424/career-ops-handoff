import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoardDriver, BoardPlatform, LoadedPage } from './guard.ts';

/**
 * One persistent-context launcher per platform: the user's REAL installed Chrome, visible window, one page/tab,
 * profile in data/browser-profile/<platform> (where `npm run connect` logged in). Closed after each scan.
 *
 * Deliberately NOT done: stealth plugins, navigator.webdriver patching, UA/fingerprint spoofing, proxies, CAPTCHA
 * solving. Playwright's default launch args are left untouched.
 */

export function repoRoot(): string {
  return resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
}

export function boardProfileDir(platform: BoardPlatform, rootDir: string = repoRoot()): string {
  return join(rootDir, 'data', 'browser-profile', platform);
}

export async function launchBoardContext(platform: BoardPlatform, rootDir: string = repoRoot()) {
  const { chromium } = await import('playwright');
  const dir = boardProfileDir(platform, rootDir);
  mkdirSync(dir, { recursive: true });
  try {
    return await chromium.launchPersistentContext(dir, { channel: 'chrome', headless: false, viewport: null });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`could not open Google Chrome for ${platform} (is Chrome installed and is another window using data/browser-profile/${platform} closed?): ${msg.split('\n')[0]}`);
  }
}

/** Read-only driver: navigation + DOM reads (and a gentle scroll to hydrate lazy lists). Never clicks anything. */
export async function launchBoardDriver(platform: BoardPlatform, rootDir: string = repoRoot()): Promise<BoardDriver> {
  const context = await launchBoardContext(platform, rootDir);
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    async goto(url: string): Promise<LoadedPage> {
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
      // Result lists render lazily: scroll in three small steps so the cards are in the DOM.
      for (let i = 0; i < 3; i++) {
        await page.mouse.wheel(0, 700).catch(() => undefined);
        await page.waitForTimeout(700).catch(() => undefined);
      }
      return { url: page.url(), status: res?.status() ?? null, html: await page.content() };
    },
    async close() {
      await context.close().catch(() => undefined);
    },
  };
}
