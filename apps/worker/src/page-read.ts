#!/usr/bin/env node
// Read ONE job link with the repo's own Playwright profiles: title, company, location, description, apply URL and a
// screenshot. Read-only (the only click is a board's "Apply on company site" button, to learn its destination).
// This is the no-extension replacement for "read the active Chrome tab".
//
//   npm run page:read -- "<url>" [--json] [--headed] [--screenshot <file>] [--no-screenshot]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import type { Challenge } from '@career-ops/sources';
import { getBrowserSessions } from './browser/session.ts';
import { classifyLink } from './links/classify.ts';
import { readLinkPage } from './links/read-page.ts';
import { sessionKeyFor } from './stages/link-open.ts';

const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

class UsageError extends Error {}

interface Args {
  url: string | null;
  json: boolean;
  headed: boolean;
  screenshot: string | null;
  saveScreenshot: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { url: null, json: false, headed: false, screenshot: null, saveScreenshot: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--url') out.url = argv[++i] ?? null;
    else if (a.startsWith('--url=')) out.url = a.slice('--url='.length);
    else if (a === '--json') out.json = true;
    else if (a === '--headed') out.headed = true;
    else if (a === '--no-screenshot') out.saveScreenshot = false;
    else if (a === '--screenshot' || a === '--out') out.screenshot = argv[++i] ?? null;
    else if (a.startsWith('--screenshot=')) out.screenshot = a.slice('--screenshot='.length);
    else if (a.startsWith('--out=')) out.screenshot = a.slice('--out='.length);
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
    else if (!out.url) out.url = a;
    else throw new UsageError(`unexpected argument: ${a}`);
  }
  return out;
}

const usage = `usage: npm run page:read -- "<job url>" [options]

  --json                 print one JSON object on stdout
  --headed               show the browser window for direct employer links (board profiles are always visible)
  --screenshot <file>    where to save the full-page PNG (default data/page-read/<time>-<kind>.png)
  --no-screenshot        do not write a PNG
  --help                 this text`;

interface Summary {
  ok: boolean;
  url: string;
  finalUrl: string | null;
  kind: string;
  title: string | null;
  company: string | null;
  location: string | null;
  description: string;
  applyUrl: string | null;
  native: boolean;
  challenge: Challenge | null;
  needsYou: boolean;
  screenshot: string | null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage);
    return;
  }
  if (!args.url) throw new UsageError(`a job URL is required\n\n${usage}`);
  const link = classifyLink(args.url);
  if (!link) throw new UsageError('not an http(s) job link');
  if (args.headed) process.env.CAREER_OPS_HEADED = '1';

  const sessions = getBrowserSessions(rootDir);
  const { value, screenshot } = await sessions.withPage(sessionKeyFor(link.kind), async (p) => {
    const page = p as Page;
    const read = await readLinkPage(page, link);
    return { read, finalUrl: page.url() };
  });

  let screenshotPath: string | null = null;
  if (args.saveScreenshot && screenshot) {
    const fallback = join(rootDir, 'data', 'page-read', `${new Date().toISOString().replace(/[:.]/g, '-')}-${link.kind}.png`);
    screenshotPath = resolve(args.screenshot ?? fallback);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    writeFileSync(screenshotPath, screenshot);
  }

  const summary: Summary = value.read.ok
    ? {
        ok: true,
        url: link.url,
        finalUrl: value.finalUrl,
        kind: link.kind,
        title: value.read.page.detail.title?.trim() || null,
        company: value.read.page.detail.company?.trim() || null,
        location: value.read.page.detail.location?.trim() || null,
        description: (value.read.page.detail.descriptionText ?? '').slice(0, 40_000),
        applyUrl: value.read.page.applyUrl,
        native: value.read.page.native,
        challenge: null,
        needsYou: false,
        screenshot: screenshotPath,
      }
    : {
        ok: false,
        url: link.url,
        finalUrl: value.finalUrl,
        kind: link.kind,
        title: null,
        company: null,
        location: null,
        description: '',
        applyUrl: null,
        native: false,
        challenge: value.read.challenge,
        needsYou: true,
        screenshot: screenshotPath,
      };

  if (args.json) {
    console.log(JSON.stringify(summary));
    return;
  }

  if (!value.read.ok) {
    const what = value.read.challenge.kind === 'login_required' ? 'the site wants you to sign in' : `the site showed a human check (${value.read.challenge.kind})`;
    console.log(`Needs you: ${what}`);
    console.log(`  url:        ${link.url}`);
    console.log(`  detail:     ${value.read.challenge.detail}`);
    if (screenshotPath) console.log(`  screenshot: ${screenshotPath}`);
    if (link.kind !== 'direct' && link.kind !== 'google') console.log(`  sign in:    npm run connect -- ${link.kind} --resume`);
    return;
  }

  const page = value.read.page;
  console.log(`Title:    ${summary.title ?? '(not found)'}`);
  console.log(`Company:  ${summary.company ?? '(not found)'}`);
  console.log(`Location: ${summary.location ?? '(not found)'}`);
  console.log(`URL:      ${value.finalUrl ?? link.url}`);
  console.log(`Apply:    ${summary.applyUrl ?? '(not found)'}${summary.native ? ' (board form)' : ''}`);
  if (screenshotPath) console.log(`Shot:     ${screenshotPath}`);
  console.log('');
  console.log(summary.description || '(no description text found)');
}

main().catch((err) => {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
