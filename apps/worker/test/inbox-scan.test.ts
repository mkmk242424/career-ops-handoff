import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import type { MailboxClient, MailMessage } from '../src/browser/mail.ts';
import { scanInbox } from '../src/inbox-scan.ts';
import { addSource, insertJob } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
}, 60_000);
afterAll(async () => close());

const mail = (id: string, from: string, subject: string, body: string): MailMessage => ({
  from,
  subject,
  date: new Date('2026-11-10T10:00:00Z'),
  source: `Message-ID: <${id}@mail>\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\n${body}`,
});

describe('inbox scan', () => {
  it('records job mail from any employer without a model, attaches the agent’s applications, and never repeats', async () => {
    const job = await insertJob(db, { company: 'EvenUp' });
    const [app] = await db.insert(schema.applications).values({ jobId: job.id, ats: 'ashby', status: 'SUBMISSION_UNCONFIRMED' }).returning();
    const msgs = [
      mail('s1', 'Workable <noreply@candidates.workablemail.com>', 'Thanks for applying to Atimi', 'We received your application.'),
      mail('s2', 'EvenUp Talent Team <no-reply@ashbyhq.com>', 'Update from EvenUp', 'We have decided not to move forward with your application.'),
      mail('s3', 'Greenhouse <no-reply@us.greenhouse-mail.io>', 'Security code for your application to GitLab', 'Your code is ABCD1234.'),
      mail('s4', 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', 'Stripe is hiring a Software Engineer', 'Apply now.'),
      mail('s5', 'Recruiter <r@staffing.example>', 'Opportunity: your application skills', 'We have a contract opening with our client.'),
    ];
    const downloaded: string[][] = [];
    const open = async (): Promise<MailboxClient> => ({
      fetchSince: async () => [],
      fetchUnseen: async (_since, _max, skip) => {
        const got = msgs.filter((m) => !skip({ messageId: /<[^>]+>/.exec(m.source)![0], from: m.from, subject: m.subject, date: m.date }));
        downloaded.push(got.map((m) => m.subject));
        return got;
      },
      close: async () => undefined,
    });

    const r = await scanInbox(db, { open, now: () => new Date('2026-11-13T12:00:00Z'), statePath: null });
    expect(downloaded[0]).toEqual(['Thanks for applying to Atimi', 'Update from EvenUp', 'Opportunity: your application skills']); // code and alert never downloaded
    expect(r).toMatchObject({ recorded: 2, byCategory: { confirmation: 1, rejection: 1 } });

    const events = await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.action, 'INBOX_MAIL'));
    expect(events.map((e) => [e.evidence.company, e.evidence.category, e.applicationId]).sort()).toEqual([
      ['Atimi', 'confirmation', null],
      ['EvenUp', 'rejection', app!.id],
    ]);
    expect(JSON.stringify(events)).not.toContain('decided not to move forward'); // the body is never stored
    const [after] = await db.select().from(schema.applications).where(eq(schema.applications.id, app!.id));
    expect(after!.outcome).toBe('rejected');

    const again = await scanInbox(db, { open, now: () => new Date('2026-11-13T12:02:00Z'), statePath: null });
    expect(again.recorded).toBe(0);
    expect(downloaded[1]).toEqual(['Opportunity: your application skills']); // recorded mail is skipped before download
  });

  it('does nothing without Gmail credentials', async () => {
    expect(await scanInbox(db, { open: null })).toMatchObject({ skipped: 'no_gmail', recorded: 0 });
  });
});
