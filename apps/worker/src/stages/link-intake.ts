// Link intake (tick): every new link in links.csv becomes a job, and links-status.csv is rewritten with each link's
// progress. links.csv belongs to the candidate (the agent only creates it, empty, when it is missing).
// The posting itself is read by the link-open stage; this stage does no network work.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Actor } from '@career-ops/core';
import { emitEvent, schema, type Db } from '@career-ops/db';
import { classifyLink, type ClassifiedLink } from '../links/classify.ts';
import { formatStatusCsv, LINKS_TEMPLATE, parseLinksCsv, type LinkStatusRow } from '../links/csv.ts';
import { linkStatusText } from '../links/status-text.ts';
import type { StageContext, TickStage } from '../stage.ts';

export const LINK_SOURCE_ID = 'manual:links';

/** A job the candidate pasted (links.csv), as opposed to one the search found: no score, age or market filters. */
export const isPastedLink = (job: { sourceId?: string | null }): boolean => job.sourceId === LINK_SOURCE_ID;
export const LINKS_FILE = 'links.csv';
export const STATUS_FILE = 'links-status.csv';
export const LINK_PLACEHOLDER = '(reading the link)';
const ACTOR = 'stage:link-intake' as const;
const PLACEHOLDER = LINK_PLACEHOLDER;

/** Excel keeps a file it has open locked for writing; reading may also fail for a moment. */
function readShared(path: string): string | null {
  for (let i = 0; i < 3; i++) {
    try {
      return readFileSync(path, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
  }
  return null;
}

async function ensureSource(db: Db): Promise<void> {
  await db
    .insert(schema.jobSources)
    .values({ id: LINK_SOURCE_ID, kind: 'manual', name: 'Pasted links (links.csv)', config: {}, enabled: true })
    .onConflictDoNothing();
}

export interface EnqueueLinkOptions {
  /** Free-text note from links.csv (or `apply:url --note`). Kept in provenance only. */
  note?: string;
  /** 1-based row in links.csv, for the event summary. Omitted by the CLI. */
  row?: number;
  runId?: string | null;
  /** Who added the link, e.g. 'human:apply-url'. Defaults to the CSV intake stage. */
  actor?: Actor;
}

export type EnqueueLinkResult =
  | { ok: true; jobId: string; created: boolean; link: ClassifiedLink }
  | { ok: false; reason: string };

/**
 * Insert one pasted link as a job (no network, never writes links.csv). Reused by links.csv intake and
 * `npm run apply:url`. Dedupes on (manual:links, classified key): the same posting pasted twice is one job.
 */
export async function enqueueLink(db: Db, rawUrl: string, opts: EnqueueLinkOptions = {}): Promise<EnqueueLinkResult> {
  const link = classifyLink(rawUrl);
  if (!link) return { ok: false, reason: 'not an http(s) job link' };
  await ensureSource(db);
  const rows = await db
    .insert(schema.jobs)
    .values({
      sourceId: LINK_SOURCE_ID,
      sourceJobId: link.key,
      company: PLACEHOLDER,
      title: PLACEHOLDER,
      normalizedTitle: '',
      url: link.url,
      canonicalUrl: link.url,
      discoveryMethod: `link:${link.kind}`,
      fingerprint: link.key,
      descHash: link.key,
      status: 'DISCOVERED',
      provenance: { pasted: { source: LINK_SOURCE_ID, method: 'manual', at: new Date().toISOString(), value: { row: opts.row ?? null, note: opts.note ?? '', url: rawUrl } } } as never,
    })
    .onConflictDoNothing({ target: [schema.jobs.sourceId, schema.jobs.sourceJobId] })
    .returning({ id: schema.jobs.id });
  let jobId = rows[0]?.id;
  const created = jobId !== undefined;
  if (!jobId) {
    const [existing] = await db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.sourceId, LINK_SOURCE_ID), eq(schema.jobs.sourceJobId, link.key)))
      .limit(1);
    if (!existing) return { ok: false, reason: 'could not insert or find the job row' };
    jobId = existing.id;
  }
  if (created) {
    await emitEvent(db, {
      runId: opts.runId ?? null,
      jobId,
      actor: opts.actor ?? ACTOR,
      action: 'JOB_DISCOVERED',
      result: 'ok',
      summary: opts.row !== undefined ? `Link added from ${LINKS_FILE} (row ${opts.row}): ${link.kind}` : `Link added: ${link.kind}`,
      evidence: { url: link.url, kind: link.kind, ...(opts.note ? { note: opts.note } : {}) },
    });
  }
  return { ok: true, jobId, created, link };
}

export async function ingestLinks(ctx: StageContext): Promise<{ new: number; known: number; invalid: number }> {
  const counters = { new: 0, known: 0, invalid: 0 };
  const path = join(ctx.rootDir, LINKS_FILE);
  if (!existsSync(path)) {
    writeFileSync(path, LINKS_TEMPLATE);
    return counters;
  }
  const text = readShared(path);
  if (text === null) return counters;
  const seen = new Set<string>();
  for (const pasted of parseLinksCsv(text)) {
    const link = classifyLink(pasted.url);
    if (!link) {
      counters.invalid++;
      continue;
    }
    if (seen.has(link.key)) continue;
    seen.add(link.key);
    const r = await enqueueLink(ctx.db, pasted.url, { row: pasted.row, note: pasted.note, runId: ctx.runId });
    if (!r.ok) {
      counters.invalid++;
      continue;
    }
    if (r.created) counters.new++;
    else counters.known++;
  }
  return counters;
}

export async function linkStatusRows(ctx: StageContext): Promise<LinkStatusRow[]> {
  const rows = await ctx.db
    .select({
      jobId: schema.jobs.id,
      url: schema.jobs.url,
      company: schema.jobs.company,
      title: schema.jobs.title,
      jobStatus: schema.jobs.status,
      jobReason: schema.jobs.reasonDetail,
      jobUpdated: schema.jobs.updatedAt,
      appStatus: schema.applications.status,
      appReason: schema.applications.reasonDetail,
      outcome: schema.applications.outcome,
      appUpdated: schema.applications.updatedAt,
      appRetryAt: schema.applications.nextAttemptAt,
      appError: schema.applications.lastError,
      jobRetryAt: schema.jobs.nextAttemptAt,
      jobError: schema.jobs.lastError,
    })
    .from(schema.jobs)
    .leftJoin(schema.applications, eq(schema.applications.jobId, schema.jobs.id))
    .where(eq(schema.jobs.sourceId, LINK_SOURCE_ID))
    .orderBy(schema.jobs.createdAt);
  const ids = rows.map((r) => r.jobId);
  const docs = ids.length
    ? await ctx.db
        .select({ jobId: schema.documents.jobId, id: schema.documents.id })
        .from(schema.documents)
        .where(and(inArray(schema.documents.jobId, ids), eq(schema.documents.kind, 'cv_pdf')))
        .orderBy(desc(schema.documents.createdAt))
    : [];
  const resume = new Map<string, string>();
  for (const d of docs) if (!resume.has(d.jobId)) resume.set(d.jobId, d.id);
  // An unsupported ATS is parked with an APPLY_MANUALLY task before any application row exists: the task, not the
  // still-SHORTLISTED job, is what the status line must report.
  const manual = ids.length
    ? await ctx.db
        .select({ jobId: schema.humanTasks.jobId })
        .from(schema.humanTasks)
        .where(and(inArray(schema.humanTasks.jobId, ids), eq(schema.humanTasks.type, 'APPLY_MANUALLY'), eq(schema.humanTasks.status, 'open')))
    : [];
  const manualApply = new Set(manual.map((t) => t.jobId).filter((id): id is string => id !== null));
  const port = process.env.WEB_PORT ?? '3000';
  return rows.map((r) => ({
    url: r.url,
    company: r.company === PLACEHOLDER ? '' : r.company,
    role: r.title === PLACEHOLDER ? '' : r.title,
    status: linkStatusText({ ...r, manualApply: manualApply.has(r.jobId), retryAt: r.appStatus ? r.appRetryAt : r.jobRetryAt, lastError: r.appStatus ? r.appError : r.jobError }),
    updated: (r.appUpdated ?? r.jobUpdated).toISOString().slice(0, 16).replace('T', ' '),
    resume: resume.has(r.jobId) ? `http://127.0.0.1:${port}/files/document/${resume.get(r.jobId)}` : '',
  }));
}

/** Rewrite links-status.csv; skipped (not an error) while Excel holds it open. */
export async function writeLinkStatus(ctx: StageContext): Promise<boolean> {
  const out = formatStatusCsv(await linkStatusRows(ctx));
  const path = join(ctx.rootDir, STATUS_FILE);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, out);
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

export const linkIntakeStage: TickStage = {
  name: 'link-intake',
  enabled: (s) => s.stages.applications,
  async tick(ctx) {
    const c = await ingestLinks(ctx);
    const written = await writeLinkStatus(ctx);
    if (c.invalid > 0) ctx.log(`${LINKS_FILE}: ${c.invalid} row(s) are not job links and were ignored`);
    return { counters: { links_new: c.new, links_known: c.known, links_invalid: c.invalid, status_written: written ? 1 : 0 } };
  },
};
