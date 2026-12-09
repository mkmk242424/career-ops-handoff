import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { defaultSettings } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, createMockProvider } from '@career-ops/llm';
import type { MailboxClient, MailMessage } from '../src/browser/mail.ts';
import { createMailSyncStage, matchApplication } from '../src/stages/mail-sync.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
}, 60_000);
afterAll(async () => close());

const NOW = new Date('2026-10-09T12:00:00Z');
const mail = (id: string, from: string, subject: string, body: string): MailMessage => ({
  from,
  subject,
  date: new Date('2026-10-09T10:00:00Z'),
  source: `Message-ID: <${id}@mail>\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\n${body}`,
});

function inbox(msgs: MailMessage[]): () => Promise<MailboxClient> {
  return async () => ({ fetchSince: async () => [], fetchRecent: async () => msgs, close: async () => undefined });
}

describe('mail sync', () => {
  it('matches the company named in the mail, newest application first', () => {
    const apps = [
      { company: 'Acme Labs Inc.', submittedAt: new Date('2026-10-01') },
      { company: 'Beta', submittedAt: new Date('2026-10-02') },
    ];
    expect(matchApplication({ from: 'no-reply@greenhouse.io', subject: 'Thank you for applying to Acme Labs', text: '' }, apps)?.company).toBe('Acme Labs Inc.');
    expect(matchApplication({ from: 'news@site.com', subject: 'Weekly digest', text: 'alphabet soup' }, apps)).toBeUndefined();
  });

  it('confirms an unconfirmed submission, records an interview, skips codes and unrelated mail, never re-classifies', async () => {
    const job = await insertJob(db, { company: 'Acme Labs' });
    const [app] = await db.insert(schema.applications).values({ jobId: job.id, ats: 'greenhouse', status: 'SUBMISSION_UNCONFIRMED' }).returning();
    const msgs = [
      mail('a1', 'Acme Labs <no-reply@greenhouse.io>', 'Thank you for applying to Acme Labs', 'We received your application for AI Engineer.'),
      mail('a2', 'Jane Recruiter <jane@acmelabs.com>', 'Interview: AI Engineer at Acme Labs', 'Can you pick a time for a 30 minute call?'),
      mail('a3', 'Greenhouse <no-reply@greenhouse.io>', 'Security code for your Acme Labs application', 'Your verification code is ABCD1234.'),
      mail('a4', 'Newsletter <news@example.com>', 'Top 10 AI tools', 'Nothing about any application.'),
    ];
    const provider = createMockProvider({
      'mail-classify': (req) =>
        req.user.includes('Interview:')
          ? { category: 'interview', summary: 'Recruiter asks to schedule a 30 minute call.', action: 'Pick a time for the call' }
          : { category: 'confirmation', summary: 'Application received.', action: null },
    });
    const settings = { ...defaultSettings(), stages: { ...defaultSettings().stages, applications: true } };
    const ctx = makeCtx(db, { settings, llm: createLlmClient({ db, provider, getSettings: () => settings, sleep: async () => {} }) });
    const stage = createMailSyncStage({ open: inbox(msgs), now: () => NOW });

    const r = await stage.tick(ctx);
    expect(r.counters).toMatchObject({ classified: 2 });
    expect(provider.calls).toHaveLength(2); // the code mail and the newsletter never reach the model
    const [after] = await db.select().from(schema.applications).where(eq(schema.applications.id, app!.id));
    expect(after!.status).toBe('SUBMITTED');
    expect(after!.outcome).toBe('interview');
    const tasks = await db.select().from(schema.humanTasks).where(and(eq(schema.humanTasks.applicationId, app!.id), eq(schema.humanTasks.type, 'EMPLOYER_REPLY')));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.question).toBe('Pick a time for the call');

    await stage.tick(ctx);
    expect(provider.calls).toHaveLength(2); // already classified
  });

  it('downloads only unseen mail, looks back to the oldest waiting application, and reports a check once', async () => {
    const job = await insertJob(db, { company: 'Borealis Robotics' });
    const [app] = await db
      .insert(schema.applications)
      .values({ jobId: job.id, ats: 'lever', status: 'SUBMITTED', createdAt: new Date('2026-09-09T12:00:00Z') })
      .returning();
    const msgs = [
      mail('b1', 'Borealis Robotics <jobs@borealis.example>', 'Update on your application to Borealis Robotics', 'We will not be moving forward.'),
      mail('b2', 'Newsletter <news@example.com>', 'Top 10 robots', 'Nothing about any application.'),
    ];
    const asked: Array<{ since: Date; skipped: string[] }> = [];
    const open = async (): Promise<MailboxClient> => ({
      fetchSince: async () => [],
      fetchRecent: async () => {
        throw new Error('fetchRecent must not be used when fetchUnseen exists');
      },
      fetchUnseen: async (since, _max, skip) => {
        const heads = msgs.map((m) => ({ messageId: /<[^>]+>/.exec(m.source)![0], from: m.from, subject: m.subject, date: m.date }));
        asked.push({ since, skipped: heads.filter(skip).map((h) => h.messageId) });
        return msgs.filter((_, i) => !skip(heads[i]!));
      },
      close: async () => undefined,
    });
    const provider = createMockProvider({ 'mail-classify': () => ({ category: 'rejection', summary: 'Not moving forward.', action: null }) });
    const settings = { ...defaultSettings(), stages: { ...defaultSettings().stages, applications: true } };
    const ctx = makeCtx(db, { settings, llm: createLlmClient({ db, provider, getSettings: () => settings, sleep: async () => {} }) });
    const stage = createMailSyncStage({ open, now: () => NOW });
    const checks = () => db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'MAIL_CHECKED'));
    const before = (await checks()).length;

    await stage.tick(ctx);
    expect(asked[0]!.since.toISOString()).toBe('2026-09-09T12:00:00.000Z'); // 30 days back, not the 4-day minimum
    expect(asked[0]!.skipped).toEqual(['<b2@mail>']); // the newsletter is never downloaded: no ATS, job subject or company
    const [after] = await db.select().from(schema.applications).where(eq(schema.applications.id, app!.id));
    expect(after!.outcome).toBe('rejected');
    expect(await checks()).toHaveLength(before + 1);

    await stage.tick(ctx);
    expect(asked[1]!.skipped).toEqual(['<b1@mail>', '<b2@mail>']); // classified mail is skipped too

    // Two applications at one company: the email goes to the one whose role it names, not simply the newest.
    const two = [
      { company: 'OpenLoop', title: 'Senior Software Engineer', submittedAt: new Date('2026-10-10T10:00:00Z') },
      { company: 'OpenLoop', title: 'Forward Deployed Engineer [REMOTE]', submittedAt: new Date('2026-10-10T09:00:00Z') },
    ];
    expect(matchApplication({ from: 'OpenLoop <jobs@openloop.example>', subject: 'Your application', text: 'Thanks for applying to Forward Deployed Engineer.' }, two)?.title).toMatch(/Forward/);
    expect(matchApplication({ from: 'OpenLoop <jobs@openloop.example>', subject: 'Your application', text: 'Thanks.' }, two)?.title).toMatch(/Senior/);
    expect(provider.calls).toHaveLength(1);
    expect(await checks()).toHaveLength(before + 1); // a quiet check is not reported again within the hour
  });

  it('does nothing without Gmail credentials', async () => {
    const stage = createMailSyncStage({ open: null });
    expect((await stage.tick(makeCtx(db))).counters).toEqual({ skipped_no_gmail: 1 });
  });
});

describe('header-only Gmail checks around the security code', () => {
  const h = (from: string, subject: string) => ({ from, subject, date: new Date('2026-10-08T19:05:00Z') });

  it('recognises a confirmation and a code email from sender + subject only', async () => {
    const { isConfirmationHeader, isVerificationHeader } = await import('../src/stages/mail-sync.ts');
    expect(isConfirmationHeader(h('GitLab <no-reply@us.greenhouse-mail.io>', 'Thank you for applying to GitLab'), 'GitLab')).toBe(true);
    expect(isConfirmationHeader(h('GitLab <no-reply@us.greenhouse-mail.io>', 'Thank you for applying to GitLab'), 'Stripe')).toBe(false);
    expect(isConfirmationHeader(h('Greenhouse <no-reply@greenhouse.io>', 'Security code for your application to GitLab'), 'GitLab')).toBe(false);
    expect(isVerificationHeader(h('Greenhouse <no-reply@greenhouse.io>', 'Security code for your application'), 'GitLab')).toBe(true);
    expect(isVerificationHeader(h('Newsletter <news@example.com>', 'Weekly digest'), 'GitLab')).toBe(false);
  });

  it('never downloads message bodies for these checks', async () => {
    const { confirmationEmailSince, verificationEmailSince } = await import('../src/stages/mail-sync.ts');
    let bodies = 0;
    const open = async () => ({
      fetchSince: async () => { bodies++; return []; },
      fetchRecent: async () => { bodies++; return []; },
      fetchHeaders: async () => [h('GitLab <no-reply@us.greenhouse-mail.io>', 'Thank you for applying to GitLab'), h('Greenhouse <no-reply@greenhouse.io>', 'Security code for your application to GitLab')],
      close: async () => undefined,
    });
    const since = new Date('2026-10-08T19:00:00Z');
    expect(await confirmationEmailSince('GitLab', since, open)).toBe(true);
    expect((await verificationEmailSince('GitLab', since, open))?.subject).toMatch(/Security code/);
    expect(await confirmationEmailSince('GitLab', new Date('2026-10-08T20:00:00Z'), open)).toBe(false);
    expect(await confirmationEmailSince('GitLab', since, null)).toBe(false); // Gmail not set up
    expect(bodies).toBe(0);
  });
});
