// Contract between document generation (M3) and the application stages (M4/M5).
// Implemented in ./index.ts. Everything a document or drafted answer claims about the
// candidate must pass the deterministic fact guard (packages/core factGuard) first.
import type { FormField } from '@career-ops/core';
import type { Job } from '@career-ops/db';
import type { StageContext } from '../stage.ts';

export interface FactGuardFinding {
  token: string; // e.g. '40%', '2019', 'Kubernetes', 'Google'
  kind: 'number' | 'date' | 'entity' | 'credential';
  context: string; // surrounding text in the generated output
}

export interface FactGuardReport {
  ok: boolean;
  /** Claims found in the output that do not appear in cv.md / profile.yml / article-digest.md. */
  unsupported: FactGuardFinding[];
  checkedAt: string;
}

export interface PreparedDocuments {
  resumePdfPath: string; // absolute path under output/
  resumeSha256: string;
  resumeHtmlPath: string;
  coverLetterPath: string | null; // PDF, only when the form has a cover letter field
  coverLetterSha256: string | null;
  factGuard: FactGuardReport; // combined report for everything generated
  documentIds: string[]; // documents table rows
}

export interface DraftedAnswer {
  fieldId: string;
  /** null when the model could not answer from evidence, or the fact guard failed twice. */
  answer: string | null;
  citations: string[]; // e.g. ['cv.md:L23', 'evaluation:blockF.stories[1]']
  factGuard: FactGuardReport;
  llmCallId: string | null;
  reason: string; // why null, or a short note on what the draft is grounded in
}

export interface DecidedFieldAnswer {
  fieldId: string;
  /** null = nothing acceptable. */
  answer: string | null;
  basis: 'answers_file' | 'cv' | 'profile' | 'judgment' | 'conservative' | 'safe_generic';
  confidence: number;
  reason: string;
  llmCallId: string | null;
}

export interface DocumentService {
  /** Idempotent per (job, cv hash, prompt version): returns existing documents when unchanged. */
  prepareDocuments(ctx: StageContext, job: Job, opts: { needCoverLetter: boolean; applicationId: string }): Promise<PreparedDocuments>;
  /** Draft an answer for an OPEN_QUESTION field. Drafts are ALWAYS shown to the human for review. */
  draftAnswer(ctx: StageContext, job: Job, field: FormField, opts: { applicationId: string }): Promise<DraftedAnswer>;
  /** autoAnswer: decide ANY field the deterministic answers map could not (never asks the user). Optional so older fakes still work. */
  decideAnswer?(ctx: StageContext, job: Job, field: FormField, opts: { applicationId: string }): Promise<DecidedFieldAnswer>;
}
