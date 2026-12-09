import { describe, expect, it } from 'vitest';
import { answerGroupOf, formatSalary, groupBy, hostOf, initials, relativeTime, scoreBand, strengthsAndGaps, submitSite, tailorView } from '../lib/app-glance.ts';

const T = { highPriority: 4.5, shortlist: 4, optional: 3.5 };
describe('app-glance', () => {
  it('bands', () => {
    expect(scoreBand(4.6, T)?.label).toBe('High');
    expect(scoreBand(4.0, T)?.label).toBe('Shortlist');
    expect(scoreBand(3.6, T)?.label).toBe('Optional');
    expect(scoreBand(2, T)?.label).toBe('Below threshold');
    expect(scoreBand(null, T)).toBeNull();
  });
  it('salary', () => {
    expect(formatSalary(100000, 150000, 'USD')).toBe('$100,000 - $150,000');
    expect(formatSalary(null, 90000, 'CAD')).toContain('90,000');
    expect(formatSalary(null, null, 'USD')).toBeNull();
    expect(formatSalary(0, 0, null)).toBeNull();
  });
  it('relative time', () => {
    const now = new Date('2026-01-10T00:00:00Z');
    expect(relativeTime(new Date('2026-01-07T00:00:00Z'), now)).toBe('3 days ago');
    expect(relativeTime(new Date('2026-01-09T23:00:00Z'), now)).toBe('1 hour ago');
    expect(relativeTime(null, now)).toBeNull();
  });
  it('hosts and submit site', () => {
    expect(hostOf('https://www.job-boards.greenhouse.io/x')).toBe('job-boards.greenhouse.io');
    expect(hostOf('javascript:alert(1)')).toBeNull();
    expect(submitSite('https://td.wd3.myworkdayjobs.com/a', 'workday').label).toBe('td.wd3.myworkdayjobs.com');
    expect(submitSite('https://www.linkedin.com/jobs/1', 'linkedin').label).toBe('linkedin.com Easy Apply');
  });
  it('initials', () => {
    expect(initials('Acme Corp')).toBe('AC');
    expect(initials('Stripe')).toBe('ST');
    expect(initials('')).toBe('?');
  });
  it('grouping', () => {
    expect(answerGroupOf('Email address')).toBe('Contact');
    expect(answerGroupOf('Are you legally authorized to work in Canada?')).toBe('Work authorization & location');
    expect(answerGroupOf('Gender')).toBe('Demographics');
    expect(answerGroupOf('I agree to the privacy policy')).toBe('Legal & consents');
    expect(answerGroupOf('Why do you want to work here?', 'textarea')).toBe('Written answers');
    expect(answerGroupOf('Years of experience with Python')).toBe('Experience');
    expect(groupBy([{ label: 'Gender' }, { label: 'Email' }]).map((x) => x.group)).toEqual(['Contact', 'Demographics']);
  });
  it('strengths and gaps', () => {
    const sub = { cv_match: { score: 5, rationale: 'r', evidence: [{ quote: 'q' }] }, growth: { score: 2, rationale: 'slow', evidence: [] }, company: { score: 4, rationale: 'x', evidence: [] } };
    const r = strengthsAndGaps(sub, { redFlags: ['on-call heavy'], dealBreakersHit: [], B: { requirements: [{ requirement: 'Rust', status: 'gap' }] } });
    expect(r.strengths.map((s) => s.key)).toEqual(['cv_match', 'company']);
    expect(r.gaps).toEqual(['on-call heavy', 'Missing: Rust', 'Growth: slow']);
  });
  it('tailor view', () => {
    expect(tailorView({ pages: 1, rewrittenBulletIds: ['a', 'b'], keptBulletIds: ['c'], ok: true })).toMatchObject({ pages: 1, rewritten: 2, kept: 1, factGuardOk: true });
    expect(tailorView(null).pages).toBeNull();
  });
});
