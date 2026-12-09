import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { verifyApprovalToken } from '@career-ops/core';
import { contentTypeFor, isSha256, resolveInside } from '../lib/guards.ts';
import { buildApprovalClaims, checkApprovable, mintFor } from '../lib/approval-claims.ts';
import { isSafeMarkdownHref, safeHttp } from '../lib/safe-url.ts';
import { defaultSaveAsStanding, inboxGroupOf, standingKeyFor } from '../lib/standing.ts';

const base = resolve('/tmp/proj/output');
describe('resolveInside', () => {
  it('allows files inside the base (relative and absolute)', () => {
    expect(resolveInside(base, 'cv.pdf')).toBe(resolve(base, 'cv.pdf'));
    expect(resolveInside(base, resolve(base, 'sub/cv.pdf'))).toBe(resolve(base, 'sub/cv.pdf'));
  });
  it('rejects traversal, outside, base itself and NUL', () => {
    expect(resolveInside(base, '../secret.pdf')).toBeNull();
    expect(resolveInside(base, 'a/../../x.pdf')).toBeNull();
    expect(resolveInside(base, resolve('/tmp/proj/other/x.pdf'))).toBeNull();
    expect(resolveInside(base, resolve('/tmp/proj/output-evil/x.pdf'))).toBeNull();
    expect(resolveInside(base, '.')).toBeNull();
    expect(resolveInside(base, 'a\0.pdf')).toBeNull();
    expect(resolveInside(base, '')).toBeNull();
  });
});

describe('contentTypeFor / isSha256', () => {
  it('whitelists extensions', () => {
    expect(contentTypeFor('a.PDF')).toBe('application/pdf');
    expect(contentTypeFor('a.png')).toBe('image/png');
    expect(contentTypeFor('a.html')).toBeNull();
    expect(contentTypeFor('a.zip')).toBeNull();
  });
  it('validates sha256', () => {
    expect(isSha256('a'.repeat(64))).toBe(true);
    expect(isSha256('../etc')).toBe(false);
    expect(isSha256('A'.repeat(64))).toBe(false);
  });
});

describe('safe urls', () => {
  it('safeHttp only passes http(s) with a host', () => {
    expect(safeHttp('https://boards.greenhouse.io/x')).toBe('https://boards.greenhouse.io/x');
    expect(safeHttp('javascript:alert(1)')).toBeNull();
    expect(safeHttp('//evil.com')).toBeNull();
    expect(safeHttp('data:text/html,x')).toBeNull();
    expect(safeHttp('https://')).toBeNull();
    expect(safeHttp(null)).toBeNull();
  });
  it('markdown hrefs reject protocol-relative and script URLs', () => {
    for (const ok of ['https://a.com/x', 'http://a.com', '#sec', '/reports/1', '/jobs/abc']) expect(isSafeMarkdownHref(ok)).toBe(true);
    for (const bad of ['//evil.com', '/\\evil.com', '/', 'javascript:alert(1)', 'mailto:a@b.c', 'data:text/html,x', 'ftp://x'])
      expect(isSafeMarkdownHref(bad)).toBe(false);
  });
});

const secret = 's'.repeat(40);
const at = new Date('2026-10-07T12:34:56.789Z');
const input = { applicationId: 'app-1', packageHash: 'h'.repeat(64), approvedAt: at };

describe('approval claims', () => {
  it('builds claims with the exact ISO string and human:dashboard', () => {
    expect(buildApprovalClaims(input)).toEqual({ applicationId: 'app-1', packageHash: 'h'.repeat(64), approver: 'human:dashboard', approvedAt: '2026-10-07T12:34:56.789Z' });
  });
  it('minted token verifies with the stored timestamp ISO and fails otherwise', () => {
    const token = mintFor(secret, input);
    const claims = buildApprovalClaims(input);
    expect(verifyApprovalToken(secret, claims, token)).toBe(true);
    expect(verifyApprovalToken(secret, { ...claims, approvedAt: '2026-10-07T12:34:56.790Z' }, token)).toBe(false);
    expect(verifyApprovalToken(secret, { ...claims, packageHash: 'x'.repeat(64) }, token)).toBe(false);
  });
  it('refuses a missing/short secret', () => {
    expect(() => mintFor(undefined, input)).toThrow(/npm start/);
    expect(() => mintFor('short', input)).toThrow();
  });
});

describe('checkApprovable', () => {
  const ok = { status: 'READY_FOR_REVIEW', storedHash: 'a', shownHash: 'a', reviewed: true };
  it('passes only when reviewed, READY_FOR_REVIEW and hashes match', () => {
    expect(checkApprovable(ok).ok).toBe(true);
    expect(checkApprovable({ ...ok, reviewed: false }).ok).toBe(false);
    expect(checkApprovable({ ...ok, status: 'APPROVED' }).ok).toBe(false);
    expect(checkApprovable({ ...ok, shownHash: 'b' }).ok).toBe(false);
    expect(checkApprovable({ ...ok, storedHash: null }).ok).toBe(false);
  });
});

describe('standing helpers', () => {
  it('derives canonical keys like the worker', () => {
    expect(standingKeyFor('Are you legally authorized to work in Canada?')).toBe('work_authorization_ca');
    expect(standingKeyFor('What is your notice period?')).toBe('notice_period');
    expect(standingKeyFor('Favourite colour?!')).toBe('favourite colour');
  });
  it('defaults and grouping', () => {
    expect(defaultSaveAsStanding('LEGAL')).toBe(true);
    expect(defaultSaveAsStanding('OPEN_QUESTION')).toBe(false);
    expect(inboxGroupOf('APPROVE_SUBMISSION')).toBe('approve');
    expect(inboxGroupOf('FIELD_DECISION')).toBe('answer');
    expect(inboxGroupOf('CAPTCHA')).toBe('fix');
    expect(inboxGroupOf('HIGH_VALUE_JOB')).toBe('look');
  });
});

describe('standing keys match the worker (country-scoped legal answers)', () => {
  it('saves country-specific work authorization under a country key, never the generic one', () => {
    expect(standingKeyFor('Are you legally authorized to work in the United States?')).toBe('work_authorization_us');
    expect(standingKeyFor('Are you legally authorized to work in Germany?')).toBe('work_authorization_de');
    expect(standingKeyFor('Are you legally authorized to work?')).toBe('work_authorization');
    expect(standingKeyFor('Why do you want to work for us?')).not.toMatch(/^work_authorization/);
  });
});
