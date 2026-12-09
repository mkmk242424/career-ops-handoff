// Shared plumbing for the submit stage and the finish-in-browser CLI. NOTHING in this file clicks submit.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { and, desc, eq, isNull } from 'drizzle-orm';
import {
  FIELD_TYPES,
  FormSchema,
  type AtsAdapter,
  type FieldClass,
  type FieldFillResult,
  type ReviewPackage,
  type ResolvedField,
  type ValueSource,
} from '@career-ops/core';
import { schema, type Application, type Db } from '@career-ops/db';
import { buildReviewPackage, isFileRow, readBackMatches as appReadBackMatches } from '../application/shared.ts';

const { applicationFields, documents, jobs, artifacts } = schema;

/** The page handle the submit stage needs. W11's session manager (or a test helper) supplies it. */
export interface SubmitPage {
  /** A Playwright Page (typed loosely; adapters cast). */
  page: any;
  /** Close the page/context WITHOUT submitting anything. */
  close(): Promise<void>;
  startTrace(): Promise<void>;
  /** Stop tracing and write the zip to `path`. */
  stopTrace(path: string): Promise<void>;
}
export type OpenPage = (domain: string, opts: { headed: boolean }) => Promise<SubmitPage>;

export const sha256Hex = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
export const sha256File = (p: string): string => sha256Hex(readFileSync(p));

/** Marker that can never equal a real approved value: a field that was not filled/read back as intended. */
export const UNVERIFIED = '\u0000UNVERIFIED:';

/** documents.kind → ReviewPackage.documents key. */
export const DOC_KIND_TO_PACKAGE_KEY: Record<string, 'resume' | 'cover_letter'> = { cv_pdf: 'resume', cover_letter: 'cover_letter' };

export const fileFieldKind = (fieldId: string): 'resume' | 'cover_letter' => (fieldId.startsWith('cover') ? 'cover_letter' : 'resume');

export const normText = (s: string | null | undefined): string => (s ?? '').replace(/\r\n/g, '\n').trim();

export interface FillInputs {
  schema: FormSchema;
  values: ResolvedField[];
  /** Snapshot copies of the files that will be uploaded (hashed bytes == uploaded bytes). */
  files: { resumePath: string; coverLetterPath?: string };
  /** sha256 of each snapshot file, by package key. */
  documentShas: Record<string, string>;
  /** Final value per non-file field with a non-null final value (what the human approved). */
  finalValues: Map<string, string>;
  /** Field ids that are file uploads (covered by package.documents). */
  fileIds: Set<string>;
  cleanup(): void;
}

export class FillInputsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FillInputsError';
  }
}

export function allowedProtocols(): string[] {
  return ['https:', 'mailto:'];
}

/** Rebuild everything the adapter needs from the DB rows (application_fields, documents, review_package). */
export async function loadFillInputs(db: Db, app: Application, opts: { allowedProtocols: readonly string[] }): Promise<FillInputs> {
  const pkg = app.reviewPackage as Partial<ReviewPackage> | null;
  const applyUrl = pkg?.applyUrl;
  if (typeof applyUrl !== 'string') throw new FillInputsError('review package has no applyUrl');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(applyUrl);
  } catch {
    throw new FillInputsError(`review package applyUrl is not a URL: ${applyUrl}`);
  }
  if (!opts.allowedProtocols.includes(parsedUrl.protocol)) throw new FillInputsError(`apply URL protocol ${parsedUrl.protocol} is not allowed`);

  const [job] = await db.select({ url: jobs.url }).from(jobs).where(eq(jobs.id, app.jobId));
  if (!job) throw new FillInputsError('job row missing');
  const rows = await db.select().from(applicationFields).where(eq(applicationFields.applicationId, app.id));
  if (rows.length === 0) throw new FillInputsError('application has no stored fields');

  const docRows = await db.select().from(documents).where(eq(documents.applicationId, app.id)).orderBy(desc(documents.createdAt));
  const tmp = mkdtempSync(join(tmpdir(), 'career-ops-submit-'));
  const cleanup = () => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };
  try {
    const snapshots: Partial<Record<'resume' | 'cover_letter', string>> = {};
    const documentShas: Record<string, string> = {};
    for (const d of docRows) {
      const key = DOC_KIND_TO_PACKAGE_KEY[d.kind];
      if (!key || snapshots[key] || !d.path) continue;
      if (!existsSync(d.path)) throw new FillInputsError(`document ${d.kind} missing on disk: ${d.path}`);
      const dir = join(tmp, key);
      mkdirSync(dir);
      const dest = join(dir, basename(d.path));
      copyFileSync(d.path, dest);
      const sha = sha256File(dest);
      if (sha !== d.artifactSha) throw new FillInputsError(`document ${d.kind} changed on disk since it was generated`);
      snapshots[key] = dest;
      documentShas[key] = sha;
    }

    const types = new Set<string>(FIELD_TYPES);
    const parsed = FormSchema.safeParse({
      ats: app.ats,
      jobUrl: job.url,
      applyUrl,
      source: 'api',
      fetchedAt: new Date().toISOString(),
      fields: rows.map((r) => ({
        id: r.atsFieldId,
        label: r.label,
        type: types.has(r.type) ? r.type : 'text',
        required: r.required,
        options: r.options ?? [],
        description: null,
        group: null,
      })),
    });
    if (!parsed.success) throw new FillInputsError(`stored form is invalid: ${parsed.error.message.slice(0, 200)}`);

    const finalValues = new Map<string, string>();
    const fileIds = new Set<string>();
    const values: ResolvedField[] = rows.map((r) => {
      const isFile = isFileRow(r);
      if (isFile) fileIds.add(r.atsFieldId);
      const finalValue = r.finalValue !== null && r.finalValue.trim() === '' ? null : r.finalValue;
      let value: string | null = null;
      if (isFile) {
        if (finalValue !== null) {
          const snap = snapshots[fileFieldKind(r.atsFieldId)];
          if (!snap) throw new FillInputsError(`file field ${r.atsFieldId} has no document to upload`);
          value = snap;
        }
      } else if (finalValue !== null) {
        value = finalValue;
        finalValues.set(r.atsFieldId, finalValue);
      }
      return {
        fieldId: r.atsFieldId,
        fieldClass: r.fieldClass as FieldClass,
        value,
        valueSource: (r.valueSource ?? null) as ValueSource | null,
        citation: r.citation,
        confidence: r.confidence ?? 0,
        needsHuman: value === null && r.needsHuman,
        suggestion: null,
        reason: 'stored final value',
      };
    });

    return {
      schema: parsed.data,
      values,
      files: { resumePath: snapshots.resume ?? '', ...(snapshots.cover_letter ? { coverLetterPath: snapshots.cover_letter } : {}) },
      documentShas,
      finalValues,
      fileIds,
      cleanup,
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/** Did the DOM read-back match what we meant to type? Same rule the fill stage used. */
export function readBackMatches(field: FormSchema['fields'][number], expected: string, fr: FieldFillResult | undefined): boolean {
  if (!fr || !fr.filled || fr.error) return false;
  return appReadBackMatches({ atsFieldId: field.id, type: field.type, options: field.options }, expected, fr.readBack);
}

/**
 * The review package for what was ACTUALLY filled, built with the fill stage's own buildReviewPackage
 * (same inclusion rules). A field contributes its approved final value only if the DOM read-back proves it
 * landed; otherwise an UNVERIFIED marker (so the hash can never match). Documents contribute the sha256 of the
 * snapshot files the page really holds, again only if the upload was read back.
 */
export function buildActualPackage(app: { id: string }, inputs: FillInputs, results: FieldFillResult[]): ReviewPackage {
  const byId = new Map(results.map((r) => [r.fieldId, r]));
  const rows: Array<{ atsFieldId: string; type: string; fieldClass: string; finalValue: string | null }> = [];
  const docSha: { resume: string | null; cover: string | null } = { resume: null, cover: null };
  for (const f of inputs.schema.fields) {
    const fr = byId.get(f.id);
    if (inputs.fileIds.has(f.id)) {
      const rv = inputs.values.find((v) => v.fieldId === f.id);
      if (!rv || rv.value === null) continue;
      const key = fileFieldKind(f.id);
      const ok = !!fr && fr.filled && !fr.error && normText(fr.readBack) === basename(rv.value);
      const sha = ok ? (inputs.documentShas[key] ?? UNVERIFIED) : `${UNVERIFIED}${fr?.readBack ?? ''}`;
      if (key === 'resume') docSha.resume = sha;
      else docSha.cover = sha;
      continue;
    }
    const expected = inputs.finalValues.get(f.id);
    if (expected === undefined) continue;
    rows.push({ atsFieldId: f.id, type: f.type, fieldClass: 'x', finalValue: readBackMatches(f, expected, fr) ? expected : `${UNVERIFIED}${fr?.readBack ?? ''}` });
  }
  return buildReviewPackage({ applicationId: app.id, applyUrl: inputs.schema.applyUrl, fields: rows as never, resumeSha: docSha.resume, coverLetterSha: docSha.cover }).pkg;
}

/** Store a screenshot/trace under data/artifacts/<sha>.<ext> and register it. Returns the sha. */
export async function saveArtifact(db: Db, rootDir: string, kind: 'screenshot' | 'trace', data: Buffer, ext: string): Promise<string> {
  const sha = sha256Hex(data);
  const dir = join(rootDir, 'data', 'artifacts');
  mkdirSync(dir, { recursive: true });
  const abs = join(dir, `${sha}.${ext}`);
  if (!existsSync(abs)) writeFileSync(abs, data);
  await db
    .insert(artifacts)
    .values({ sha256: sha, kind, path: relative(rootDir, abs).replace(/\\/g, '/'), bytes: data.length })
    .onConflictDoNothing();
  return sha;
}

export function adapterNotFound(ats: string): Error {
  return new Error(`no submit adapter registered for ATS "${ats}"`);
}

export type AdapterMap = Record<string, AtsAdapter>;

/** Latest approvals row that is not revoked. */
export async function latestApproval(db: Db, applicationId: string) {
  const [row] = await db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.applicationId, applicationId), isNull(schema.approvals.revokedAt)))
    .orderBy(desc(schema.approvals.approvedAt))
    .limit(1);
  return row ?? null;
}


/**
 * Default openPage: backed by the shared per-ATS browser sessions (same mutex + persistent profile as the fill
 * stage). The session API is callback-style, so the page is held open until close()/stopTrace() releases it.
 * stopTrace() ends the session (page closed) and writes the trace zip, so call it LAST.
 */
export function openPageViaSessions(getSessions: () => { withPage<T>(key: string, fn: (page: unknown) => Promise<T>): Promise<{ value: T; screenshot: Buffer | null; trace: Buffer | null }> }): OpenPage {
  return (key) =>
    new Promise<SubmitPage>((resolve, reject) => {
      let release: () => void = () => undefined;
      const hold = new Promise<void>((r) => (release = r));
      let ended: Promise<{ trace: Buffer | null }> | null = null;
      const end = () => {
        release();
        return ended!;
      };
      ended = getSessions()
        .withPage(key, async (page) => {
          resolve({
            page,
            close: async () => void (await end().catch(() => undefined)),
            startTrace: async () => undefined, // session tracing is always on
            stopTrace: async (path) => {
              const r = await end();
              if (!r.trace) throw new Error('no trace captured');
              writeFileSync(path, r.trace);
            },
          });
          await hold;
          return null;
        })
        .then((r) => ({ trace: r.trace }));
      ended.catch(reject);
    });
}
