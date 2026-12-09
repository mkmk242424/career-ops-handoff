import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredentialKeyError, createCredentialStore, loadCredentialStore } from '../src/browser/credentials.ts';
import { createMailReader, extractUrls, loadMailReader, pickLink, senderOk, type MailMessage, type MailboxClient } from '../src/browser/mail.ts';

const KEY = 'k'.repeat(40);
const HOST = 'acme.wd3.myworkdayjobs.com';
const cred = (over = {}) => ({ host: HOST, email: 'a@example.com', password: 'S3cret#Pass-word!9', createdAt: '2026-10-07T00:00:00Z', verified: false, ...over });
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'creds-')), 'data', 'credentials', 'workday.json');

describe('credential store', () => {
  it('round-trips and never writes the password in clear', () => {
    const file = tmpFile();
    const s = createCredentialStore({ file, key: KEY });
    s.put(cred());
    expect(s.get(HOST)).toEqual(cred());
    const raw = readFileSync(file, 'utf-8');
    expect(raw).not.toContain('S3cret');
    expect(raw).toContain('a@example.com');
    s.put(cred({ verified: true, password: 'Other#Pass-word!7' }));
    expect(s.get(HOST)).toMatchObject({ verified: true, password: 'Other#Pass-word!7' });
    expect(s.get('other.wd1.myworkdayjobs.com')).toBeNull();
    s.remove(HOST);
    expect(s.get(HOST)).toBeNull();
  });

  it('a wrong key fails loudly (never "no credential")', () => {
    const file = tmpFile();
    createCredentialStore({ file, key: KEY }).put(cred());
    const err = (() => {
      try {
        createCredentialStore({ file, key: 'z'.repeat(40) }).get(HOST);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(CredentialKeyError);
    expect(String((err as Error).message)).not.toContain('S3cret');
  });

  it('entries cannot be swapped between hosts or tampered with', () => {
    const file = tmpFile();
    const s = createCredentialStore({ file, key: KEY });
    s.put(cred());
    const f = JSON.parse(readFileSync(file, 'utf-8'));
    f.entries['evil.wd1.myworkdayjobs.com'] = f.entries[HOST];
    writeFileSync(file, JSON.stringify(f));
    expect(() => s.get('evil.wd1.myworkdayjobs.com')).toThrow(CredentialKeyError);
    f.entries[HOST].email = 'b@example.com';
    writeFileSync(file, JSON.stringify(f));
    expect(() => s.get(HOST)).toThrow(CredentialKeyError);
  });

  it('rejects a short key; loadCredentialStore is null without CREDENTIALS_KEY', () => {
    expect(() => createCredentialStore({ file: tmpFile(), key: 'short' })).toThrow(/at least 32/);
    expect(loadCredentialStore('/nowhere', {})).toBeNull();
    expect(loadCredentialStore(mkdtempSync(join(tmpdir(), 'creds-')), { CREDENTIALS_KEY: KEY })).not.toBeNull();
  });
});

const msg = (over: Partial<MailMessage> = {}): MailMessage => ({
  from: 'Workday <noreply@myworkday.com>',
  subject: 'Verify your account',
  date: new Date('2026-10-07T12:00:00Z'),
  source: ['From: noreply@myworkday.com', 'Content-Type: text/html', 'Content-Transfer-Encoding: quoted-printable', '', '<a href=3D"https://acme.wd3.myworkdayjobs.com/en-US/x/verify?t=3Dabc=', '123&amp;e=3D1">go</a> <a href=3D"https://acme.wd3.myworkdayjobs.com/unsubscribe">u</a>'].join('\r\n'),
  ...over,
});

describe('mail reader (fake mailbox)', () => {
  it('decodes quoted-printable / base64 / multipart bodies and picks the verify link', () => {
    expect(extractUrls(msg().source)[0]).toBe('https://acme.wd3.myworkdayjobs.com/en-US/x/verify?t=abc123&e=1');
    const b64 = Buffer.from('<a href="https://acme.wd3.myworkdayjobs.com/verify?z=1">x</a>').toString('base64');
    const multi = ['Content-Type: multipart/alternative; boundary="B"', '', '--B', 'Content-Type: text/html', 'Content-Transfer-Encoding: base64', '', b64, '--B--'].join('\n');
    expect(extractUrls(multi)).toEqual(['https://acme.wd3.myworkdayjobs.com/verify?z=1']);
    expect(pickLink(msg(), { host: HOST, purpose: 'verify' })).toBe('https://acme.wd3.myworkdayjobs.com/en-US/x/verify?t=abc123&e=1');
    expect(pickLink(msg(), { host: HOST, purpose: 'reset' })).toBeNull();
  });

  it('ignores other senders and non-Workday links', () => {
    expect(senderOk('x@evil.example', HOST)).toBe(false);
    expect(pickLink(msg({ from: 'x@evil.example' }), { host: HOST, purpose: 'verify' })).toBeNull();
    expect(pickLink(msg({ source: 'Content-Type: text/plain\n\nhttps://evil.example/verify?x=1' }), { host: HOST, purpose: 'verify' })).toBeNull();
  });

  const client = (batches: MailMessage[][], seen: Array<{ since: Date; from: string }> = []): (() => Promise<MailboxClient>) => {
    let i = 0;
    return async () => ({
      async fetchSince(since, from) {
        seen.push({ since, from });
        return batches[Math.min(i++, batches.length - 1)]!;
      },
      async close() {},
    });
  };

  it('polls until the mail arrives, only counts mail after `since`, and times out with null', async () => {
    let t = 0;
    const base = { sleep: async (ms: number) => void (t += ms), now: () => new Date(t), pollMs: 1000 };
    const seen: Array<{ since: Date; from: string }> = [];
    const q = { host: HOST, email: 'a@example.com', since: new Date('2026-10-07T11:00:00Z'), timeoutMs: 5000, purpose: 'verify' as const };
    const r = createMailReader({ ...base, open: client([[], [], [msg()]], seen) });
    expect(await r.findLink(q)).toContain('/verify?');
    expect(seen).toHaveLength(3);
    expect(seen[0]!.from).toBe('workday');
    t = 0;
    const old = createMailReader({ ...base, open: client([[msg({ date: new Date('2026-10-07T10:00:00Z') })]]) });
    expect(await old.findLink(q)).toBeNull();
    expect(t).toBeGreaterThanOrEqual(4000);
  });

  it('survives a failing connection and is null without Gmail settings', async () => {
    let t = 0;
    const r = createMailReader({ open: async () => { throw new Error('boom'); }, sleep: async (ms) => void (t += ms), now: () => new Date(t), pollMs: 1000 });
    expect(await r.findLink({ host: HOST, email: 'a', since: new Date(0), timeoutMs: 3000, purpose: 'verify' })).toBeNull();
    expect(loadMailReader({})).toBeNull();
    expect(loadMailReader({ GMAIL_IMAP_USER: 'u@gmail.com' })).toBeNull();
    expect(loadMailReader({ GMAIL_IMAP_USER: 'u@gmail.com', GMAIL_IMAP_APP_PASSWORD: 'abcd efgh ijkl mnop' })).not.toBeNull();
  });
});
