// Email tracker: where each sent application stands, from its status, outcome and the emails mail-sync matched to it.
// Pure and client-safe (no DB imports).
import type { Tone } from '@/components/ui';

export type TrackerStage = 'offer' | 'interview' | 'replied' | 'rejected' | 'withdrawn' | 'confirmed' | 'sent';

export const STAGE_ORDER: readonly TrackerStage[] = ['offer', 'interview', 'replied', 'confirmed', 'sent', 'rejected', 'withdrawn'];

export const STAGE_META: Record<TrackerStage, { label: string; tone: Tone }> = {
  offer: { label: 'Offer', tone: 'ok' },
  interview: { label: 'Interview', tone: 'ok' },
  replied: { label: 'They replied', tone: 'violet' },
  confirmed: { label: 'Received by employer', tone: 'info' },
  sent: { label: 'Sent, not confirmed', tone: 'rejected' },
  rejected: { label: 'Rejected', tone: 'error' },
  withdrawn: { label: 'Withdrawn', tone: 'skipped' },
};

/** What the employer's email was, as classified by mail-sync. */
export const MAIL_META: Record<string, { label: string; tone: Tone }> = {
  confirmation: { label: 'Received', tone: 'info' },
  rejection: { label: 'Rejection', tone: 'error' },
  interview: { label: 'Interview', tone: 'ok' },
  assessment: { label: 'Assessment', tone: 'violet' },
  offer: { label: 'Offer', tone: 'ok' },
  reply: { label: 'Reply', tone: 'violet' },
  verification: { label: 'Security code', tone: 'neutral' },
};

/** Where one employer stands, judged from every email it sent. */
export type Bucket = 'got' | 'interviewing' | 'rejected' | 'waiting';
export const BUCKET_ORDER: readonly Bucket[] = ['got', 'interviewing', 'waiting', 'rejected'];
export const BUCKET_META: Record<Bucket, { label: string; tone: Tone }> = {
  got: { label: 'Got it (offer)', tone: 'ok' },
  interviewing: { label: 'In progress', tone: 'violet' },
  waiting: { label: 'No answer yet', tone: 'info' },
  rejected: { label: 'Not got', tone: 'error' },
};

/** After this many days without any word, a waiting application is shown as "no reply". */
export const NO_REPLY_DAYS = 14;

export function trackerStage(a: { status: string; outcome: string }): TrackerStage {
  if (a.outcome === 'offer') return 'offer';
  if (a.outcome === 'interview') return 'interview';
  if (a.outcome === 'rejected') return 'rejected';
  if (a.outcome === 'withdrawn') return 'withdrawn';
  if (a.outcome === 'responded') return 'replied';
  return a.status === 'SUBMITTED' ? 'confirmed' : 'sent';
}

/** Still waiting on the employer (no decision and no human reply yet). */
export const isWaiting = (s: TrackerStage): boolean => s === 'confirmed' || s === 'sent';

/** Whole days since the employer was last heard from (or since sending, when they never wrote). null when unknown. */
export function daysWaiting(sentAt: Date | null, lastMailAt: Date | null, now: Date): number | null {
  const from = Math.max(sentAt?.getTime() ?? 0, lastMailAt?.getTime() ?? 0);
  if (!from) return null;
  return Math.max(0, Math.floor((now.getTime() - from) / 86_400_000));
}

export interface TrackerMail {
  id: number;
  category: string;
  from: string;
  subject: string;
  summary: string;
  action: string | null;
  /** ISO time the email arrived (falls back to when it was processed). */
  receivedAt: string;
  /** How many identical emails (same kind and subject) this one stands for, when more than one. */
  count?: number;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** One MAIL_RECEIVED event as a tracker email; null for "unrelated" or malformed rows. */
export function toTrackerMail(e: { id: number; ts: Date; evidence: Record<string, unknown> | null }): TrackerMail | null {
  const ev = e.evidence ?? {};
  const category = str(ev.category);
  if (!category || category === 'unrelated') return null;
  const at = new Date(str(ev.receivedAt));
  return {
    id: e.id,
    category,
    from: str(ev.from),
    subject: str(ev.subject),
    summary: str(ev.summary),
    action: str(ev.action) || null,
    receivedAt: (Number.isNaN(at.getTime()) ? e.ts : at).toISOString(),
  };
}

/** "Jane Recruiter <jane@acme.com>" -> "Jane Recruiter"; a bare address stays as it is. */
export function senderName(from: string): string {
  const name = from.split('<')[0]!.replace(/"/g, '').trim();
  return name || from.replace(/[<>]/g, '').trim();
}
