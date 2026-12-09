import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { parseAlertEmail, titlesMatch, alertSiteOf } from '@career-ops/sources';
import { createJobAlertsStage } from '../src/stages/job-alerts.ts';
import type { MailboxClient, MailMessage } from '../src/browser/mail.ts';
import { addSource, fakeNetwork, insertJob, makeCtx } from './helpers.ts';

// Shaped like Indeed's alert e-mail: one table per job, the title link on its own, company / location / pay below.
const INDEED_HTML = `<html><body>
<table><tr><td><a href="https://ca.indeed.com/rc/clk/dl?jk=0a1b2c3d4e5f6a7b&amp;from=ja">Senior AI Engineer</a></td></tr>
<tr><td>Northwind Labs</td></tr><tr><td>Toronto, ON</td></tr><tr><td>$140,000 - $170,000 a year</td></tr><tr><td>Easily apply</td></tr></table>
<table><tr><td><a href="https://ca.indeed.com/pagead/clk?mo=r&amp;ad=x&amp;vjk=1122334455667788">Machine Learning Engineer (Remote)</a></td></tr>
<tr><td>Globex</td></tr><tr><td>4.1 ★</td></tr><tr><td>Remote in Canada</td></tr></table>
<p><a href="https://ca.indeed.com/jobs?q=ai+engineer">View all jobs</a> <a href="https://ca.indeed.com/unsubscribe">Unsubscribe</a></p>
</body></html>`;

// ZipRecruiter: the whole card is one link.
const ZIP_HTML = `<html><body>
<a href="https://www.ziprecruiter.com/ekm/AAB2c3?lvk=abc123"><div>Applied AI Engineer</div><div>Initech</div><div>Remote (Canada)</div><div>New</div></a>
<a href="https://www.ziprecruiter.com/candidate/search">See more jobs</a>
</body></html>`;

describe('alert e-mail parsing', () => {
  it('reads title, company and location from an Indeed alert', () => {
    expect(parseAlertEmail('indeed', INDEED_HTML)).toEqual([
      expect.objectContaining({ site: 'indeed', title: 'Senior AI Engineer', company: 'Northwind Labs', location: 'Toronto, ON' }),
      expect.objectContaining({ title: 'Machine Learning Engineer (Remote)', company: 'Globex', location: 'Remote in Canada' }),
    ]);
  });
  it('reads a ZipRecruiter card link and skips navigation links', () => {
    expect(parseAlertEmail('ziprecruiter', ZIP_HTML)).toEqual([expect.objectContaining({ title: 'Applied AI Engineer', company: 'Initech', location: 'Remote (Canada)' })]);
  });
  it('knows the senders and matches titles loosely', () => {
    expect(alertSiteOf('Indeed <alert@indeed.com>')).toBe('indeed');
    expect(alertSiteOf('ZipRecruiter <alerts@ziprecruiter.com>')).toBe('ziprecruiter');
    expect(alertSiteOf('someone@gmail.com')).toBeNull();
    expect(titlesMatch('Sr. AI Engineer (Remote)', 'Senior AI Engineer')).toBe(true);
    expect(titlesMatch('AI Engineer', 'AI Engineering Manager')).toBe(false);
  });
});

function mail(from: string, html: string, date: string): MailMessage {
  return { from, subject: 'New jobs for you', date: new Date(date), source: `Content-Type: text/html; charset=utf-8\r\n\r\n${html}` };
}

function fakeBox(messages: MailMessage[]): { open: () => Promise<MailboxClient>; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    open: async () => ({
      async fetchSince(since, fromContains) {
        reads.push(fromContains);
        return messages.filter((m) => m.date >= since && m.from.toLowerCase().includes(fromContains));
      },
      async close() {},
    }),
  };
}

describe('job-alerts stage', () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
  });
  afterEach(async () => {
    await close();
  });

  it('adds the employer board that lists an alerted job, skips known ones, and remembers misses', async () => {
    await addSource(db, 'acme');
    await insertJob(db, { company: 'Globex', title: 'Machine Learning Engineer', sourceId: 'greenhouse:acme' });
    const net = fakeNetwork();
    net.routes.set('northwind', { json: { jobs: [{ id: 1, title: 'Senior AI Engineer' }] } });
    const box = fakeBox([
      mail('Indeed <alert@indeed.com>', INDEED_HTML, '2026-10-08T12:00:00Z'),
      mail('ZipRecruiter <alerts@ziprecruiter.com>', ZIP_HTML, '2026-10-08T13:00:00Z'),
    ]);
    const stage = createJobAlertsStage({ open: box.open, http: net.http, now: () => new Date('2026-10-09T00:00:00Z') });

    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ alert_emails: 2, alert_listings: 3, alert_known: 1, alert_boards_added: 1, alert_unresolved: 1 });
    const [board] = await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'greenhouse:northwind'));
    expect(board).toMatchObject({ enabled: true, name: 'Northwind Labs', config: expect.objectContaining({ slug: 'northwind', discoveredVia: 'email_alerts' }) });
    // nothing was ever requested from indeed / ziprecruiter
    expect(net.calls.some((u) => /indeed|ziprecruiter/.test(u))).toBe(false);

    // second run: no new mail, nothing looked up again
    const before = net.calls.length;
    const r2 = await stage.tick(makeCtx(db));
    expect(r2.counters).toMatchObject({ alert_emails: 0, alert_lookups: 0 });
    expect(net.calls.length).toBe(before);
    const [state] = await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'email_alerts:main'));
    expect((state!.config as { misses?: Record<string, string> }).misses).toHaveProperty('initech');
  });

  it('does nothing without Gmail, or when the alerts source is turned off', async () => {
    expect((await createJobAlertsStage({ open: null }).tick(makeCtx(db))).counters).toMatchObject({ alert_emails: 0 });
    const box = fakeBox([mail('alert@indeed.com', INDEED_HTML, '2026-10-08T12:00:00Z')]);
    await db.insert(schema.jobSources).values({ id: 'email_alerts:main', kind: 'email_alerts', name: 'alerts', config: {}, enabled: false });
    expect((await createJobAlertsStage({ open: box.open, now: () => new Date('2026-10-09T00:00:00Z') }).tick(makeCtx(db))).counters).toMatchObject({ alert_emails: 0 });
    expect(box.reads).toHaveLength(0);
  });
});
