// One plain-language status per pasted link, for links-status.csv. Pure: built from the job and application rows.

export interface LinkState {
  jobStatus: string;
  jobReason: string | null;
  appStatus: string | null;
  appReason: string | null;
  outcome: string | null;
  /** An open APPLY_MANUALLY task: the posting has no form the agent can fill, so the candidate must apply. */
  manualApply?: boolean;
  /** When in the future, the row is deferred (waiting to retry). */
  retryAt?: string | Date | null;
  /** The defer/failure reason persisted on the row (`last_error`). */
  lastError?: string | null;
  now?: Date;
}

const IN_PROGRESS = new Set(['PREPARING', 'DOCS_READY', 'FORM_INSPECTED', 'FORM_FILLED', 'READY_FOR_REVIEW', 'APPROVED', 'SUBMITTING']);
/** Statuses a stage may defer and retry; human-waiting statuses (NEEDS_INPUT, AWAITING_VERIFICATION, ...) do not. */
const RETRYABLE_APP = new Set(['PREPARING', 'DOCS_READY', 'FORM_INSPECTED', 'FORM_FILLED']);
const RETRYABLE_JOB = new Set(['DISCOVERED', 'SHORTLISTED']);
const OUTCOME_TEXT: Record<string, string> = {
  interview: 'sent: they want to interview you',
  offer: 'sent: offer received',
  rejected: 'sent: rejected',
  responded: 'sent: they replied',
};

/** The defer reason when the row is waiting to retry, else null. Pure, so the CLI and its tests agree. */
export function retryWait(s: Pick<LinkState, 'appStatus' | 'jobStatus' | 'retryAt' | 'lastError' | 'now'>): string | null {
  const at = s.retryAt ? new Date(s.retryAt).getTime() : Number.NaN;
  if (!Number.isFinite(at) || at <= (s.now ?? new Date()).getTime()) return null;
  const retryable = s.appStatus ? RETRYABLE_APP.has(s.appStatus) : RETRYABLE_JOB.has(s.jobStatus);
  if (!retryable) return null;
  return s.lastError?.trim() || 'temporary problem';
}

export function linkStatusText(s: LinkState): string {
  const waiting = retryWait(s);
  if (waiting) return `waiting to retry: ${waiting}`;
  if (s.appStatus) {
    if ((s.appStatus === 'SUBMITTED' || s.appStatus === 'SUBMISSION_UNCONFIRMED') && s.outcome && OUTCOME_TEXT[s.outcome]) return OUTCOME_TEXT[s.outcome]!;
    switch (s.appStatus) {
      case 'SUBMITTED':
        return 'sent';
      case 'SUBMISSION_UNCONFIRMED':
        return 'sent (no confirmation yet)';
      case 'AWAITING_VERIFICATION':
        return 'needs you: paste the security code from your email into the dashboard';
      case 'VERIFICATION_EXPIRED':
        return 'needs you: security code expired, use "Send now" in the dashboard';
      case 'BLOCKED_CAPTCHA':
        return 'needs you: the site shows a CAPTCHA, finish it yourself (link in the dashboard)';
      case 'NEEDS_INPUT':
        return 'needs you: answer a question in the dashboard';
      case 'READY_FOR_REVIEW':
        return 'ready for review';
      case 'UNSUPPORTED_FORM':
        return 'needs you: apply yourself (the posting has no form the agent can fill)';
      case 'AUTH_REQUIRED':
        return 'needs you: sign in to the site (link in the dashboard)';
      case 'CANCELLED':
      case 'FAILED':
        return `not sent: ${(s.appReason ?? 'stopped').replace(/^skipped:\s*/i, '')}`;
    }
    if (IN_PROGRESS.has(s.appStatus)) return 'applying';
    return s.appStatus.toLowerCase();
  }
  // No application row (an unsupported ATS is parked before one is created): the open task is the truth, not "queued".
  if (s.manualApply) return 'needs you: apply yourself (the posting has no form the agent can fill)';
  switch (s.jobStatus) {
    case 'DISCOVERED':
      return 'queued: opening the link';
    case 'SHORTLISTED':
      return 'queued: about to apply';
    case 'BLOCKED':
      return `needs you: ${s.jobReason ?? 'the site asked for a sign-in or human check'} (open the link yourself, then run npm run connect -- <board> --resume)`;
    case 'FAILED':
      return `failed: ${s.jobReason ?? 'could not read the posting'}`;
    case 'DUPLICATE':
      return 'duplicate of another link';
    default:
      return s.jobStatus.toLowerCase();
  }
}
