import type { CanonicalJob } from '@career-ops/core';
import { linkedinJobId } from './boards/linkedin.ts';
import type { ApplyCandidate } from './resolve-apply.ts';

/** LinkedIn job id of the first candidate that is a LinkedIn job-view URL (`/jobs/view/<id>` or `/jobs/view/<slug>-<id>`). */
export function linkedinIdFromCandidates(cands: readonly ApplyCandidate[]): string | undefined {
  for (const c of cands) {
    let host = '';
    try {
      host = new URL(c.url).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) continue;
    if (!/\/jobs\/view\//.test(c.url)) continue;
    const id = linkedinJobId(c.url);
    if (id) return id;
  }
  return undefined;
}

/**
 * Additive: records `provenance.linkedin = { jobId }` on an aggregator job whose apply candidates include a LinkedIn job
 * page, so discovery can fetch that posting through the logged-in LinkedIn source and normalize can dedupe onto it.
 * Skipped when the apply link resolved to an ATS (the first-hand ATS record wins).
 */
export function attachLinkedInRef(job: CanonicalJob, cands: readonly ApplyCandidate[], at: string): CanonicalJob {
  if (job.provenance.ats) return job;
  const jobId = linkedinIdFromCandidates(cands);
  if (jobId) job.provenance.linkedin = { source: 'derived', method: 'derived', path: 'apply candidate is a LinkedIn job page', at, value: { jobId } };
  return job;
}

/** Reads the id recorded by attachLinkedInRef() from a provenance map. */
export function linkedinFromProvenance(provenance: Record<string, unknown> | null | undefined): string | null {
  const v = (provenance?.linkedin as { value?: { jobId?: unknown } } | undefined)?.value;
  return typeof v?.jobId === 'string' && /^\d+$/.test(v.jobId) ? v.jobId : null;
}

/** How long an aggregator copy with a pending LinkedIn id waits (VERIFIED, untriaged) for the LinkedIn job before falling back to normal processing. */
export const LINKEDIN_HOLD_MS = 48 * 3_600_000;
