// Inbox scan: reads the candidate's whole Gmail inbox (IMAP, read-only) for mail about job applications, whoever sent
// the application (the agent or the candidate by hand), and sorts each one with plain rules: confirmation, rejection,
// interview, assessment or offer. No model is called, so it costs nothing and keeps running while the agent is paused.
// One INBOX_MAIL event is recorded per email (sender, subject, company, kind; never the body). The dashboard's Email
// tracker groups them by company. Security-code emails are never downloaded.
//
//   npm run mail:scan            scan once and print what was found
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { classifyInboxMail, companyKey, extractCompany, mayBeApplicationMail, type InboxCategory, type Outcome } from '@career-ops/core';
import { emitEvent, schema, type Db } from '@career-ops/db';
import { loadMailboxOpener, mimeTexts, type MailboxClient, type MailMessage } from './browser/mail.ts';
import { messageId } from './stages/mail-sync.ts';

const ACTOR = 'stage:inbox-scan' as const;
const LOOKBACK_DAYS = 60;
const MAX_ENVELOPES = 5000;
const DAY_MS = 86_400_000;
export const INBOX_SCAN_EVERY_MS = 2 * 60_000;
/** A scan that found nothing new is reported (MAIL_CHECKED) at most this often. */
const QUIET_REPORT_MS = 30 * 60_000;

const LABEL: Record<InboxCategory, string> = {
  confirmation: 'application received',
  rejection: 'rejection',
  interview: 'interview',
  assessment: 'assessment',
  offer: 'offer',
};
const OUTCOME_FOR: Partial<Record<InboxCategory, Outcome>> = { rejection: 'rejected', interview: 'interview', assessment: 'responded', offer: 'offer' };
const OUTCOME_RANK: Record<Outcome, number> = { none: 0, responded: 1, rejected: 2, interview: 3, offer: 4, withdrawn: 5 };

export interface InboxScanDeps {
  open?: (() => Promise<MailboxClient>) | null;
  now?: () => Date;
  /** Where the ids of mail that was looked at and found irrelevant are kept (so it is not downloaded again). */
  statePath?: string | null;
}

export interface InboxScanResult {
  skipped?: 'no_gmail' | 'unsupported';
  downloaded: number;
  recorded: number;
  byCategory: Partial<Record<InboxCategory, number>>;
}

function loadIgnored(path: string | null | undefined): Set<string> {
  if (!path || !existsSync(path)) return new Set();
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as { ignored?: unknown };
    return new Set(Array.isArray(j.ignored) ? j.ignored.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveIgnored(path: string | null | undefined, ignored: Set<string>): void {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ignored: [...ignored].slice(-8000) }), 'utf8');
}

export const plainText = (source: string): string =>
  mimeTexts(source)
    .join('\n')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 6000);

/** Same employer: equal keys, or one is the other plus more words ("11x" / "11x ai"). */
const sameCompany = (a: string, b: string): boolean => !!a && !!b && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));

let lastQuietReport = 0;

export async function scanInbox(db: Db, deps: InboxScanDeps = {}): Promise<InboxScanResult> {
  const open = deps.open === undefined ? loadMailboxOpener() : deps.open;
  if (!open) return { skipped: 'no_gmail', downloaded: 0, recorded: 0, byCategory: {} };
  const now = (deps.now ?? (() => new Date()))();

  const seenRows = await db
    .select({ id: schema.agentEvents.idempotencyKey })
    .from(schema.agentEvents)
    .where(and(eq(schema.agentEvents.action, 'INBOX_MAIL'), sql`${schema.agentEvents.ts} > now() - interval '180 days'`));
  const seen = new Set(seenRows.map((r) => r.id).filter((x): x is string => !!x));
  const ignored = loadIgnored(deps.statePath);

  let client: MailboxClient | null = null;
  let msgs: MailMessage[] = [];
  try {
    client = await open();
    if (!client.fetchUnseen) return { skipped: 'unsupported', downloaded: 0, recorded: 0, byCategory: {} };
    msgs = await client.fetchUnseen(new Date(now.getTime() - LOOKBACK_DAYS * DAY_MS), MAX_ENVELOPES, (h) => !h.messageId || seen.has(h.messageId) || ignored.has(h.messageId) || !mayBeApplicationMail(h));
  } finally {
    await client?.close().catch(() => undefined);
  }

  // Applications the agent sent: mail from the same employer is attached to them and moves their outcome.
  const apps = await db
    .select({ id: schema.applications.id, outcome: schema.applications.outcome, updatedAt: schema.applications.updatedAt, jobId: schema.jobs.id, company: schema.jobs.company, title: schema.jobs.title })
    .from(schema.applications)
    .innerJoin(schema.jobs, eq(schema.jobs.id, schema.applications.jobId))
    .where(inArray(schema.applications.status, ['SUBMITTED', 'SUBMISSION_UNCONFIRMED', 'BLOCKED_CAPTCHA', 'AWAITING_VERIFICATION', 'VERIFICATION_EXPIRED']));

  const byCategory: Partial<Record<InboxCategory, number>> = {};
  let recorded = 0;
  for (const m of msgs.sort((a, b) => a.date.getTime() - b.date.getTime())) {
    const id = messageId(m);
    if (seen.has(id)) continue;
    const text = plainText(m.source);
    const category = classifyInboxMail({ from: m.from, subject: m.subject, text });
    const named = category ? extractCompany({ from: m.from, subject: m.subject, text }) : null;
    if (!category || !named) {
      ignored.add(id);
      continue;
    }
    const key = companyKey(named);
    const hay = ` ${companyKey(`${m.subject} ${text}`)} `;
    const app = apps
      .filter((a) => sameCompany(companyKey(a.company), key))
      .sort((a, b) => Number(hay.includes(` ${companyKey(b.title.replace(/\[[^\]]*\]/g, ' '))} `)) - Number(hay.includes(` ${companyKey(a.title.replace(/\[[^\]]*\]/g, ' '))} `)) || b.updatedAt.getTime() - a.updatedAt.getTime())[0];
    const company = app?.company ?? named;
    const inserted = await emitEvent(db, {
      jobId: app?.jobId,
      applicationId: app?.id,
      actor: ACTOR,
      action: 'INBOX_MAIL',
      result: 'ok',
      summary: `${company}: ${LABEL[category]} email`,
      evidence: { messageId: id, category, company, companyKey: companyKey(company), from: m.from, subject: m.subject, receivedAt: m.date.toISOString() },
      idempotencyKey: id,
    });
    seen.add(id);
    if (inserted === null) continue;
    recorded++;
    byCategory[category] = (byCategory[category] ?? 0) + 1;
    const next = OUTCOME_FOR[category];
    if (app && next && OUTCOME_RANK[next] > OUTCOME_RANK[app.outcome as Outcome]) {
      await db.update(schema.applications).set({ outcome: next, updatedAt: new Date() }).where(eq(schema.applications.id, app.id));
      app.outcome = next;
    }
  }
  saveIgnored(deps.statePath, ignored);

  if (recorded > 0 || Date.now() - lastQuietReport > QUIET_REPORT_MS) {
    lastQuietReport = Date.now();
    await emitEvent(db, {
      actor: ACTOR,
      action: 'MAIL_CHECKED',
      result: 'ok',
      summary: recorded ? `Checked Gmail: ${recorded} new job email${recorded === 1 ? '' : 's'}` : 'Checked Gmail: no new job emails',
      evidence: { downloaded: msgs.length, recorded, byCategory },
    });
  }
  return { downloaded: msgs.length, recorded, byCategory };
}

/** Scans every 2 minutes until `signal` aborts. Independent of the scheduler, so it also runs while paused. */
export async function inboxScanLoop(db: Db, opts: { signal: AbortSignal; rootDir: string; log: (msg: string, fields?: Record<string, unknown>) => void }): Promise<void> {
  const statePath = join(opts.rootDir, 'data', 'inbox-scan.json');
  if (!loadMailboxOpener()) return opts.log('inbox scan off: GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD are not set');
  while (!opts.signal.aborted) {
    try {
      const r = await scanInbox(db, { statePath });
      if (r.recorded > 0) opts.log('inbox scan', { ...r });
    } catch (err) {
      opts.log('inbox scan failed', { error: err instanceof Error ? err.message : String(err) });
    }
    await new Promise<void>((done) => {
      const t = setTimeout(done, INBOX_SCAN_EVERY_MS);
      opts.signal.addEventListener('abort', () => (clearTimeout(t), done()), { once: true });
    });
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { createDb } = await import('@career-ops/db');
  const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  const db = createDb(process.env.DATABASE_URL ?? 'postgres://careerops:careerops@localhost:5432/careerops');
  try {
    console.log(JSON.stringify(await scanInbox(db, { statePath: join(rootDir, 'data', 'inbox-scan.json') }), null, 2));
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
  }
}
