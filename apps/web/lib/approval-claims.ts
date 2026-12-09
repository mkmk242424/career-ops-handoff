// Pure helpers for the approval contract (W12 verifies exactly these claims).
import { mintApprovalToken, type ApprovalClaims } from '@career-ops/core';

export const APPROVER = 'human:dashboard';

/** `approvedAt` must be a JS Date with ms precision; the SAME Date is stored in approvals.approved_at. */
export function buildApprovalClaims(input: { applicationId: string; packageHash: string; approvedAt: Date }): ApprovalClaims {
  return {
    applicationId: input.applicationId,
    packageHash: input.packageHash,
    approver: APPROVER,
    approvedAt: input.approvedAt.toISOString(),
  };
}

export function mintFor(secret: string | undefined, input: { applicationId: string; packageHash: string; approvedAt: Date }): string {
  if (!secret || secret.length < 32) throw new Error('APPROVAL_HMAC_SECRET is missing or shorter than 32 characters. Run `npm start` once to generate it.');
  return mintApprovalToken(secret, buildApprovalClaims(input));
}

export type ApproveCheck = { ok: true } | { ok: false; error: string };

/** Gate evaluated inside the server action right before approving. */
export function checkApprovable(i: { status: string; storedHash: string | null; shownHash: string; reviewed: boolean }): ApproveCheck {
  if (!i.reviewed) return { ok: false, error: 'Tick "I have reviewed this application" first.' };
  if (i.status !== 'READY_FOR_REVIEW') return { ok: false, error: `Application is ${i.status}, not READY_FOR_REVIEW. Reload the page.` };
  if (!i.storedHash) return { ok: false, error: 'This application has no review package yet.' };
  if (i.storedHash !== i.shownHash) return { ok: false, error: 'The application changed since you opened this page. Reload and review it again.' };
  return { ok: true };
}

export const shortHash = (h: string | null | undefined) => (h ? h.slice(0, 12) : '-');
