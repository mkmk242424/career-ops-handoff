// Domain state machines. Every status change goes through @career-ops/db `transition()`,
// which validates against these tables (compare-and-set on `from`), writes history and an
// agent_events row in one transaction.

// ── Job pipeline ────────────────────────────────────────────────────────────
// Ends at SHORTLISTED / ARCHIVED. Everything after belongs to the application machine.
export const JOB_STATUSES = [
  'DISCOVERED',
  'NORMALIZED',
  'DUPLICATE',
  'VERIFIED',
  'TRIAGED',
  'REJECTED',
  'EVALUATED',
  'ARCHIVED',
  'SHORTLISTED',
  'EXPIRED',
  'BLOCKED',
  'FAILED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

const JOB_FORWARD: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  // SHORTLISTED: a link the candidate pasted into links.csv, read from its page (they chose it: no scoring)
  DISCOVERED: ['NORMALIZED', 'SHORTLISTED'],
  NORMALIZED: ['VERIFIED', 'DUPLICATE'],
  // REJECTED here = deterministic rule miss; DUPLICATE = an ATS posting arrived for an
  // aggregator copy that was already verified (the ATS record becomes the original).
  VERIFIED: ['TRIAGED', 'REJECTED', 'DUPLICATE'],
  TRIAGED: ['EVALUATED', 'REJECTED'], // REJECTED here = LOW_RELEVANCE
  EVALUATED: ['SHORTLISTED', 'ARCHIVED'],
  // Human overrides
  REJECTED: ['TRIAGED', 'EVALUATED', 'VERIFIED'], // VERIFIED = re-run rules after the posting changed
  ARCHIVED: ['SHORTLISTED'],
  SHORTLISTED: ['ARCHIVED'],
  // Terminal or human-resolvable
  DUPLICATE: [],
  EXPIRED: ['DISCOVERED'], // posting reappeared in its feed
  BLOCKED: ['VERIFIED', 'DISCOVERED'], // DISCOVERED = open a pasted link again after the human cleared the check
  FAILED: ['DISCOVERED', 'NORMALIZED', 'VERIFIED', 'TRIAGED'],
};

/** States from which a job may still fail / expire / be blocked. */
const JOB_ACTIVE: readonly JobStatus[] = ['DISCOVERED', 'NORMALIZED', 'VERIFIED', 'TRIAGED', 'EVALUATED', 'SHORTLISTED'];

export function canTransitionJob(from: JobStatus, to: JobStatus): boolean {
  if (from === to) return false;
  if (JOB_FORWARD[from].includes(to)) return true;
  if (to === 'FAILED' || to === 'BLOCKED') return JOB_ACTIVE.includes(from);
  if (to === 'EXPIRED') return from !== 'DUPLICATE';
  return false;
}

/** Job statuses that require a reason_code when entered. */
export const JOB_REASON_REQUIRED: readonly JobStatus[] = ['REJECTED', 'ARCHIVED', 'DUPLICATE', 'EXPIRED', 'BLOCKED', 'FAILED'];

// ── Application machine ─────────────────────────────────────────────────────
export const APPLICATION_STATUSES = [
  'PREPARING',
  'DOCS_READY',
  'FORM_INSPECTED',
  'FORM_FILLED',
  'NEEDS_INPUT',
  'READY_FOR_REVIEW',
  'APPROVED',
  'SUBMITTING',
  'SUBMITTED',
  'SUBMISSION_UNCONFIRMED',
  // Greenhouse emailed the candidate a security code after Submit: the filled page is parked, waiting for the code.
  'AWAITING_VERIFICATION',
  // The code was never entered: Greenhouse holds an application until it is, so it was NOT sent. Ready to send again.
  'VERIFICATION_EXPIRED',
  // failure states — terminal until a human resolves them
  'BLOCKED_CAPTCHA',
  'AUTH_REQUIRED',
  'UNSUPPORTED_FORM',
  'SITE_ERROR',
  'FAILED',
  'CANCELLED',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const APPLICATION_FAILURE_STATUSES: readonly ApplicationStatus[] = [
  'BLOCKED_CAPTCHA',
  'AUTH_REQUIRED',
  'UNSUPPORTED_FORM',
  'SITE_ERROR',
  'FAILED',
];

const APPLICATION_FORWARD: Readonly<Record<ApplicationStatus, readonly ApplicationStatus[]>> = {
  PREPARING: ['DOCS_READY'],
  DOCS_READY: ['FORM_INSPECTED'],
  FORM_INSPECTED: ['FORM_FILLED', 'NEEDS_INPUT'],
  FORM_FILLED: ['NEEDS_INPUT', 'READY_FOR_REVIEW'],
  NEEDS_INPUT: ['FORM_INSPECTED'], // human answered → re-fill
  // Human edit or approval revocation sends it back for a fresh fill + review.
  READY_FOR_REVIEW: ['APPROVED', 'FORM_INSPECTED'],
  APPROVED: ['SUBMITTING', 'READY_FOR_REVIEW'],
  // SUBMITTING never returns to APPROVED: an interrupted submit is UNCONFIRMED (never auto-retried).
  // READY_FOR_REVIEW is allowed only for a pre-click abort (package hash mismatch).
  SUBMITTING: ['SUBMITTED', 'SUBMISSION_UNCONFIRMED', 'READY_FOR_REVIEW', 'BLOCKED_CAPTCHA', 'AWAITING_VERIFICATION'],
  AWAITING_VERIFICATION: ['SUBMITTED', 'SUBMISSION_UNCONFIRMED', 'VERIFICATION_EXPIRED'],
  // DOCS_READY only when the candidate presses "Send now": each send makes Greenhouse email another code.
  VERIFICATION_EXPIRED: ['DOCS_READY', 'SUBMITTED'],
  // SUBMITTED only via confirmation evidence; DOCS_READY only via apply:resend after the attempt is VERIFIED not sent.
  SUBMISSION_UNCONFIRMED: ['SUBMITTED', 'DOCS_READY'],
  SUBMITTED: [],
  // human finished in headed browser; VERIFICATION_EXPIRED only for a security-code page verified not sent
  BLOCKED_CAPTCHA: ['FORM_INSPECTED', 'SUBMITTED', 'SUBMISSION_UNCONFIRMED', 'VERIFICATION_EXPIRED'],
  AUTH_REQUIRED: ['FORM_INSPECTED'],
  UNSUPPORTED_FORM: ['FORM_INSPECTED'],
  SITE_ERROR: ['PREPARING', 'FORM_INSPECTED'],
  FAILED: ['PREPARING', 'FORM_INSPECTED'],
  CANCELLED: [],
};

const APPLICATION_NO_FAIL: readonly ApplicationStatus[] = [
  'SUBMITTING', // must go to SUBMITTED / SUBMISSION_UNCONFIRMED, never a generic failure
  'AWAITING_VERIFICATION', // clicked: ends SUBMITTED / UNCONFIRMED / VERIFICATION_EXPIRED, never a generic failure
  'SUBMITTED',
  'SUBMISSION_UNCONFIRMED',
  'CANCELLED',
];

export function canTransitionApplication(from: ApplicationStatus, to: ApplicationStatus): boolean {
  if (from === to) return false;
  if (APPLICATION_FORWARD[from].includes(to)) return true;
  if (to === 'CANCELLED') return !['SUBMITTING', 'AWAITING_VERIFICATION', 'SUBMITTED', 'CANCELLED'].includes(from);
  if (APPLICATION_FAILURE_STATUSES.includes(to)) {
    return !APPLICATION_NO_FAIL.includes(from) && !APPLICATION_FAILURE_STATUSES.includes(from);
  }
  return false;
}

/** Stages whose leases must NEVER be re-claimed automatically after expiry. */
export const NON_RECLAIMABLE_APPLICATION_STATUSES: readonly ApplicationStatus[] = ['SUBMITTING'];

// ── Outcomes (post-submission, separate from pipeline state) ───────────────
export const OUTCOMES = ['none', 'responded', 'interview', 'offer', 'rejected', 'withdrawn'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Legacy tracker labels — the source of truth is templates/states.yml. */
export const TRACKER_LABELS = ['Evaluated', 'Applied', 'Responded', 'Interview', 'Offer', 'Rejected', 'Discarded', 'SKIP'] as const;
export type TrackerLabel = (typeof TRACKER_LABELS)[number];

export function trackerLabelFor(app: { status: ApplicationStatus | null; outcome: Outcome }, jobStatus: JobStatus): TrackerLabel {
  switch (app.outcome) {
    case 'offer': return 'Offer';
    case 'interview': return 'Interview';
    case 'responded': return 'Responded';
    case 'rejected': return 'Rejected';
    case 'withdrawn': return 'Discarded';
    case 'none': break;
  }
  if (app.status === 'SUBMITTED') return 'Applied';
  if (app.status === 'CANCELLED') return 'Discarded';
  if (jobStatus === 'ARCHIVED' || jobStatus === 'REJECTED') return 'SKIP';
  if (jobStatus === 'EXPIRED') return 'Discarded';
  return 'Evaluated';
}
