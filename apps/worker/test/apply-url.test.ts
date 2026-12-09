import { describe, expect, it } from 'vitest';
import { headlineFor, parseArgs, summarizeState, summaryOk } from '../src/apply-url.ts';

describe('apply:url arguments', () => {
  it('accepts --url, a positional URL, notes and flags', () => {
    expect(parseArgs(['--url', 'https://jobs.example/1', '--review-only', '--headed', '--json', '--note', 'dream job'])).toEqual({
      url: 'https://jobs.example/1',
      note: 'dream job',
      headed: true,
      reviewOnly: true,
      json: true,
      help: false,
    });
    expect(parseArgs(['https://jobs.example/1']).url).toBe('https://jobs.example/1');
    expect(parseArgs(['--url=https://jobs.example/1', '--note=hi'])).toMatchObject({ url: 'https://jobs.example/1', note: 'hi' });
    expect(parseArgs(['--help']).help).toBe(true);
  });

  it('rejects unknown options and a second URL', () => {
    expect(() => parseArgs(['--bogus'])).toThrow('unknown option');
    expect(() => parseArgs(['https://a.test/1', 'https://b.test/2'])).toThrow('unexpected argument');
  });
});

describe('apply:url summary', () => {
  it('reports a sent application and no human work', () => {
    expect(summarizeState({ jobStatus: 'SHORTLISTED', jobReason: null, appStatus: 'SUBMITTED', appReason: null, outcome: null, openTaskTitles: [] })).toEqual({
      status: 'sent',
      needsYou: false,
      reason: null,
    });
  });

  it('calls out a form waiting for review and a blocked page', () => {
    const review = summarizeState({ jobStatus: 'SHORTLISTED', jobReason: null, appStatus: 'READY_FOR_REVIEW', appReason: null, outcome: null, openTaskTitles: [] });
    expect(review.needsYou).toBe(true);
    expect(review.status).toBe('ready for review');
    expect(review.reason).toBe('the form is filled and waiting for review');
    const blocked = summarizeState({ jobStatus: 'BLOCKED', jobReason: 'Indeed showed a human check', appStatus: null, appReason: null, outcome: null, openTaskTitles: ['Sign in to Indeed'] });
    expect(blocked.needsYou).toBe(true);
    expect(blocked.reason).toBe('Sign in to Indeed');
    expect(blocked.status).toMatch(/^needs you: Indeed showed a human check/);
  });

  it('flags an approved application as waiting when sending is off (the caller adds the setting)', () => {
    const approved = summarizeState({ jobStatus: 'SHORTLISTED', jobReason: null, appStatus: 'APPROVED', appReason: null, outcome: null, openTaskTitles: [] });
    expect(approved.needsYou).toBe(true);
    expect(approved.status).toBe('applying');
    expect(approved.reason).toBe('approved; automatic submission is off in Settings');
  });

  it('never reports a cancelled or failed application as success', () => {
    const cancelled = summarizeState({
      jobStatus: 'SHORTLISTED',
      jobReason: null,
      appStatus: 'CANCELLED',
      appReason: 'cannot answer required field(s) without inventing facts: "Postal code"',
      outcome: null,
      openTaskTitles: [],
    });
    expect(cancelled.needsYou).toBe(true);
    expect(cancelled.reason).toContain('Postal code');
    expect(cancelled.status).toMatch(/^not sent:/);

    const failed = summarizeState({ jobStatus: 'SHORTLISTED', jobReason: null, appStatus: 'FAILED', appReason: 'form verification failed', outcome: null, openTaskTitles: [] });
    expect(failed.needsYou).toBe(true);
    expect(failed.reason).toBe('form verification failed');

    // The CLI turns a false `ok` into a non-zero exit, so Claude Code cannot report success.
    expect(summaryOk('completed', 'SHORTLISTED', 'CANCELLED')).toBe(false);
    expect(summaryOk('completed', 'SHORTLISTED', 'FAILED')).toBe(false);
    expect(summaryOk('completed', 'SHORTLISTED', 'SUBMITTED')).toBe(true);
    expect(summaryOk('completed', 'SHORTLISTED', 'READY_FOR_REVIEW')).toBe(true);
    expect(summaryOk('failed', 'SHORTLISTED', 'SUBMITTED')).toBe(false);

    // The headline must agree with `ok`: a cancelled/failed run is never "Filled (review only)".
    expect(headlineFor({ sent: false, applicationStatus: 'CANCELLED', reviewOnly: true, needsYou: true })).toBe('Not sent');
    expect(headlineFor({ sent: false, applicationStatus: 'FAILED', reviewOnly: false, needsYou: true })).toBe('Not sent');
    expect(headlineFor({ sent: false, applicationStatus: 'READY_FOR_REVIEW', reviewOnly: true, needsYou: true })).toBe('Filled (review only)');
    expect(headlineFor({ sent: false, applicationStatus: 'READY_FOR_REVIEW', reviewOnly: false, needsYou: true })).toBe('Needs you');
    expect(headlineFor({ sent: true, applicationStatus: 'SUBMITTED', reviewOnly: false, needsYou: false })).toBe('Sent');
    expect(headlineFor({ sent: false, applicationStatus: null, reviewOnly: false, needsYou: false })).toBe('Done');
  });

  it('reports a deferred row as waiting to retry, with the reason persisted on the row', () => {
    const now = new Date('2026-11-14T12:00:00Z');
    const retryAt = new Date('2026-11-14T12:05:00Z');
    const waiting = summarizeState({
      jobStatus: 'SHORTLISTED',
      jobReason: null,
      appStatus: 'PREPARING',
      appReason: null,
      outcome: null,
      openTaskTitles: [],
      retryAt,
      lastError: 'provider 503: the model is overloaded',
      now,
    });
    expect(waiting).toEqual({ status: 'waiting to retry: provider 503: the model is overloaded', needsYou: true, reason: 'provider 503: the model is overloaded' });
    expect(summaryOk('completed', 'SHORTLISTED', 'PREPARING', true)).toBe(false);

    // A deferred job that never got an application row (link-open) says the same.
    const jobWait = summarizeState({
      jobStatus: 'DISCOVERED',
      jobReason: null,
      appStatus: null,
      appReason: null,
      outcome: null,
      openTaskTitles: [],
      retryAt,
      lastError: 'Indeed showed a human check',
      now,
    });
    expect(jobWait.status).toBe('waiting to retry: Indeed showed a human check');
    expect(jobWait.needsYou).toBe(true);

    // Once the scheduled time has passed the row is being worked on again, not waiting.
    const due = summarizeState({ jobStatus: 'SHORTLISTED', jobReason: null, appStatus: 'PREPARING', appReason: null, outcome: null, openTaskTitles: [], retryAt: new Date('2026-11-14T11:59:00Z'), lastError: 'x', now });
    expect(due.status).toBe('applying');
  });

  it('says a posting with no fillable form needs the candidate, never "sent"', () => {
    const parked = summarizeState({
      jobStatus: 'SHORTLISTED',
      jobReason: null,
      appStatus: 'UNSUPPORTED_FORM',
      appReason: 'apply manually: LinkedIn sends this application to acme.example (no Easy Apply form)',
      outcome: null,
      openTaskTitles: ['Acme — Engineer: apply manually'],
    });
    expect(parked.needsYou).toBe(true);
    expect(parked.status).toBe('needs you: apply yourself (the posting has no form the agent can fill)');
    expect(parked.reason).toBe('Acme — Engineer: apply manually');
  });

  it('a job parked with an APPLY_MANUALLY task before any application row says "apply yourself", never "queued"', () => {
    const manual = summarizeState({
      jobStatus: 'SHORTLISTED', // the planner leaves the job shortlisted; only the task records the decision
      jobReason: null,
      appStatus: null,
      appReason: null,
      outcome: null,
      openTaskTitles: ['Acme — Engineer: apply manually'],
      manualApply: true,
    });
    expect(manual.needsYou).toBe(true);
    expect(manual.status).toBe('needs you: apply yourself (the posting has no form the agent can fill)');
    expect(manual.status).not.toMatch(/queued|about to apply/);
    expect(manual.reason).toBe('Acme — Engineer: apply manually');
  });
});
