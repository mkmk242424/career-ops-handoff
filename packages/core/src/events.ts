// Append-only audit vocabulary. agent_events.action must be one of these.

export const EVENT_ACTIONS = [
  // runs
  'RUN_STARTED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  // discovery
  'SOURCE_SCANNED',
  'SOURCE_BLOCKED',
  'SOURCE_ERROR',
  'JOB_DISCOVERED',
  'JOB_UPDATED',
  'JOB_NORMALIZED',
  'JOB_DEDUPLICATED',
  'JOB_VERIFIED',
  'JOB_EXPIRED',
  // judgment
  'JOB_RULE_REJECTED',
  'JOB_TRIAGED',
  'JOB_EVALUATED',
  'JOB_SHORTLISTED',
  'JOB_ARCHIVED',
  'REPORT_CREATED',
  'LLM_CALL',
  'LLM_OUTPUT_REJECTED',
  'BUDGET_EXCEEDED',
  // documents & application
  'DOCUMENT_CREATED',
  'FACT_GUARD_FAILED',
  'APPLICATION_STARTED',
  'FORM_INSPECTED',
  'FIELD_FILLED',
  'DOCUMENT_UPLOADED',
  'HUMAN_REVIEW_REQUIRED',
  'HUMAN_TASK_RESOLVED',
  'HUMAN_APPROVED',
  'AUTO_APPROVED',
  'MAIL_RECEIVED',
  'MAIL_CHECKED',
  'INBOX_MAIL',
  'RECRUITER_MAIL',
  'RECRUITER_REPLY_SENT',
  'RECRUITER_REPLY_DRAFTED',
  'APPROVAL_REVOKED',
  'SUBMIT_ATTEMPT_STARTED',
  'SUBMIT_CLICKED',
  'APPLICATION_SUBMITTED',
  'SUBMISSION_CONFIRMED',
  'SUBMISSION_UNCONFIRMED',
  'APPLICATION_FAILED',
  'OUTCOME_UPDATED',
  // generic
  'SETTINGS_CHANGED',
  'STATUS_CHANGED',
  'LEASE_EXPIRED',
  'ERROR',
] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];

export const EVENT_RESULTS = ['ok', 'skipped', 'rejected', 'blocked', 'error'] as const;
export type EventResult = (typeof EVENT_RESULTS)[number];

/** `stage:<name>` for workers, `human:<id>` for the user, `system` for scheduler/integrity. */
export type Actor = `stage:${string}` | `human:${string}` | 'system';

export interface EventInput {
  runId?: string | null;
  jobId?: string | null;
  applicationId?: string | null;
  actor: Actor;
  action: EventAction;
  result: EventResult;
  /** Short human-readable line for the activity feed. */
  summary: string;
  /** Structured details; artifact references as { artifacts: [sha256, ...] }. */
  evidence?: Record<string, unknown>;
  /** When set, (action, idempotencyKey) is unique — re-emitting is a no-op. */
  idempotencyKey?: string;
}
