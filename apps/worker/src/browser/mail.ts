// Optional mailbox access for the Workday "verify your account" / "reset your password" e-mails, employer replies and
// recruiter mail. Gmail over IMAP with an app password (GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD in .env; library:
// imapflow). INBOX is opened read-only (IMAP EXAMINE) and messages are fetched with BODY.PEEK: nothing is flagged,
// moved or deleted. The one write is `saveDraft`, which only adds a new message to the Drafts folder (a reply the
// candidate reviews and sends). Mail bodies are never logged or stored.
import { isWorkdayHost, type MailReader, type VerificationQuery } from '@career-ops/apply';

export interface MailMessage {
  from: string;
  subject: string;
  date: Date;
  /** Raw RFC 822 source. */
  source: string;
}

export type MailHeader = Pick<MailMessage, 'from' | 'subject' | 'date'>;

/** One open mailbox connection. */
export interface MailboxClient {
  /** INBOX messages received at/after `since` whose sender contains `fromContains` (case-insensitive). */
  fetchSince(since: Date, fromContains: string): Promise<MailMessage[]>;
  /** Every INBOX message received at/after `since` (newest `max`). Optional: test fakes may omit it. */
  fetchRecent?(since: Date, max: number): Promise<MailMessage[]>;
  /** Sender, subject and date only for INBOX messages at/after `since` (newest `max`); the body is never downloaded. */
  fetchHeaders?(since: Date, max: number): Promise<MailHeader[]>;
  /**
   * Like `fetchRecent`, but reads the envelopes first and downloads only the messages `skip` does not reject (judged
   * from Message-ID, sender and subject), so handled or irrelevant mail is never downloaded.
   */
  fetchUnseen?(since: Date, max: number, skip: (h: MailHeader & { messageId: string }) => boolean): Promise<MailMessage[]>;
  /** Add a complete RFC 822 message to the Drafts folder (flagged \Draft). Optional: test fakes may omit it. */
  saveDraft?(raw: Buffer): Promise<void>;
  close(): Promise<void>;
}

export interface MailReaderOptions {
  open: () => Promise<MailboxClient>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Wait between mailbox polls while no mail has arrived. */
  pollMs?: number;
}

// ── parsing ─────────────────────────────────────────────────────────────────

function decodeQuotedPrintable(s: string): string {
  const joined = s.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i]!;
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of Buffer.from(c, 'utf-8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf-8');
}

function decodePart(headers: string, body: string): string {
  const cte = /content-transfer-encoding:\s*([^\s;]+)/i.exec(headers)?.[1]?.toLowerCase();
  if (cte === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf-8');
  if (cte === 'quoted-printable') return decodeQuotedPrintable(body);
  return body;
}

/** Decoded text of every MIME part (flat split on boundaries is enough for the plain transactional mail we read). */
export function mimeTexts(source: string): string[] {
  const norm = source.replace(/\r\n/g, '\n');
  const split = (headers: string, body: string): string[] => {
    const boundary = /boundary="?([^"\n;]+)"?/i.exec(headers)?.[1];
    if (!boundary) {
      // Text parts only: an inline logo or PDF decodes to binary (NUL bytes), which Postgres refuses in jsonb/text.
      const type = /content-type:\s*([^\s;]+)/i.exec(headers)?.[1]?.toLowerCase();
      if (type && !type.startsWith('text/')) return [];
      return [decodePart(headers, body).replace(/\u0000/g, '')];
    }
    const parts = body.split(`--${boundary}`).slice(1);
    const out: string[] = [];
    for (const p of parts) {
      if (p.startsWith('--')) break;
      const at = p.indexOf('\n\n');
      if (at < 0) continue;
      out.push(...split(p.slice(0, at), p.slice(at + 2)));
    }
    return out;
  };
  const at = norm.indexOf('\n\n');
  if (at < 0) return [norm];
  return split(norm.slice(0, at), norm.slice(at + 2));
}

const decodeEntities = (s: string): string => s.replace(/&amp;/gi, '&').replace(/&#x3d;/gi, '=').replace(/&#61;/g, '=').replace(/&quot;/gi, '"').replace(/&#x2f;/gi, '/');

export function extractUrls(source: string): string[] {
  const text = decodeEntities(mimeTexts(source).join('\n'));
  const found = text.match(/https?:\/\/[^\s"'<>\\)\]]+/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of found) {
    const u = raw.replace(/[.,;:!?]+$/, '');
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

const ONLY_WORKDAY = (u: string): boolean => {
  try {
    const h = new URL(u).host;
    return isWorkdayHost(h) || /(^|\.)myworkday\.com$/i.test(h);
  } catch {
    return false;
  }
};
const NOISE = /unsubscribe|privacy|terms|logo|\.png|\.jpg|\.gif|\.css/i;

/** The sender is Workday itself, or the tenant (`acme` for acme.wd3.myworkdayjobs.com). */
export function senderOk(from: string, host: string): boolean {
  const f = from.toLowerCase();
  const tenant = host.split('.')[0]!.toLowerCase();
  return /@([a-z0-9-]+\.)*myworkday(jobs)?\.com\b/.test(f) || /@([a-z0-9-]+\.)*workday\.com\b/.test(f) || (tenant.length >= 3 && f.includes(tenant));
}

/** The one link in `m` that completes `purpose`, or null. */
export function pickLink(m: MailMessage, q: Pick<VerificationQuery, 'host' | 'purpose'>): string | null {
  if (!senderOk(m.from, q.host)) return null;
  const urls = extractUrls(m.source).filter((u) => ONLY_WORKDAY(u) && !NOISE.test(u));
  if (urls.length === 0) return null;
  const want = q.purpose === 'verify' ? /verif|activat|confirm/i : /reset|password|forgot/i;
  const byUrl = urls.find((u) => want.test(u));
  if (byUrl) return byUrl;
  // The link itself says nothing: accept the first Workday link only when the mail's own subject says what it is for.
  return want.test(m.subject) ? urls[0]! : null;
}

// ── reader ──────────────────────────────────────────────────────────────────

export function createMailReader(opts: MailReaderOptions): MailReader {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => new Date());
  const pollMs = opts.pollMs ?? 10_000;
  return {
    async findLink(q: VerificationQuery): Promise<string | null> {
      const deadline = now().getTime() + q.timeoutMs;
      for (;;) {
        let client: MailboxClient | null = null;
        try {
          client = await opts.open();
          const msgs = (await client.fetchSince(q.since, 'workday')).filter((m) => m.date.getTime() >= q.since.getTime()).sort((a, b) => b.date.getTime() - a.date.getTime());
          for (const m of msgs) {
            const link = pickLink(m, q);
            if (link) return link;
          }
        } catch {
          // A flaky connection is a reason to try again until the deadline, not to fail the application.
        } finally {
          await client?.close().catch(() => undefined);
        }
        if (now().getTime() + pollMs > deadline) return null;
        await sleep(pollMs);
      }
    },
  };
}

// ── Gmail (IMAP + app password) ─────────────────────────────────────────────

export interface GmailOptions {
  user: string;
  appPassword: string;
  host?: string;
  port?: number;
}

export function gmailMailboxOpener(o: GmailOptions): () => Promise<MailboxClient> {
  return async () => {
    const { ImapFlow } = await import('imapflow');
    const client = new ImapFlow({ host: o.host ?? 'imap.gmail.com', port: o.port ?? 993, secure: true, auth: { user: o.user, pass: o.appPassword }, logger: false });
    // A dropped connection (ECONNRESET, DNS loss after sleep) is emitted as 'error'; without a listener Node kills
    // the whole worker. The pending command still rejects, so the caller's try/catch reports the failure.
    client.on('error', () => {});
    await client.connect();
    return {
      async fetchSince(since, fromContains) {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true });
        try {
          const uids = await client.search({ since, from: fromContains }, { uid: true });
          if (!uids || uids.length === 0) return [];
          const out: MailMessage[] = [];
          for (const uid of uids.slice(-25)) {
            const msg = await client.fetchOne(String(uid), { envelope: true, internalDate: true, source: true }, { uid: true });
            if (!msg || !msg.source) continue;
            const from = msg.envelope?.from?.map((a) => a.address ?? '').join(', ') ?? '';
            out.push({ from, subject: msg.envelope?.subject ?? '', date: new Date(msg.internalDate ?? msg.envelope?.date ?? 0), source: msg.source.toString('utf-8') });
          }
          return out;
        } finally {
          lock.release();
        }
      },
      async fetchRecent(since, max) {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true });
        try {
          const uids = await client.search({ since }, { uid: true });
          if (!uids || uids.length === 0) return [];
          const out: MailMessage[] = [];
          for (const uid of uids.slice(-max)) {
            const msg = await client.fetchOne(String(uid), { envelope: true, internalDate: true, source: true }, { uid: true });
            if (!msg || !msg.source) continue;
            const from = msg.envelope?.from?.map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ') ?? '';
            out.push({ from, subject: msg.envelope?.subject ?? '', date: new Date(msg.internalDate ?? msg.envelope?.date ?? 0), source: msg.source.toString('utf-8') });
          }
          return out;
        } finally {
          lock.release();
        }
      },
      async fetchHeaders(since, max) {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true });
        try {
          const uids = await client.search({ since }, { uid: true });
          if (!uids || uids.length === 0) return [];
          const out: MailHeader[] = [];
          for (const uid of uids.slice(-max)) {
            const msg = await client.fetchOne(String(uid), { envelope: true, internalDate: true }, { uid: true });
            if (!msg) continue;
            const from = msg.envelope?.from?.map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ') ?? '';
            out.push({ from, subject: msg.envelope?.subject ?? '', date: new Date(msg.internalDate ?? msg.envelope?.date ?? 0) });
          }
          return out;
        } finally {
          lock.release();
        }
      },
      async fetchUnseen(since, max, skip) {
        const lock = await client.getMailboxLock('INBOX', { readOnly: true });
        try {
          const uids = await client.search({ since }, { uid: true });
          if (!uids || uids.length === 0) return [];
          const wanted: number[] = [];
          for await (const env of client.fetch(uids.slice(-max), { uid: true, envelope: true }, { uid: true })) {
            const e = env.envelope;
            const from = e?.from?.map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ') ?? '';
            if (!skip({ messageId: e?.messageId ?? '', from, subject: e?.subject ?? '', date: new Date(e?.date ?? 0) })) wanted.push(env.uid);
          }
          const out: MailMessage[] = [];
          for (const uid of wanted) {
            const msg = await client.fetchOne(String(uid), { envelope: true, internalDate: true, source: true }, { uid: true });
            if (!msg || !msg.source) continue;
            const from = msg.envelope?.from?.map((a) => `${a.name ?? ''} <${a.address ?? ''}>`).join(', ') ?? '';
            out.push({ from, subject: msg.envelope?.subject ?? '', date: new Date(msg.internalDate ?? msg.envelope?.date ?? 0), source: msg.source.toString('utf-8') });
          }
          return out;
        } finally {
          lock.release();
        }
      },
      async saveDraft(raw) {
        // The Drafts folder by its special-use flag ("[Gmail]/Drafts" in English, translated otherwise).
        const boxes = await client.list();
        const drafts = boxes.find((b) => b.specialUse === '\\Drafts')?.path ?? '[Gmail]/Drafts';
        await client.append(drafts, raw, ['\\Draft', '\\Seen']);
      },
      async close() {
        await client.logout().catch(() => undefined);
      },
    };
  };
}

/** The Gmail reader from .env, or null when GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD are not both set. */
export function loadMailReader(env: NodeJS.ProcessEnv = process.env): MailReader | null {
  const user = env.GMAIL_IMAP_USER?.trim();
  const appPassword = env.GMAIL_IMAP_APP_PASSWORD?.replace(/\s+/g, '');
  if (!user || !appPassword) return null;
  return createMailReader({ open: gmailMailboxOpener({ user, appPassword }) });
}

/** The Gmail mailbox opener from .env, or null when GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD are not both set. */
export function loadMailboxOpener(env: NodeJS.ProcessEnv = process.env): (() => Promise<MailboxClient>) | null {
  const user = env.GMAIL_IMAP_USER?.trim();
  const appPassword = env.GMAIL_IMAP_APP_PASSWORD?.replace(/\s+/g, '');
  if (!user || !appPassword) return null;
  return gmailMailboxOpener({ user, appPassword });
}
