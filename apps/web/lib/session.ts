// Dashboard access control (pure, no Next imports, unit-testable).
// The dashboard approves irreversible real-world actions, so it is locked behind:
//   1. a Host/Origin allowlist (defeats DNS rebinding and cross-site requests), and
//   2. a per-install session cookie derived from DASHBOARD_TOKEN (the token itself never reaches the browser).
// The cookie is obtained once through a single-use login code minted by `npm start` / `npm run dashboard:login`.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SESSION_COOKIE = 'co_session';
export const SESSION_LABEL = 'career-ops-dashboard-session-v1';
export const LOGIN_TTL_MS = 10 * 60 * 1000;

const safeEq = (a: string, b: string): boolean => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

/** Hosts (with port) the dashboard may be reached on. */
export function allowedHosts(port: string | number = process.env.WEB_PORT || 3000): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
}

export function isAllowedHost(host: string | null | undefined, port?: string | number): boolean {
  return !!host && allowedHosts(port).includes(host.toLowerCase());
}

/** Origin header (a full origin, e.g. http://127.0.0.1:3000) must have an allowlisted host. */
export function isAllowedOrigin(origin: string | null | undefined, port?: string | number): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && isAllowedHost(u.host, port);
  } catch {
    return false;
  }
}

export type GuardInput = { method: string; host: string | null; origin: string | null; secFetchSite: string | null };
/** Returns null when the request passes the network-level guard, else a rejection reason. */
export function guardRequest(r: GuardInput, port?: string | number): string | null {
  if (!isAllowedHost(r.host, port)) return 'bad host';
  const m = r.method.toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') {
    if (!isAllowedOrigin(r.origin, port)) return 'bad origin';
    if (r.secFetchSite && r.secFetchSite !== 'same-origin' && r.secFetchSite !== 'none') return 'cross-site request';
  }
  return null;
}

let envLoaded = false;
/** DASHBOARD_TOKEN, falling back to the repo-root .env (Next only loads apps/web/.env). Fails closed when absent. */
export function dashboardToken(): string | null {
  if (!process.env.DASHBOARD_TOKEN && !envLoaded) {
    envLoaded = true;
    for (const p of ['../../.env', '.env']) {
      try {
        if (existsSync(p)) process.loadEnvFile(p);
      } catch {
        /* ignore */
      }
    }
  }
  const t = process.env.DASHBOARD_TOKEN;
  return t && t.length >= 32 ? t : null;
}

export function sessionValue(token: string): string {
  return createHmac('sha256', token).update(SESSION_LABEL).digest('hex');
}

export function verifySession(cookieValue: string | null | undefined, token: string | null = dashboardToken()): boolean {
  if (!cookieValue || !token) return false;
  return safeEq(cookieValue, sessionValue(token));
}

// ── one-time login code ─────────────────────────────────────────────────────
export function loginFilePath(): string {
  return process.env.DASHBOARD_LOGIN_FILE || join(tmpdir(), 'career-ops-dashboard-login.json');
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Mint a new single-use code (replaces any previous one). Only its hash is stored. */
export function mintLoginCode(file = loginFilePath(), now = Date.now()): string {
  const code = randomBytes(24).toString('hex');
  writeFileSync(file, JSON.stringify({ hash: sha(code), exp: now + LOGIN_TTL_MS }), { encoding: 'utf8', mode: 0o600 });
  return code;
}

/** Verify + consume. A wrong guess does not burn the real code; an expired record is deleted. */
export function consumeLoginCode(code: string | null | undefined, file = loginFilePath(), now = Date.now()): boolean {
  if (!code || code.length > 256) return false;
  let rec: { hash?: string; exp?: number };
  try {
    rec = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (typeof rec.hash !== 'string' || typeof rec.exp !== 'number') return false;
  if (now > rec.exp) {
    try {
      rmSync(file);
    } catch {
      /* ignore */
    }
    return false;
  }
  if (!safeEq(sha(code), rec.hash)) return false;
  try {
    rmSync(file);
  } catch {
    /* ignore */
  }
  return true;
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${sessionValue(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${60 * 60 * 24 * 30}`;
}

export function parseCookie(header: string | null | undefined, name = SESSION_COOKIE): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
