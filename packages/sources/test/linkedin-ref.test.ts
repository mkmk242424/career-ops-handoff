import { describe, expect, it } from 'vitest';
import type { CanonicalJob } from '@career-ops/core';
import { attachLinkedInRef, linkedinFromProvenance, linkedinIdFromCandidates } from '../src/linkedin-ref.ts';

const c = (url: string) => ({ url });

describe('linkedinIdFromCandidates', () => {
  it('extracts the id from the LinkedIn job-view URL forms', () => {
    expect(linkedinIdFromCandidates([c('https://www.linkedin.com/jobs/view/3900002')])).toBe('3900002');
    expect(linkedinIdFromCandidates([c('https://www.linkedin.com/jobs/view/3900002/?trk=x')])).toBe('3900002');
    expect(linkedinIdFromCandidates([c('https://ca.linkedin.com/jobs/view/senior-ai-engineer-at-acme-4123456789?refId=a')])).toBe('4123456789');
  });
  it('ignores non-LinkedIn hosts, non job-view pages and short numbers; picks the first match among candidates', () => {
    expect(linkedinIdFromCandidates([c('https://ca.indeed.com/viewjob?jk=abc'), c('https://example.com/jobs/view/3900002'), c('https://www.linkedin.com/company/acme')])).toBeUndefined();
    expect(linkedinIdFromCandidates([c('https://notlinkedin.com/jobs/view/3900002')])).toBeUndefined();
    expect(linkedinIdFromCandidates([c('https://www.linkedin.com/jobs/view/12'), c('https://www.linkedin.com/jobs/view/5550001'), c('https://www.linkedin.com/jobs/view/5550002')])).toBe('5550001');
    expect(linkedinIdFromCandidates([c('not a url')])).toBeUndefined();
  });
});

describe('attachLinkedInRef', () => {
  const job = (): CanonicalJob => ({ provenance: {} }) as CanonicalJob;
  it('records provenance.linkedin additively', () => {
    const j = attachLinkedInRef(job(), [c('https://www.linkedin.com/jobs/view/3900002')], '2026-10-07T00:00:00Z');
    expect(j.provenance.linkedin!.value).toEqual({ jobId: '3900002' });
    expect(linkedinFromProvenance(j.provenance)).toBe('3900002');
  });
  it('skips jobs that resolved to an ATS', () => {
    const j = job();
    j.provenance.ats = { source: 'derived', method: 'derived', path: 'x', at: 'y', value: { kind: 'greenhouse' } };
    expect(attachLinkedInRef(j, [c('https://www.linkedin.com/jobs/view/3900002')], 'z').provenance.linkedin).toBeUndefined();
  });
  it('linkedinFromProvenance rejects garbage', () => {
    expect(linkedinFromProvenance(undefined)).toBeNull();
    expect(linkedinFromProvenance({ linkedin: { value: { jobId: 'x1' } } })).toBeNull();
  });
});
