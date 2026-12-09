import { describe, expect, it } from 'vitest';
import { isoDate, parsePhenomUrl, phenomAdapter, structuredOf } from '../src/index.ts';

describe('phenom', () => {
  it('recognises Phenom job and apply URLs (RBC, Bell), nothing else', () => {
    expect(parsePhenomUrl('https://jobs.rbc.com/ca/en/job/RBCAA0088R0000186389EXTERNALENCA/Full-Stack-Developer-Conversational-AI?utm_source=LinkedIn')).toEqual({ origin: 'https://jobs.rbc.com', base: '/ca/en', jobSeqNo: 'RBCAA0088R0000186389EXTERNALENCA' });
    expect(phenomAdapter.matches('https://jobs.bell.ca/ca/en/job/BECACA432255EXTERNALENCA/AI-and-Automation-Developer')).toBe(true);
    expect(phenomAdapter.matches('https://jobs.rbc.com/ca/en/apply?jobSeqNo=RBCAA0088R0000186389EXTERNALENCA&step=1')).toBe(true);
    expect(phenomAdapter.matches('https://job-boards.greenhouse.io/x/jobs/1')).toBe(false);
    expect(phenomAdapter.matches('https://jobs.example.com/ca/en/job/12345/title')).toBe(false);
  });

  it('work / education rows map to the cv.md structured ids', () => {
    expect(structuredOf('experienceData[0].title')).toEqual({ kind: 'exp', n: 1, key: 'title' });
    expect(structuredOf('experienceData[1].fromTo.startDate')).toEqual({ kind: 'exp', n: 2, key: 'from' });
    expect(structuredOf('experienceData[0].fromTo.currentlyWorkHere')).toEqual({ kind: 'exp', n: 1, key: 'current' });
    expect(structuredOf('educationData[0].schoolName')).toEqual({ kind: 'edu', n: 1, key: 'school' });
    expect(structuredOf('educationData[0].gradeAverage')).toBeNull();
    expect(structuredOf('cntryFields.firstName')).toBeNull();
  });

  it('dates for native date inputs', () => {
    const now = new Date(2026, 9, 8);
    expect(isoDate('11/07/2026', now)).toBe('2026-11-07');
    expect(isoDate('2026-11-07', now)).toBe('2026-11-07');
    expect(isoDate('Two weeks after an offer is accepted', now)).toBe('2026-10-22');
    expect(isoDate('2 weeks', now)).toBe('2026-10-22');
    expect(isoDate('Immediately', now)).toBe('2026-10-08');
    expect(isoDate('whenever', now)).toBeNull();
  });
});
