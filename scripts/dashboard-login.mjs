#!/usr/bin/env node
// Mint a single-use (10 min) dashboard login link:  npm run dashboard:login
// Also imported by scripts/start.mjs. The format matches apps/web/lib/session.ts (hash + expiry file in os.tmpdir()).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOGIN_TTL_MS = 10 * 60 * 1000;

export function loginFilePath() {
  return process.env.DASHBOARD_LOGIN_FILE || join(tmpdir(), 'career-ops-dashboard-login.json');
}

export function mintLoginCode(file = loginFilePath()) {
  const code = randomBytes(24).toString('hex');
  const hash = createHash('sha256').update(code).digest('hex');
  writeFileSync(file, JSON.stringify({ hash, exp: Date.now() + LOGIN_TTL_MS }), { encoding: 'utf8', mode: 0o600 });
  return code;
}

export function loginUrl(code, port = process.env.WEB_PORT || 3000) {
  return `http://127.0.0.1:${port}/auth?t=${code}`;
}

export function openBrowser(url) {
  const win = process.platform === 'win32';
  const [cmd, a] = win ? ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(self)) {
  const root = join(dirname(self), '..');
  const envPath = join(root, '.env');
  if (existsSync(envPath) && !/^DASHBOARD_TOKEN=.{32,}$/m.test(readFileSync(envPath, 'utf8'))) {
    console.error('DASHBOARD_TOKEN is not set in .env yet. Run `npm start` once (it generates it), then retry.');
    process.exit(1);
  }
  try {
    process.loadEnvFile(envPath);
  } catch {
    // no .env
  }
  const url = loginUrl(mintLoginCode());
  console.log(`One-time dashboard login link (valid 10 minutes, single use):\n${url}`);
  if (!process.argv.includes('--no-open')) openBrowser(url);
}
