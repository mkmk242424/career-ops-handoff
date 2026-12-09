#!/usr/bin/env node
// One-time sign-in for the logged-in job boards:   npm run connect -- <linkedin|indeed|ziprecruiter> [--resume]
//
// Opens your REAL Chrome (visible window) on the platform's login page, in the persistent profile
// data/browser-profile/<platform>. YOU sign in (password, 2FA, anything the site asks). This script never sees or types
// your password; it only checks, every 2 s, whether a signed-in-only cookie/element has appeared. When it has (or you
// press Enter in this terminal to confirm), it closes the window and records session_ok + timestamp in
// job_sources.config for <platform>:main (creating the row the first time).
//   --resume   also lift a platform pause (blocked_until) left by an earlier challenge.
import { createInterface } from 'node:readline';
import { sql } from 'drizzle-orm';
import { createDb } from '@career-ops/db';
import { BOARD_SPECS, PLATFORM_LABEL, launchBoardContext } from '../packages/sources/src/boards/index.ts';

const platform = process.argv[2];
const resume = process.argv.includes('--resume');
if (!platform || !(platform in BOARD_SPECS)) {
  console.error('Usage: npm run connect -- <linkedin|indeed|ziprecruiter> [--resume]');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set (it is read from .env). Is the database up? Try: npm run db:up');
  process.exit(2);
}
const spec = BOARD_SPECS[platform];
const label = PLATFORM_LABEL[platform];
const TIMEOUT_MS = 15 * 60 * 1000;

console.log(`
  Connecting ${label}
  ------------------------------------------------------------
  1. A Chrome window opens on the ${label} sign-in page.
  2. Sign in yourself (including any 2-step verification).
  3. This window detects the sign-in and closes the browser by itself.
     If it does not notice, press Enter here once you are signed in.
  Closing the Chrome window before signing in cancels.
  The agent never sees or types your password. Afterwards it opens
  only the job links you paste into links.csv, and applies to them.
  ------------------------------------------------------------
`);

const context = await launchBoardContext(platform);
let closed = false;
let confirmed = false;
context.on('close', () => {
  closed = true;
});
const rl = createInterface({ input: process.stdin });
rl.on('line', () => {
  confirmed = true;
});

const page = context.pages()[0] ?? (await context.newPage());
await page.goto(spec.loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);

async function signedIn() {
  try {
    const cookies = await context.cookies();
    if (cookies.some((c) => spec.loggedInCookies.includes(c.name) && spec.cookieDomains.some((d) => c.domain.replace(/^\./, '').endsWith(d)))) return 'cookie';
    for (const sel of spec.loggedInSelectors) {
      if ((await page.locator(sel).count()) > 0) return `element ${sel}`;
    }
  } catch {
    /* page navigating / window closing */
  }
  return null;
}

const started = Date.now();
let how = null;
while (!how && Date.now() - started < TIMEOUT_MS) {
  if (closed) break;
  if (confirmed) {
    how = 'manual confirmation';
    break;
  }
  how = await signedIn();
  if (!how) await new Promise((r) => setTimeout(r, 2000));
}
rl.close();

if (!how) {
  console.error(closed ? `\nThe window was closed before a sign-in was detected. Nothing recorded. Run it again.` : `\nTimed out after 15 minutes. Nothing recorded.`);
  if (!closed) await context.close().catch(() => undefined);
  process.exit(1);
}

console.log(`\nSigned in (${how}). Saving the session...`);
await new Promise((r) => setTimeout(r, 3000)); // let the browser flush cookies to the profile
if (!closed) await context.close().catch(() => undefined);

const db = createDb(process.env.DATABASE_URL);
try {
  const id = `${platform}:main`;
  const patch = JSON.stringify({ session_ok: true, session_at: new Date().toISOString(), session_via: how });
  // The board's row holds its sign-in flag, daily counters and any pause; created here on first connect.
  const name = `${label} (signed in)`;
  await db.execute(
    resume
      ? sql`insert into job_sources (id, kind, name, config, enabled) values (${id}, ${platform}, ${name}, ${patch}::jsonb, true)
            on conflict (id) do update set config = job_sources.config || ${patch}::jsonb, enabled = true, blocked_until = null, consecutive_failures = 0, last_error = null`
      : sql`insert into job_sources (id, kind, name, config, enabled) values (${id}, ${platform}, ${name}, ${patch}::jsonb, true)
            on conflict (id) do update set config = job_sources.config || ${patch}::jsonb, enabled = true`,
  );
  const [row] = (await db.execute(sql`select blocked_until from job_sources where id = ${id}`)).rows;
  console.log(`${label} is connected. Links from ${label} in links.csv are opened and applied to in this signed-in browser profile.`);
  if (row?.blocked_until && new Date(row.blocked_until) > new Date()) {
    console.log(`Note: ${label} is still paused until ${new Date(row.blocked_until).toISOString()} (earlier challenge). Run with --resume to lift that:  npm run connect -- ${platform} --resume`);
  }
} finally {
  await db.$client.end();
}
