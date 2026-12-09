// `npm run browser:login -- greenhouse`
// Opens the agent's own saved browser profile for one ATS (data/browser-profile/<key>) in a visible window, at that
// ATS's candidate sign-in page, so the candidate can sign in ONCE themselves. The sign-in is kept in the profile and
// used by every later application on that ATS. Nothing is typed or clicked by this tool. Close the window when done.
// Stop the agent first: a profile directory cannot be open in two browsers at once.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SIGN_IN: Record<string, string> = {
  greenhouse: 'https://my.greenhouse.io/users/sign_in',
  lever: 'https://jobs.lever.co/',
  ashby: 'https://jobs.ashbyhq.com/',
  workable: 'https://apply.workable.com/',
};

async function main(): Promise<void> {
  const key = process.argv[2] ?? 'greenhouse';
  const url = SIGN_IN[key];
  if (!url) {
    console.error(`usage: npm run browser:login -- <${Object.keys(SIGN_IN).join('|')}>`);
    process.exit(2);
  }
  const rootDir = resolve(import.meta.dirname, '..', '..', '..', '..');
  const profileDir = join(rootDir, 'data', 'browser-profile', key);
  mkdirSync(profileDir, { recursive: true });
  const { chromium } = await import('playwright');
  const context = await chromium.launchPersistentContext(profileDir, { headless: false, viewport: { width: 1280, height: 900 } });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(url);
  console.log(`Sign in to ${key} in the window that opened, then close it. The sign-in is saved for the agent.`);
  await new Promise<void>((r) => context.on('close', () => r()));
  console.log('Saved.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
