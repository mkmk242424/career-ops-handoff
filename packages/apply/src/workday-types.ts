import { randomInt } from 'node:crypto';

// Shared contracts of the Workday adapter: credential store + mail reader interfaces (the worker supplies real
// implementations), the errors the worker turns into human tasks / deferrals, host matching, password generation.

// ── hosts ───────────────────────────────────────────────────────────────────

/** `<tenant>.wd1.myworkdayjobs.com`, `<tenant>.wd5.myworkdayjobs.com`, `<tenant>.myworkdaysite.com`, `wd3.myworkdaysite.com` ... */
const HOST_RE = /^(?:[a-z0-9-]+\.)+(?:myworkdayjobs|myworkdaysite)\.com$/i;

export function isWorkdayHost(host: string): boolean {
  return HOST_RE.test(host);
}

export function isWorkdayUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && isWorkdayHost(u.host);
  } catch {
    return false;
  }
}

/** Tenant label of a host (`rbc.wd3.myworkdayjobs.com` -> `rbc`; `wd3.myworkdaysite.com/recruiting/rbc/...` -> the path segment). */
export function tenantOf(url: string): string {
  try {
    const u = new URL(url);
    const first = u.host.split('.')[0]!.toLowerCase();
    if (/^wd\d+$/.test(first)) {
      const seg = u.pathname.split('/').filter(Boolean);
      const i = seg.findIndex((s) => s.toLowerCase() === 'recruiting');
      if (i >= 0 && seg[i + 1]) return seg[i + 1]!.toLowerCase();
    }
    return first;
  } catch {
    return 'workday';
  }
}

/** Requisition id of a job URL (`.../Software-Engineer_R-1001` -> `R-1001`), or null. */
export function requisitionOf(url: string): string | null {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    const m = /_([A-Za-z0-9-]+)$/.exec(decodeURIComponent(last));
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

// ── credentials ─────────────────────────────────────────────────────────────

export interface WorkdayCredential {
  /** Tenant host the account lives on (keys the store). */
  host: string;
  email: string;
  password: string;
  createdAt: string;
  /** false until a sign-in succeeded (or the verification link was followed). */
  verified: boolean;
}

/** Local, encrypted-at-rest store of per-tenant accounts. Implementations must never log or expose passwords. */
export interface CredentialStore {
  get(host: string): WorkdayCredential | null;
  put(cred: WorkdayCredential): void;
  remove(host: string): void;
}

export interface VerificationQuery {
  host: string;
  email: string;
  /** Only mail received at/after this instant counts. */
  since: Date;
  timeoutMs: number;
  /** What the mail is for. */
  purpose: 'verify' | 'reset';
}

/** Read-only mailbox access. Never deletes or modifies mail. */
export interface MailReader {
  /** The first verification / reset link found, or null when none arrived in time. */
  findLink(q: VerificationQuery): Promise<string | null>;
}

// ── errors ──────────────────────────────────────────────────────────────────

/** The tenant account exists but its e-mail address is not verified yet. The worker opens ONE human task and defers. */
export class WorkdayVerificationPending extends Error {
  readonly host: string;
  constructor(host: string, detail = 'the tenant account is not verified yet') {
    super(`Workday ${host}: ${detail}`);
    this.name = 'WorkdayVerificationPending';
    this.host = host;
  }
}

/** The account cannot be used and the agent cannot fix it (exists with an unknown password, wrong stored password, ...). */
export class WorkdayAccountError extends Error {
  readonly host: string;
  readonly reason: 'exists-no-password' | 'bad-credentials' | 'no-email' | 'create-failed';
  constructor(host: string, reason: WorkdayAccountError['reason'], detail: string) {
    super(`Workday ${host}: ${detail}`);
    this.name = 'WorkdayAccountError';
    this.host = host;
    this.reason = reason;
  }
}

// ── password ────────────────────────────────────────────────────────────────

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
const SPECIAL = '!@#$%^&*-_=+';

/** 20 chars: at least 2 each of upper, lower, digit, special (accepted by Workday's default password rules). */
export function generatePassword(length = 20, pick: (max: number) => number = (m) => randomInt(m)): string {
  const chars: string[] = [];
  const take = (set: string, n: number) => {
    for (let i = 0; i < n; i++) chars.push(set[pick(set.length)]!);
  };
  take(UPPER, 3);
  take(LOWER, 3);
  take(DIGIT, 3);
  take(SPECIAL, 3);
  const all = UPPER + LOWER + DIGIT + SPECIAL;
  while (chars.length < length) chars.push(all[pick(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  // Some tenants refuse a leading special character.
  if (SPECIAL.includes(chars[0]!)) {
    const k = chars.findIndex((c) => !SPECIAL.includes(c));
    [chars[0], chars[k]] = [chars[k]!, chars[0]!];
  }
  return chars.join('');
}

export function passwordMeetsRules(p: string): boolean {
  return p.length >= 12 && /[A-Z]/.test(p) && /[a-z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p);
}
