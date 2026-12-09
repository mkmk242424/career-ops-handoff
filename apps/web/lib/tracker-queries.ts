// Queries for the Email tracker: every employer the inbox scan found application mail from (whoever sent the
// application), merged with the applications the agent sent, sorted into got / in progress / no answer / not got.
import 'server-only';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { companyKey, decodeEntities, extractCompany, inboxBucket, type InboxBucket } from '@career-ops/core';
import * as schema from '@db/schema.ts';
import { db } from './db.ts';
import { daysWaiting, senderName, toTrackerMail, type TrackerMail } from './tracker.ts';

const { agentEvents, applications, jobs } = schema;

const asDate = (v: unknown): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Employer emails attached to the given applications (oldest first per application). */
export async function mailsByApplication(ids: readonly string[]): Promise<Map<string, TrackerMail[]>> {
  const out = new Map<string, TrackerMail[]>();
  if (ids.length === 0) return out;
  const rows = await db()
    .select({ id: agentEvents.id, ts: agentEvents.ts, applicationId: agentEvents.applicationId, evidence: agentEvents.evidence })
    .from(agentEvents)
    .where(and(inArray(agentEvents.action, ['INBOX_MAIL', 'MAIL_RECEIVED']), isNotNull(agentEvents.applicationId), inArray(agentEvents.applicationId, [...ids])))
    .orderBy(asc(agentEvents.id));
  const seen = new Set<string>();
  for (const r of rows) {
    const m = toTrackerMail(r);
    if (!m || !r.applicationId) continue;
    // The same email can be recorded by both the inbox scan and the agent's own mail check.
    const dup = `${r.applicationId}|${String((r.evidence ?? {}).messageId ?? r.id)}`;
    if (seen.has(dup)) continue;
    seen.add(dup);
    const list = out.get(r.applicationId) ?? [];
    list.push(m);
    out.set(r.applicationId, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return out;
}

/** Applications the agent sent. */
async function sentApplications() {
  const rows = await db()
    .select({
      id: applications.id,
      status: applications.status,
      outcome: applications.outcome,
      company: jobs.company,
      title: jobs.title,
      clickedAt: sql<unknown>`(select max(s.clicked_at) from submission_attempts s where s.application_id = ${applications.id})`,
      statusAt: sql<unknown>`(select min(h.created_at) from application_status_history h where h.application_id = ${applications.id} and h.to_status in ('SUBMITTED', 'SUBMISSION_UNCONFIRMED'))`,
    })
    .from(applications)
    .innerJoin(jobs, eq(applications.jobId, jobs.id))
    .where(sql`${applications.status} in ('SUBMITTED', 'SUBMISSION_UNCONFIRMED') or ${applications.outcome} <> 'none'`);
  return rows.map((r) => ({ id: r.id, status: r.status, outcome: r.outcome, company: decodeEntities(r.company), title: decodeEntities(r.title), sentAt: asDate(r.clickedAt) ?? asDate(r.statusAt) }));
}

/** Same employer: equal keys, or one is the other plus more words ("11x" / "11x ai"). */
const sameCompany = (a: string, b: string): boolean => !!a && !!b && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));

/** An outcome set on an agent application (by hand or by the agent's own mail check) as a mail category. */
const OUTCOME_AS_CATEGORY: Record<string, string> = { rejected: 'rejection', interview: 'interview', responded: 'confirmation', offer: 'offer' };

export interface TrackerCompany {
  key: string;
  company: string;
  bucket: InboxBucket;
  mails: TrackerMail[];
  lastMail: TrackerMail | null;
  /** When the application went out, as far as is known: the agent's send time, else the first email. */
  appliedAt: Date | null;
  daysQuiet: number | null;
  /** Applications the agent sent to this employer. */
  apps: Array<{ id: string; title: string; confirmed: boolean }>;
  newsAt: number;
}

/** One row per employer, most recent news first. */
export async function trackerCompanies(now: Date = new Date()): Promise<TrackerCompany[]> {
  const [events, apps] = await Promise.all([
    db()
      .select({ id: agentEvents.id, ts: agentEvents.ts, evidence: agentEvents.evidence })
      .from(agentEvents)
      .where(eq(agentEvents.action, 'INBOX_MAIL'))
      .orderBy(asc(agentEvents.id)),
    sentApplications(),
  ]);

  const groups = new Map<string, { names: Map<string, number>; mails: TrackerMail[]; apps: typeof apps }>();
  const groupFor = (key: string) => {
    const hit = [...groups.keys()].find((k) => sameCompany(k, key));
    if (hit) return groups.get(hit)!;
    const g = { names: new Map<string, number>(), mails: [] as TrackerMail[], apps: [] as typeof apps };
    groups.set(key, g);
    return g;
  };
  for (const e of events) {
    const m = toTrackerMail(e);
    const stored = decodeEntities(String((e.evidence ?? {}).company ?? '')).trim();
    // Recorded events are append-only: a name an older rule got wrong is corrected here from sender and subject.
    const name = /^(?:the|global|our|this|your)$/i.test(stored) ? (extractCompany({ from: m?.from ?? '', subject: m?.subject ?? '' }) ?? senderName(m?.from ?? '')) : stored;
    const key = companyKey(name);
    if (!m || !key) continue;
    const g = groupFor(key);
    g.mails.push(m);
    g.names.set(name, (g.names.get(name) ?? 0) + 1);
  }
  for (const a of apps) {
    const key = companyKey(a.company);
    if (!key) continue;
    const g = groupFor(key);
    g.apps.push(a);
    g.names.set(a.company, (g.names.get(a.company) ?? 0) + 1000); // the agent's posting has the cleanest name
  }

  const out: TrackerCompany[] = [];
  for (const [key, g] of groups) {
    g.mails.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    // Job boards send the same receipt several times: show each distinct email once, with a count.
    const distinct = new Map<string, TrackerMail>();
    for (const m of g.mails) {
      const k = `${m.category}|${m.subject.trim().toLowerCase()}`;
      distinct.set(k, { ...m, count: (distinct.get(k)?.count ?? 0) + 1 });
    }
    g.mails = [...distinct.values()].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const last = g.mails[g.mails.length - 1] ?? null;
    const lastMailAt = last ? new Date(last.receivedAt) : null;
    const sentAt = g.apps.map((a) => a.sentAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    const firstMailAt = g.mails[0] ? new Date(g.mails[0].receivedAt) : null;
    const appliedAt = sentAt && firstMailAt ? (sentAt < firstMailAt ? sentAt : firstMailAt) : (sentAt ?? firstMailAt);
    const categories = [...g.apps.map((a) => OUTCOME_AS_CATEGORY[a.outcome]).filter((c): c is string => !!c), ...g.mails.map((m) => m.category)];
    out.push({
      key,
      company: [...g.names.entries()].sort((a, b) => b[1] - a[1])[0]![0],
      bucket: inboxBucket(categories),
      mails: g.mails,
      lastMail: last,
      appliedAt,
      daysQuiet: daysWaiting(appliedAt, lastMailAt, now),
      apps: g.apps.map((a) => ({ id: a.id, title: a.title, confirmed: a.status === 'SUBMITTED' })),
      newsAt: Math.max(lastMailAt?.getTime() ?? 0, sentAt?.getTime() ?? 0),
    });
  }
  return out.sort((a, b) => b.newsAt - a.newsAt);
}

/** Is Gmail being read, and when was it last checked? */
export async function mailboxStatus() {
  const d = db();
  const [[checked], [week]] = await Promise.all([
    d.select({ ts: agentEvents.ts }).from(agentEvents).where(inArray(agentEvents.action, ['MAIL_CHECKED', 'INBOX_MAIL'])).orderBy(desc(agentEvents.id)).limit(1),
    d
      .select({ n: sql<number>`count(*)::int` })
      .from(agentEvents)
      .where(and(eq(agentEvents.action, 'INBOX_MAIL'), sql`(${agentEvents.evidence}->>'receivedAt')::timestamptz > now() - interval '7 days'`)),
  ]);
  // db() has loaded the repo .env by now when the dashboard was started without one.
  const envSet = !!process.env.GMAIL_IMAP_USER?.trim() && !!process.env.GMAIL_IMAP_APP_PASSWORD?.trim();
  const lastCheckedAt = checked?.ts ?? null;
  return {
    /** Credentials are present, or the worker has demonstrably read the mailbox. */
    connected: envSet || !!lastCheckedAt,
    lastCheckedAt,
    /** The scan runs every 2 minutes; a much older check means the agent is not running. */
    stale: !lastCheckedAt || Date.now() - lastCheckedAt.getTime() > 45 * 60_000,
    newThisWeek: week?.n ?? 0,
  };
}
