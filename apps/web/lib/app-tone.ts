import type { Tone } from '@/components/ui';

export const APP_TONE: Record<string, Tone> = {
  READY_FOR_REVIEW: 'info',
  APPROVED: 'violet',
  SUBMITTING: 'violet',
  SUBMITTED: 'ok',
  NEEDS_INPUT: 'rejected',
  SUBMISSION_UNCONFIRMED: 'error',
  AWAITING_VERIFICATION: 'info',
  VERIFICATION_EXPIRED: 'rejected',
  FAILED: 'error',
  SITE_ERROR: 'error',
  BLOCKED_CAPTCHA: 'blocked',
  AUTH_REQUIRED: 'blocked',
  UNSUPPORTED_FORM: 'blocked',
  CANCELLED: 'skipped',
};
