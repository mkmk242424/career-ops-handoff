#!/usr/bin/env node
// One command to run the whole agent locally:  npm start
//   1. makes sure Docker is running (starts Docker Desktop on Windows if needed)
//   2. starts Postgres and waits until it accepts connections
//   3. runs the agent worker and the web console side by side, with prefixed logs
//   4. restarts the worker if it crashes; Ctrl+C stops everything cleanly
// Postgres is left running on exit (your data lives there); `npm run stop` stops it.
//
// Flags: --no-open (don't open the browser), --no-web, --no-worker, --dev (Next dev server instead of build+start)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { loginUrl, mintLoginCode } from './dashboard-login.mjs';

// Canonical path (Windows: the shell may report "downloads" for "Downloads", which breaks Next).
const ROOT = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), '..'));
const args = new Set(process.argv.slice(2));
const WEB_PORT = String(process.env.WEB_PORT || 3000);
process.env.WEB_PORT = WEB_PORT; // proxy.ts's Host allowlist reads this
const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
const isWin = process.platform === 'win32';

const c = (code) => (s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), cyan = c(36), magenta = c(35);
const say = (msg) => console.log(`${bold(cyan('[career-ops]'))} ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', windowsHide: true, ...opts });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

// ── env ─────────────────────────────────────────────────────────────────────
try {
  process.loadEnvFile(join(ROOT, '.env'));
} catch {
  // no .env — defaults below are fine for local use
}
// Approval tokens (submit only after a human approves the exact package) are signed with this
// secret. Generate it once into .env (gitignored) so the user never has to set it up by hand.
if (!process.env.APPROVAL_HMAC_SECRET || process.env.APPROVAL_HMAC_SECRET.length < 32 || process.env.APPROVAL_HMAC_SECRET === 'change-me-long-random') {
  const secret = randomBytes(32).toString('hex');
  const envPath = join(ROOT, '.env');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const cleaned = existing.replace(/^APPROVAL_HMAC_SECRET=.*$/m, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  writeFileSync(envPath, `${cleaned ? cleaned + '\n' : ''}APPROVAL_HMAC_SECRET=${secret}\n`, 'utf8');
  process.env.APPROVAL_HMAC_SECRET = secret;
  say('Generated an approval signing secret in .env (used to verify your submit approvals).');
}
// The dashboard session cookie is an HMAC derived from this token (the token itself never reaches the
// browser). Also generated once into .env.
if (!process.env.DASHBOARD_TOKEN || process.env.DASHBOARD_TOKEN.length < 32) {
  const token = randomBytes(32).toString('hex');
  const envPath = join(ROOT, '.env');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const cleaned = existing.replace(/^DASHBOARD_TOKEN=.*$/m, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  writeFileSync(envPath, `${cleaned ? cleaned + '\n' : ''}DASHBOARD_TOKEN=${token}\n`, 'utf8');
  process.env.DASHBOARD_TOKEN = token;
  say('Generated a dashboard access token in .env (the console now requires a login link).');
}
// Workday tenant accounts the agent creates are kept in data/credentials/workday.json, encrypted (AES-256-GCM) with a
// key derived from this value. Generated once; losing it means those stored passwords can no longer be read.
if (!process.env.CREDENTIALS_KEY || process.env.CREDENTIALS_KEY.length < 32) {
  const key = randomBytes(32).toString('hex');
  const envPath = join(ROOT, '.env');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const cleaned = existing.replace(/^CREDENTIALS_KEY=.*$/m, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  writeFileSync(envPath, `${cleaned ? cleaned + '\n' : ''}CREDENTIALS_KEY=${key}\n`, 'utf8');
  process.env.CREDENTIALS_KEY = key;
  say('Generated a credentials key in .env (encrypts the Workday accounts the agent creates; back it up with the rest of .env).');
}
// Persist the local DB URL too, so `npm run worker` / `worker:once` work on their own after the first start.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgres://careerops:careerops@localhost:5432/careerops';
  const envPath = join(ROOT, '.env');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8').trimEnd() : '';
  writeFileSync(envPath, `${existing ? existing + '\n' : ''}DATABASE_URL=${process.env.DATABASE_URL}\n`, 'utf8');
}

// ── 1. Docker ───────────────────────────────────────────────────────────────
async function ensureDocker() {
  if (!run('docker', ['--version']).ok) {
    throw new Error('Docker is not installed. Install Docker Desktop: https://www.docker.com/products/docker-desktop/');
  }
  if (run('docker', ['info']).ok) return;
  const desktop = isWin
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe')]
    : process.platform === 'darwin' ? ['/Applications/Docker.app'] : [];
  const exe = desktop.find((p) => existsSync(p));
  if (!exe) throw new Error('Docker is installed but not running. Start Docker and run `npm start` again.');
  say('Docker is not running — starting Docker Desktop…');
  if (isWin) spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  else spawn('open', ['-a', exe], { detached: true, stdio: 'ignore' }).unref();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (run('docker', ['info']).ok) return say(green('Docker is up.'));
    process.stdout.write(dim('.'));
  }
  throw new Error('Docker Desktop did not become ready within 3 minutes. Open it manually, then run `npm start` again.');
}

// ── 2. Postgres ─────────────────────────────────────────────────────────────
async function ensurePostgres() {
  const up = run('docker', ['compose', 'up', '-d', 'postgres']);
  if (!up.ok) throw new Error(`Could not start Postgres:\n${up.out}`);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (run('docker', ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'careerops']).ok) {
      return say(green('Postgres is ready.'));
    }
    await sleep(1500);
  }
  throw new Error('Postgres did not become ready within 90s. Check `docker compose logs postgres`.');
}

// ── 3. processes ────────────────────────────────────────────────────────────
const children = new Map(); // name -> ChildProcess
let shuttingDown = false;

function pipeLines(stream, prefix, format) {
  const rl = createInterface({ input: stream });
  rl.on('line', (line) => {
    const text = format ? format(line) : line;
    if (text) console.log(`${prefix} ${text}`);
  });
}

/** Worker logs are JSON lines; show them as `time level message key=value`. */
function formatWorker(line) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return line;
  }
  if (!e || typeof e !== 'object' || !e.msg) return line;
  const { ts, level, msg, ...rest } = e;
  const time = ts ? new Date(ts).toLocaleTimeString() : '';
  const lvl = level === 'error' ? red('ERROR') : level === 'warn' ? yellow('warn ') : dim('info ');
  const extras = Object.entries(rest)
    .filter(([k]) => k !== 'runId')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');
  return `${dim(time)} ${lvl} ${msg}${extras ? ' ' + dim(extras) : ''}`;
}

function startWorker(attempt = 0) {
  const child = spawn(process.execPath, [join(ROOT, 'apps', 'worker', 'src', 'main.ts')], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.set('worker', child);
  const prefix = magenta('[worker]');
  pipeLines(child.stdout, prefix, formatWorker);
  pipeLines(child.stderr, prefix, (l) => red(l));
  const startedAt = Date.now();
  child.on('exit', (code, signal) => {
    children.delete('worker');
    if (shuttingDown) return;
    // Crash supervision: restart with backoff; reset the backoff after a healthy minute.
    const next = Date.now() - startedAt > 60_000 ? 0 : attempt + 1;
    if (next > 5) {
      say(red(`Worker keeps crashing (exit ${code ?? signal}). Not restarting — check the errors above.`));
      return;
    }
    const delay = Math.min(2000 * 2 ** next, 60_000);
    say(yellow(`Worker exited (${code ?? signal}); restarting in ${Math.round(delay / 1000)}s…`));
    setTimeout(() => !shuttingDown && startWorker(next), delay);
  });
}

function startWeb() {
  const runNext = join(ROOT, 'apps', 'web', 'scripts', 'run-next.mjs');
  const webCwd = join(ROOT, 'apps', 'web');
  const dev = args.has('--dev');
  if (!dev) {
    // Production server by default (no dev-only endpoints/HMR); always rebuild so it matches the source.
    say('Building the console (next build)…');
    const b = spawnSync(process.execPath, [runNext, 'build'], { cwd: webCwd, env: process.env, encoding: 'utf8', windowsHide: true });
    if (b.status !== 0) throw new Error(`Console build failed:\n${`${b.stdout ?? ''}${b.stderr ?? ''}`.trim()}`);
  }
  const child = spawn(process.execPath, [runNext, dev ? 'dev' : 'start', '-H', '127.0.0.1', '-p', WEB_PORT], {
    cwd: join(ROOT, 'apps', 'web'),
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.set('web', child);
  const prefix = cyan('[web]   ');
  let announced = false;
  const onLine = (l) => {
    if (!announced && /ready|started server|Local:/i.test(l)) {
      announced = true;
      setTimeout(() => {
        say(bold(green(`Console ready → ${WEB_URL}`)));
        const link = loginUrl(mintLoginCode(), WEB_PORT);
        if (!args.has('--no-open')) openBrowser(link);
        else say(dim(`Login link (single use, 10 min): ${link}`));
        say(dim('Opened without being signed in? Run `npm run dashboard:login`.'));
      }, 500);
    }
    return l;
  };
  pipeLines(child.stdout, prefix, onLine);
  pipeLines(child.stderr, prefix, onLine);
  child.on('exit', (code) => {
    children.delete('web');
    if (shuttingDown) return;
    say(red(`Web console exited (${code}). Stopping.`));
    shutdown(1);
  });
}

function openBrowser(url) {
  const [cmd, a] = isWin ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  say('Stopping (the worker finishes its current item first)…');
  for (const [name, child] of children) {
    // On Windows, SIGINT isn't deliverable to a child process; kill() terminates it. The worker is
    // crash-safe (leases expire and work resumes), so this loses nothing.
    child.kill(isWin && name === 'web' ? undefined : 'SIGINT');
  }
  const deadline = Date.now() + 15_000;
  while (children.size > 0 && Date.now() < deadline) await sleep(200);
  for (const child of children.values()) child.kill('SIGKILL');
  say(`Stopped. Postgres is still running (your data). ${dim('`npm run stop` stops it.')}`);
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// ── main ────────────────────────────────────────────────────────────────────
try {
  say('Starting the career-ops agent…');
  await ensureDocker();
  await ensurePostgres();
  if (!args.has('--no-worker')) startWorker();
  if (!args.has('--no-web')) startWeb();
  say(dim('Press Ctrl+C to stop.'));
} catch (err) {
  say(red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}
