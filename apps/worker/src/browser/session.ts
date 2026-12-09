// Browser session manager for the application stages (rehearsal now, submit later).
// - one persistent Chromium profile per key (ATS name): data/browser-profile/<key>
// - Playwright tracing ON for every session
// - concurrency 1 per key (a Chromium profile directory cannot be opened twice)
// - headless unless CAREER_OPS_HEADED=1 (or opts.headed)
// The page is ALWAYS closed afterwards; callers never get a handle that outlives `withPage`.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeferError } from '../stage.ts';
import { isParked } from '../stages/submit/parked.ts';

export interface PageSession<T> {
  value: T;
  /** Full-page PNG taken after `fn` returned (null if the screenshot failed). */
  screenshot: Buffer | null;
  /** Playwright trace zip for the whole session (null if tracing failed). */
  trace: Buffer | null;
}

export interface BrowserSessions {
  /** Run `fn` against a fresh page of the persistent context for `key`; serialised per key. */
  withPage<T>(key: string, fn: (page: unknown) => Promise<T>): Promise<PageSession<T>>;
  closeAll(): Promise<void>;
}

export interface BrowserSessionOptions {
  rootDir: string;
  headed?: boolean;
}

/** Job-board profiles (and Google Jobs links) are the user's REAL Chrome, visible: data/browser-profile/<platform>. */
const BOARD_KEYS = new Set(['linkedin', 'indeed', 'ziprecruiter', 'google']);

const safeKey = (key: string): string => key.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'default';

export function createBrowserSessions(opts: BrowserSessionOptions): BrowserSessions {
  const tails = new Map<string, Promise<unknown>>();

  async function run<T>(key: string, fn: (page: unknown) => Promise<T>): Promise<PageSession<T>> {
    const { chromium } = await import('playwright');
    const headed = opts.headed ?? process.env.CAREER_OPS_HEADED === '1';
    const profileDir = join(opts.rootDir, 'data', 'browser-profile', safeKey(key));
    mkdirSync(profileDir, { recursive: true });
    const context = BOARD_KEYS.has(key)
      ? await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null })
      : await chromium.launchPersistentContext(profileDir, { headless: !headed, viewport: { width: 1280, height: 900 } });
    let tracing = false;
    const tmp = mkdtempSync(join(tmpdir(), 'career-ops-trace-'));
    try {
      try {
        await context.tracing.start({ screenshots: true, snapshots: true });
        tracing = true;
      } catch {
        tracing = false;
      }
      const page = context.pages()[0] ?? (await context.newPage());
      let value: T;
      let screenshot: Buffer | null = null;
      try {
        value = await fn(page);
        screenshot = await page.screenshot({ fullPage: true }).catch(() => null);
      } finally {
        await page.close().catch(() => undefined);
      }
      let trace: Buffer | null = null;
      if (tracing) {
        const tracePath = join(tmp, 'trace.zip');
        try {
          await context.tracing.stop({ path: tracePath });
          trace = readFileSync(tracePath);
        } catch {
          trace = null;
        }
        tracing = false;
      }
      return { value, screenshot, trace };
    } finally {
      if (tracing) await context.tracing.stop().catch(() => undefined);
      await context.close().catch(() => undefined); // closes without submitting anything
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  return {
    withPage<T>(key: string, fn: (page: unknown) => Promise<T>): Promise<PageSession<T>> {
      // A submitted page of this ATS is parked at the security-code step and holds the profile: queueing behind it
      // would stall the whole runner, so the caller's row is deferred instead.
      if (isParked(key)) return Promise.reject(new DeferError(`a ${key} application is waiting for its security code`, 2 * 60_000));
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => run(key, fn));
      tails.set(key, next);
      return next;
    },
    async closeAll(): Promise<void> {
      await Promise.allSettled([...tails.values()]);
    },
  };
}

let shared: BrowserSessions | null = null;
let sharedRoot: string | null = null;

/** Process-wide sessions (so the fill and submit stages share the per-key mutex). */
export function getBrowserSessions(rootDir: string): BrowserSessions {
  if (!shared || sharedRoot !== rootDir) {
    shared = createBrowserSessions({ rootDir });
    sharedRoot = rootDir;
  }
  return shared;
}
