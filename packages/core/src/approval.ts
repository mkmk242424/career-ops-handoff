import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Human approval is bound to the EXACT content that will be submitted.
// review package = canonical JSON of {applicationId, applyUrl, final field values, document hashes}.
// Approve → the web process mints HMAC(secret, applicationId|packageHash|approver|approvedAt).
// Submit stage → recomputes the package from what it actually re-filled, re-hashes, and verifies
// the HMAC; any difference aborts BEFORE the click. LLM workers never see the secret.

export interface ReviewPackage {
  applicationId: string;
  applyUrl: string;
  /** fieldId → final value ('' for intentionally empty). Only fields that will be submitted. */
  fields: Record<string, string>;
  /** kind → sha256 of the file that will be uploaded (resume, cover_letter). */
  documents: Record<string, string>;
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function packageHash(pkg: ReviewPackage): string {
  return createHash('sha256').update(canonicalJson(pkg)).digest('hex');
}

export interface ApprovalClaims {
  applicationId: string;
  packageHash: string;
  approver: string; // 'human:dashboard'
  approvedAt: string; // ISO
}

const message = (c: ApprovalClaims) => [c.applicationId, c.packageHash, c.approver, c.approvedAt].join('|');

export function mintApprovalToken(secret: string, claims: ApprovalClaims): string {
  if (!secret || secret.length < 32) throw new Error('APPROVAL_HMAC_SECRET must be at least 32 characters');
  return createHmac('sha256', secret).update(message(claims)).digest('hex');
}

export function verifyApprovalToken(secret: string, claims: ApprovalClaims, token: string): boolean {
  if (!secret || secret.length < 32 || !/^[0-9a-f]{64}$/.test(token)) return false;
  const expected = Buffer.from(mintApprovalToken(secret, claims), 'hex');
  const given = Buffer.from(token, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
