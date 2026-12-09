// System-of-record schema. Status columns ARE the work queue: workers claim rows via
// lease columns (lease_owner / lease_until / attempts / next_attempt_at) with SKIP LOCKED.
import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  real,
  bigserial,
  bigint,
  index,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AgentSettings, JobStatus, ApplicationStatus, Outcome, ProvenanceEntry, ReasonCode } from '@career-ops/core';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () => ts('updated_at').notNull().defaultNow();

/** Lease columns shared by every queue-backed table. */
const leaseColumns = () => ({
  leaseOwner: text('lease_owner'),
  leaseUntil: ts('lease_until'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
  lastError: text('last_error'),
});

// ── Config ──────────────────────────────────────────────────────────────────

export const settings = pgTable('settings', {
  id: integer('id').primaryKey().default(1), // single row
  value: jsonb('value').$type<AgentSettings>().notNull(),
  updatedAt: updatedAt(),
  updatedBy: text('updated_by'),
});

export const candidateProfileVersions = pgTable('candidate_profile_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  contentHash: text('content_hash').notNull().unique(), // sha256 over cv.md + profile.yml + digest + _profile.md
  cvHash: text('cv_hash').notNull(),
  snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
  gaps: jsonb('gaps').$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

/** Human-provided reusable answers (e.g. work authorization). A human decision, reused. */
export const standingAnswers = pgTable('standing_answers', {
  key: text('key').primaryKey(), // normalized question key, e.g. 'work_authorization_ca'
  question: text('question').notNull(),
  answer: text('answer').notNull(),
  fieldClass: text('field_class').notNull(),
  createdBy: text('created_by').notNull(),
  updatedAt: updatedAt(),
});

// ── Discovery ───────────────────────────────────────────────────────────────

export const jobSources = pgTable(
  'job_sources',
  {
    id: text('id').primaryKey(), // e.g. 'greenhouse:anthropic'
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    enabled: boolean('enabled').notNull().default(true),
    tosNote: text('tos_note'),
    lastRunAt: ts('last_run_at'),
    lastSuccessAt: ts('last_success_at'),
    lastResponseHash: text('last_response_hash'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    blockedUntil: ts('blocked_until'),
    lastError: text('last_error'),
    createdAt: createdAt(),
  },
  (t) => [index('job_sources_kind_idx').on(t.kind)],
);

export const blockedEvents = pgTable('blocked_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  sourceId: text('source_id').references(() => jobSources.id),
  url: text('url').notNull(),
  reason: text('reason').notNull(),
  httpStatus: integer('http_status'),
  retryAfter: ts('retry_after'),
  at: createdAt(),
});

export const companies = pgTable('companies', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  normalizedName: text('normalized_name').notNull().unique(),
  atsSlugs: jsonb('ats_slugs').$type<Record<string, string>>().notNull().default({}),
  research: jsonb('research').$type<Record<string, unknown>>(),
  researchedAt: ts('researched_at'),
  createdAt: createdAt(),
});

export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: text('source_id').notNull().references(() => jobSources.id),
    sourceJobId: text('source_job_id').notNull(),
    companyId: uuid('company_id').references(() => companies.id),
    company: text('company').notNull(),
    title: text('title').notNull(),
    normalizedTitle: text('normalized_title').notNull(),
    descriptionText: text('description_text').notNull().default(''),
    descriptionHtml: text('description_html'),
    url: text('url').notNull(),
    canonicalUrl: text('canonical_url').notNull(),
    applicationUrl: text('application_url'),
    locations: jsonb('locations').$type<string[]>().notNull().default([]),
    country: text('country'),
    remotePolicy: text('remote_policy').notNull().default('unknown'),
    employmentType: text('employment_type').notNull().default('unknown'),
    seniority: text('seniority').notNull().default('unknown'),
    salaryMin: real('salary_min'),
    salaryMax: real('salary_max'),
    currency: text('currency'),
    technologies: jsonb('technologies').$type<string[]>().notNull().default([]),
    postedAt: ts('posted_at'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    verifiedAt: ts('verified_at'),
    discoveryMethod: text('discovery_method').notNull(),
    provenance: jsonb('provenance').$type<Record<string, ProvenanceEntry>>().notNull().default({}),
    fingerprint: text('fingerprint').notNull(),
    descHash: text('desc_hash').notNull(),
    duplicateOf: uuid('duplicate_of'),
    // pipeline state + queue
    status: text('status').$type<JobStatus>().notNull().default('DISCOVERED'),
    reasonCode: text('reason_code').$type<ReasonCode>(),
    reasonDetail: text('reason_detail'),
    relevanceScore: real('relevance_score'),
    evaluationScore: real('evaluation_score'),
    priority: text('priority'), // 'high' | 'apply' | 'optional' | 'archive'
    runId: uuid('run_id'),
    ...leaseColumns(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('jobs_source_job_uq').on(t.sourceId, t.sourceJobId),
    index('jobs_queue_idx').on(t.status, t.nextAttemptAt),
    index('jobs_canonical_url_idx').on(t.canonicalUrl),
    index('jobs_fingerprint_idx').on(t.fingerprint),
    index('jobs_desc_hash_idx').on(t.descHash),
  ],
);

export const jobStatusHistory = pgTable(
  'job_status_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobId: uuid('job_id').notNull().references(() => jobs.id),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    reasonCode: text('reason_code'),
    actor: text('actor').notNull(),
    runId: uuid('run_id'),
    at: createdAt(),
  },
  (t) => [index('job_status_history_job_idx').on(t.jobId)],
);

export const jobSnapshots = pgTable('job_snapshots', {
  sha256: text('sha256').primaryKey(),
  jobId: uuid('job_id').references(() => jobs.id),
  sourceId: text('source_id').notNull(),
  payload: jsonb('payload').notNull(),
  fetchedAt: ts('fetched_at').notNull(),
});

// ── Judgment ────────────────────────────────────────────────────────────────

export const triageResults = pgTable('triage_results', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  stage: text('stage').notNull(), // 'rules' | 'llm'
  passed: boolean('passed').notNull(),
  relevance: real('relevance'),
  reasons: jsonb('reasons').$type<Array<{ code: string; detail: string }>>().notNull().default([]),
  llmCallId: uuid('llm_call_id'),
  profileVersionId: uuid('profile_version_id'),
  createdAt: createdAt(),
});

export const evaluations = pgTable('evaluations', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  profileVersionId: uuid('profile_version_id'),
  subScores: jsonb('sub_scores').$type<Record<string, unknown>>().notNull(),
  globalScore: real('global_score').notNull(), // computed by code from settings.weights
  weightsUsed: jsonb('weights_used').$type<Record<string, number>>().notNull(),
  archetype: text('archetype'),
  blocks: jsonb('blocks').$type<Record<string, unknown>>().notNull(),
  keywords: jsonb('keywords').$type<string[]>().notNull().default([]),
  reportNum: integer('report_num'),
  reportPath: text('report_path'),
  isAudit: boolean('is_audit').notNull().default(false), // sampled reject audit
  llmCallIds: jsonb('llm_call_ids').$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

// ── Application ─────────────────────────────────────────────────────────────

export const applications = pgTable(
  'applications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().unique().references(() => jobs.id),
    ats: text('ats').notNull(),
    status: text('status').$type<ApplicationStatus>().notNull().default('PREPARING'),
    reasonDetail: text('reason_detail'),
    outcome: text('outcome').$type<Outcome>().notNull().default('none'),
    trackerNum: integer('tracker_num').unique(),
    reviewPackage: jsonb('review_package').$type<Record<string, unknown>>(),
    reviewPackageHash: text('review_package_hash'),
    runId: uuid('run_id'),
    ...leaseColumns(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('applications_queue_idx').on(t.status, t.nextAttemptAt)],
);

export const applicationStatusHistory = pgTable(
  'application_status_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    applicationId: uuid('application_id').notNull().references(() => applications.id),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    reason: text('reason'),
    actor: text('actor').notNull(),
    runId: uuid('run_id'),
    at: createdAt(),
  },
  (t) => [index('application_status_history_app_idx').on(t.applicationId)],
);

export const applicationFields = pgTable(
  'application_fields',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicationId: uuid('application_id').notNull().references(() => applications.id),
    atsFieldId: text('ats_field_id').notNull(),
    label: text('label').notNull(),
    type: text('type').notNull(),
    required: boolean('required').notNull().default(false),
    options: jsonb('options').$type<Array<{ label: string; value: string }>>(),
    fieldClass: text('field_class').notNull(),
    proposedValue: text('proposed_value'),
    valueSource: text('value_source'), // 'profile' | 'cv' | 'standing_answer' | 'llm_draft' | 'human'
    citation: text('citation'),
    confidence: real('confidence'),
    needsHuman: boolean('needs_human').notNull().default(false),
    humanValue: text('human_value'),
    finalValue: text('final_value'),
    filled: boolean('filled').notNull().default(false),
    verified: boolean('verified').notNull().default(false),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('application_fields_uq').on(t.applicationId, t.atsFieldId)],
);

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().references(() => jobs.id),
    applicationId: uuid('application_id').references(() => applications.id),
    kind: text('kind').notNull(), // cv_html | cv_pdf | cover_letter | answers
    artifactSha: text('artifact_sha').notNull(),
    path: text('path'),
    idempotencyKey: text('idempotency_key').notNull().unique(), // job_id:cv_hash:prompt_version:kind
    factGuardReport: jsonb('fact_guard_report').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
);

export const approvals = pgTable('approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  applicationId: uuid('application_id').notNull().references(() => applications.id),
  packageHash: text('package_hash').notNull(),
  approver: text('approver').notNull(),
  approvedAt: ts('approved_at').notNull().defaultNow(),
  tokenHmac: text('token_hmac').notNull(),
  revokedAt: ts('revoked_at'),
});

export const submissionAttempts = pgTable(
  'submission_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicationId: uuid('application_id').notNull().references(() => applications.id),
    attemptNo: integer('attempt_no').notNull(),
    approvalId: uuid('approval_id').notNull().references(() => approvals.id),
    startedAt: ts('started_at').notNull().defaultNow(),
    clickedAt: ts('clicked_at'),
    finishedAt: ts('finished_at'),
    result: text('result'), // submitted | unconfirmed | aborted_pre_click | blocked
    evidence: jsonb('evidence').$type<Record<string, unknown>>(),
  },
  (t) => [uniqueIndex('submission_attempts_uq').on(t.applicationId, t.attemptNo)],
);

// ── Humans, runs, audit ─────────────────────────────────────────────────────

export const humanTasks = pgTable(
  'human_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: text('type').notNull(), // FIELD_DECISION | APPROVE_SUBMISSION | AUTH_REQUIRED | CAPTCHA | PROFILE_GAP | HIGH_VALUE_JOB | SOURCE_BLOCKED | SUBMISSION_UNCONFIRMED | FAILURE
    title: text('title').notNull(),
    question: text('question'),
    suggestion: text('suggestion'),
    reason: text('reason'),
    links: jsonb('links').$type<Array<{ label: string; href: string }>>().notNull().default([]),
    jobId: uuid('job_id').references(() => jobs.id),
    applicationId: uuid('application_id').references(() => applications.id),
    fieldId: uuid('field_id').references(() => applicationFields.id),
    status: text('status').notNull().default('open'), // open | done | skipped
    resolution: jsonb('resolution').$type<Record<string, unknown>>(),
    resolvedBy: text('resolved_by'),
    resolvedAt: ts('resolved_at'),
    dedupeKey: text('dedupe_key'), // at most one OPEN task per cause (partial unique index below)
    createdAt: createdAt(),
  },
  (t) => [
    index('human_tasks_status_idx').on(t.status, t.createdAt),
    uniqueIndex('human_tasks_open_dedupe_uq').on(t.dedupeKey).where(sql`status = 'open' AND dedupe_key IS NOT NULL`),
  ],
);

export const agentRuns = pgTable('agent_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  trigger: text('trigger').notNull(), // schedule | manual | startup
  mode: text('mode').notNull(), // full | discovery | evaluation | applications | links
  status: text('status').notNull().default('running'), // running | completed | failed | cancelled
  startedAt: ts('started_at').notNull().defaultNow(),
  completedAt: ts('completed_at'),
  counters: jsonb('counters').$type<Record<string, number>>().notNull().default({}),
  error: text('error'),
  /** Worker process currently executing the run; heartbeat_at is refreshed while it runs (orphan detection). */
  workerId: text('worker_id'),
  heartbeatAt: ts('heartbeat_at'),
});

export const agentEvents = pgTable(
  'agent_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ts: ts('ts').notNull().defaultNow(),
    runId: uuid('run_id'),
    jobId: uuid('job_id'),
    applicationId: uuid('application_id'),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    result: text('result').notNull(),
    summary: text('summary').notNull(),
    evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
    idempotencyKey: text('idempotency_key'),
  },
  (t) => [
    index('agent_events_ts_idx').on(t.ts),
    index('agent_events_job_idx').on(t.jobId),
    index('agent_events_run_idx').on(t.runId),
    uniqueIndex('agent_events_idem_uq').on(t.action, t.idempotencyKey).where(sql`idempotency_key IS NOT NULL`),
  ],
);

export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    role: text('role').notNull(), // fast | reasoning
    model: text('model').notNull(),
    promptId: text('prompt_id').notNull(),
    promptVersion: text('prompt_version').notNull(),
    inputHash: text('input_hash').notNull(),
    input: jsonb('input').$type<Record<string, unknown>>(),
    output: jsonb('output'),
    validation: jsonb('validation').$type<{ ok: boolean; errors?: string[] }>(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    costUsd: real('cost_usd'),
    latencyMs: integer('latency_ms'),
    jobId: uuid('job_id'),
    applicationId: uuid('application_id'),
    runId: uuid('run_id'),
    createdAt: createdAt(),
  },
  (t) => [index('llm_calls_created_idx').on(t.createdAt), index('llm_calls_job_idx').on(t.jobId), index('llm_calls_input_hash_idx').on(t.inputHash)],
);

export const artifacts = pgTable('artifacts', {
  sha256: text('sha256').primaryKey(),
  kind: text('kind').notNull(), // screenshot | trace | dom | pdf | html | raw
  path: text('path').notNull(),
  bytes: bigint('bytes', { mode: 'number' }).notNull(),
  createdAt: createdAt(),
});

export const labels = pgTable(
  'labels',
  {
    jobId: uuid('job_id').notNull().references(() => jobs.id),
    labeler: text('labeler').notNull(),
    verdict: text('verdict').notNull(), // apply | maybe | skip
    score: real('score'),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.labeler] })],
);

// ── Recruiter mail ──────────────────────────────────────────────────────────

/** One message in a recruiter conversation (in = from the recruiter, out = sent / drafted by the agent). */
export interface RecruiterMessage {
  dir: 'in' | 'out';
  at: string;
  messageId: string;
  subject: string;
  /** in: the model's one-line summary. out: what was done ("sent", "draft saved", "reply on LinkedIn"). */
  summary: string;
  kind?: string;
}

/** A conversation with one recruiter about one role (sender address + subject without Re:/Fwd:). */
export const recruiterThreads = pgTable(
  'recruiter_threads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    threadKey: text('thread_key').notNull(),
    recruiterName: text('recruiter_name'),
    recruiterEmail: text('recruiter_email').notNull(),
    agency: text('agency'),
    company: text('company'),
    role: text('role'),
    location: text('location'),
    pay: text('pay'),
    channel: text('channel').notNull().default('email'), // email | linkedin
    status: text('status').notNull().default('new'), // new | replied | needs_you | interview | skipped | closed
    fit: text('fit'), // good | weak | no
    fitReason: text('fit_reason'),
    summary: text('summary'),
    subject: text('subject').notNull(),
    jobIds: jsonb('job_ids').$type<string[]>().notNull().default([]),
    messages: jsonb('messages').$type<RecruiterMessage[]>().notNull().default([]),
    lastMessageAt: ts('last_message_at').notNull(),
    repliedAt: ts('replied_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('recruiter_threads_key_uq').on(t.threadKey), index('recruiter_threads_last_idx').on(t.lastMessageAt)],
);
