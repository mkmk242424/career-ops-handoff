// READY_FOR_REVIEW -> APPROVED by policy (settings.autoApprove), instead of one human click per application.
// The approval is the same HMAC token the dashboard mints (approver 'auto:policy'), so the submit stage
// verifies it exactly like a human approval: re-fill, re-hash against the package, then click.
// Policy: package hash intact, and never re-approve an application whose earlier auto-approval was sent back (that one
// waits for the human). A job the search found also needs score >= thresholds.shortlist and a posting within
// maxJobAgeDays; a pasted link (the candidate picked it) needs neither.
import { and, eq, isNotNull, like } from 'drizzle-orm';
import { mintApprovalToken, packageHash, type ReviewPackage } from '@career-ops/core';
import { resolveHumanTask, schema, transitionApplication, type Application } from '@career-ops/db';
import { DeferError, type RowStage } from '../stage.ts';
import { isStaleFoundJob, skipStale } from './application/prepare.ts';
import { isPastedLink } from './link-intake.ts';

const { approvals, humanTasks, jobs } = schema;

export const AUTO_APPROVER = 'auto:policy';
const ACTOR = 'stage:auto-approve' as const;
const HOLD_MS = 24 * 3600_000; // left for the human: look again tomorrow (a manual approval moves it on regardless)

export interface AutoApproveDeps {
  getSecret?: () => string | undefined;
  now?: () => Date;
  /** Run-scoped: approve even when settings.autoApprove is off. Used by `apply:url`, which was asked to send this one job. */
  force?: boolean;
  /** Approval identity recorded in the HMAC. Default `auto:policy`; the CLI uses `cli:apply-url`. */
  approver?: string;
}

export function createAutoApproveStage(deps: AutoApproveDeps = {}): RowStage<'applications'> {
  const secretOf = deps.getSecret ?? (() => process.env.APPROVAL_HMAC_SECRET);
  const nowOf = deps.now ?? (() => new Date());
  const approver = deps.approver ?? AUTO_APPROVER;
  return {
    name: 'auto-approve',
    table: 'applications',
    input: 'READY_FOR_REVIEW',
    batchSize: 5,
    leaseMs: 60_000,
    enabled: (s) => s.stages.applications && (deps.force === true || s.autoApprove),

    async process(app: Application, ctx) {
      const hold = (why: string) => {
        throw new DeferError(`left for review: ${why}`, HOLD_MS);
      };
      const [job] = await ctx.db.select().from(jobs).where(eq(jobs.id, app.jobId));
      if (!job) return hold('job row missing');

      const now = nowOf();
      // A job the search found must still be fresh and scored at least thresholds.shortlist; a pasted link was chosen
      // by the candidate, so neither applies.
      const score = job.evaluationScore;
      if (!isPastedLink(job)) {
        if (isStaleFoundJob(job, ctx.settings.maxJobAgeDays, now)) {
          await skipStale(ctx, app, job, 'READY_FOR_REVIEW', ACTOR);
          return;
        }
        // apply-to-all: the rules already decided; there is no AI score to compare.
        if (ctx.settings.jobSelection !== 'all' && (score === null || score < ctx.settings.thresholds.shortlist)) return hold(`score ${score ?? '?'} below ${ctx.settings.thresholds.shortlist}`);
      }

      const pkg = app.reviewPackage as unknown as ReviewPackage | null;
      if (!pkg || !app.reviewPackageHash || packageHash(pkg) !== app.reviewPackageHash) return hold('review package missing or altered');

      const sentBack = await ctx.db
        .select({ id: approvals.id })
        .from(approvals)
        .where(and(eq(approvals.applicationId, app.id), eq(approvals.approver, approver), isNotNull(approvals.revokedAt)))
        .limit(1);
      if (sentBack.length > 0) return hold('an earlier automatic approval was sent back');

      const secret = secretOf();
      if (!secret || secret.length < 32) throw new DeferError('APPROVAL_HMAC_SECRET missing', 15 * 60_000);
      const approvedAt = new Date(now.getTime());
      const tokenHmac = mintApprovalToken(secret, { applicationId: app.id, packageHash: app.reviewPackageHash, approver, approvedAt: approvedAt.toISOString() });

      await ctx.db.transaction(async (tx) => {
        const [ins] = await tx
          .insert(approvals)
          .values({ applicationId: app.id, packageHash: app.reviewPackageHash!, approver, approvedAt, tokenHmac })
          .returning({ id: approvals.id });
        await transitionApplication(tx, {
          applicationId: app.id,
          from: 'READY_FOR_REVIEW',
          to: 'APPROVED',
          actor: ACTOR,
          runId: ctx.runId,
          action: 'AUTO_APPROVED',
          summary: `Auto-approved ${job.company} — ${job.title} (${score !== null ? `score ${score.toFixed(1)}, ` : ''}package ${app.reviewPackageHash!.slice(0, 12)})`,
          evidence: { packageHash: app.reviewPackageHash, approvalId: ins!.id, score },
        });
        const open = await tx
          .select({ id: humanTasks.id })
          .from(humanTasks)
          .where(and(eq(humanTasks.applicationId, app.id), eq(humanTasks.status, 'open'), like(humanTasks.dedupeKey, 'approve:%')));
        for (const t of open) await resolveHumanTask(tx, t.id, { resolution: { approvalId: ins!.id, approver }, by: ACTOR, status: 'done' });
      });
    },
  };
}

export const autoApproveStage = createAutoApproveStage();
