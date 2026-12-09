// Standing-answer keys come from the SAME function the worker uses to look answers up
// (packages/apply resolve.ts: country-scoped legal keys, placeholder rejection), so a saved
// answer is always found under the key it was saved with.
import { canonicalKeys, normalizeKey } from '@apply/resolve.ts';

export { canonicalKeys, normalizeKey };

export const standingKeyFor = (label: string): string => canonicalKeys(label)[0] ?? normalizeKey(label);

/** Reusable human decisions default to being saved; free-text drafts for one specific job do not. */
export function defaultSaveAsStanding(fieldClass: string): boolean {
  return fieldClass === 'LEGAL' || fieldClass === 'USER_DECISION';
}

export type InboxGroup = 'approve' | 'answer' | 'fix' | 'look' | 'other';
const FIX = new Set(['BLOCKED_CAPTCHA', 'CAPTCHA', 'AUTH_REQUIRED', 'APPLY_MANUALLY', 'SETUP', 'PROFILE_GAP', 'SOURCE_BROKEN', 'SOURCE_BLOCKED', 'FAILURE', 'SUBMISSION_UNCONFIRMED']);
export function inboxGroupOf(type: string): InboxGroup {
  if (type === 'APPROVE_SUBMISSION') return 'approve';
  if (type === 'FIELD_DECISION') return 'answer';
  if (FIX.has(type)) return 'fix';
  if (type === 'HIGH_VALUE_JOB') return 'look';
  return 'other';
}
