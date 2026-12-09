import { describe, expect, it } from 'vitest';
import { daysWaiting, isWaiting, senderName, toTrackerMail, trackerStage } from '../lib/tracker.ts';

describe('email tracker', () => {
  it('derives the stage from outcome first, then from the send status', () => {
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'offer' })).toBe('offer');
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'interview' })).toBe('interview');
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'rejected' })).toBe('rejected');
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'responded' })).toBe('replied');
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'withdrawn' })).toBe('withdrawn');
    expect(trackerStage({ status: 'SUBMITTED', outcome: 'none' })).toBe('confirmed');
    expect(trackerStage({ status: 'SUBMISSION_UNCONFIRMED', outcome: 'none' })).toBe('sent');
    expect(trackerStage({ status: 'SUBMISSION_UNCONFIRMED', outcome: 'rejected' })).toBe('rejected');
    expect(isWaiting('confirmed')).toBe(true);
    expect(isWaiting('sent')).toBe(true);
    expect(isWaiting('rejected')).toBe(false);
  });

  it('counts quiet days from the later of sending and the last email', () => {
    const now = new Date('2026-11-13T12:00:00Z');
    expect(daysWaiting(new Date('2026-10-30T12:00:00Z'), null, now)).toBe(14);
    expect(daysWaiting(new Date('2026-10-30T12:00:00Z'), new Date('2026-11-10T13:00:00Z'), now)).toBe(2);
    expect(daysWaiting(null, null, now)).toBeNull();
    expect(daysWaiting(new Date('2026-11-14T00:00:00Z'), null, now)).toBe(0);
  });

  it('turns a MAIL_RECEIVED event into a tracker email and drops unrelated ones', () => {
    const ts = new Date('2026-11-12T08:00:00Z');
    const m = toTrackerMail({ id: 7, ts, evidence: { category: 'rejection', from: 'Acme <no-reply@acme.com>', subject: 'Your application', summary: 'Not moving forward.', action: null, receivedAt: '2026-11-11T09:30:00.000Z' } });
    expect(m).toMatchObject({ id: 7, category: 'rejection', action: null, receivedAt: '2026-11-11T09:30:00.000Z' });
    expect(toTrackerMail({ id: 8, ts, evidence: { category: 'unrelated' } })).toBeNull();
    expect(toTrackerMail({ id: 9, ts, evidence: null })).toBeNull();
    expect(toTrackerMail({ id: 10, ts, evidence: { category: 'reply', receivedAt: 'garbage' } })?.receivedAt).toBe(ts.toISOString());
  });

  it('shows a readable sender', () => {
    expect(senderName('Jane Recruiter <jane@acme.com>')).toBe('Jane Recruiter');
    expect(senderName(' <no-reply@greenhouse.io>')).toBe('no-reply@greenhouse.io');
    expect(senderName('jane@acme.com')).toBe('jane@acme.com');
  });
});
