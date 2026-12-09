// The agent's stages. Jobs come in two ways and meet at SHORTLISTED:
//   found:  job-alerts + discovery (search) -> normalize (dedup) -> triage (rules + quick AI sort) -> evaluate (score)
//   pasted: links.csv -> link-intake (job row) -> link-open (read the posting)
// then planner (application row; pasted links first) -> prepare (tailored resume, answers) -> inspect -> fill
//   -> auto-approve -> submit
// plus expire (postings gone from their feed), gap-interview, mail-sync (employer replies), recruiter-mail (recruiter
// outreach: track, apply to the links they send, reply) and verification-resume (security-code pages).
import type { RowStage, TickStage } from './stage.ts';
import { discoveryStage } from './stages/discovery.ts';
import { jobAlertsStage } from './stages/job-alerts.ts';
import { expireStage } from './stages/expire.ts';
import { finishNormalizeStage, normalizeStage } from './stages/normalize.ts';
import { triageStage } from './stages/triage.ts';
import { evaluateStage } from './stages/evaluate.ts';
import { linkIntakeStage } from './stages/link-intake.ts';
import { linkOpenStage } from './stages/link-open.ts';
import { submitStage } from './stages/submit.ts';
import { autoApproveStage } from './stages/auto-approve.ts';
import { gapInterviewStage } from './stages/gap-interview.ts';
import { reportReconcileStage } from './stages/report-reconcile.ts';
import { mailSyncStage } from './stages/mail-sync.ts';
import { recruiterMailStage } from './stages/recruiter-mail.ts';
import { taskCleanupStage } from './stages/task-cleanup.ts';
import { verificationResumeStage } from './stages/verification-resume.ts';
import { APPLICATION_LLM_STAGE_NAMES, applicationRowStages, applicationTickStages as appTicks } from './stages/application/index.ts';

/** Run at the start of a full / discovery run: the job search. Job alerts first: employer boards found from Indeed /
 *  ZipRecruiter alert e-mails are scanned by discovery in the same run. */
export const tickStages: TickStage[] = [jobAlertsStage, discoveryStage, expireStage];

/** Run every scheduler step (and in full / applications runs), so a link pasted into links.csv is picked up within
 *  seconds. */
export const applicationTickStages: TickStage[] = [linkIntakeStage, ...appTicks, gapInterviewStage, mailSyncStage, recruiterMailStage, verificationResumeStage];

/** Run at the end of every run: re-render evaluation reports missing on disk, close stale tasks. */
export const finalStages: TickStage[] = [reportReconcileStage, taskCleanupStage];

/** Row stages are drained in order, repeatedly, until nothing is claimable. Submit is last: it only acts on APPROVED
 *  applications and enforces its own guards (kill switch, caps, re-fill + hash check before the click). */
export const rowStages: RowStage<'jobs' | 'applications'>[] = [
  linkOpenStage as RowStage<'jobs' | 'applications'>,
  normalizeStage as RowStage<'jobs' | 'applications'>,
  finishNormalizeStage as RowStage<'jobs' | 'applications'>,
  triageStage as RowStage<'jobs' | 'applications'>,
  evaluateStage as RowStage<'jobs' | 'applications'>,
  ...(applicationRowStages as RowStage<'jobs' | 'applications'>[]),
  autoApproveStage as RowStage<'jobs' | 'applications'>,
  submitStage as RowStage<'jobs' | 'applications'>,
];

/** Stages that need an LLM; skipped (rows wait safely) when no LLM is configured. */
export const LLM_STAGE_NAMES: readonly string[] = [triageStage.name, evaluateStage.name, ...APPLICATION_LLM_STAGE_NAMES];
