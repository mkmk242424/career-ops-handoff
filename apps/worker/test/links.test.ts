import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, transitionJob, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { classifyLink, googleJobId, linkKind } from '../src/links/classify.ts';
import { formatStatusCsv, parseLinksCsv, splitCsvLine } from '../src/links/csv.ts';
import { googleApplyLinks } from '../src/links/read-page.ts';
import { linkStatusText } from '../src/links/status-text.ts';
import { ingestLinks, enqueueLink, LINK_SOURCE_ID, linkIntakeStage } from '../src/stages/link-intake.ts';
import { makeCtx } from './helpers.ts';

describe('classifyLink', () => {
  it('knows the four boards and direct employer links', () => {
    expect(linkKind('https://www.linkedin.com/jobs/view/4475706427/')).toBe('linkedin');
    expect(linkKind('https://ca.indeed.com/viewjob?jk=0123456789abcdef')).toBe('indeed');
    expect(linkKind('https://www.ziprecruiter.ca/c/Acme/Job/AI-Engineer/-in-Toronto,ON?jid=abc123')).toBe('ziprecruiter');
    expect(linkKind('https://www.google.com/search?q=ai+engineer&ibp=htl;jobs#htidocid=xyz')).toBe('google');
    expect(linkKind('https://job-boards.greenhouse.io/acme/jobs/123')).toBe('direct');
    expect(linkKind('not a url')).toBeNull();
    expect(linkKind('ftp://example.com/x')).toBeNull();
  });

  it('one key per posting, whatever the tracking noise', () => {
    const a = classifyLink('https://www.linkedin.com/jobs/view/senior-ai-engineer-at-acme-4475706427?refId=abc&trackingId=x')!;
    const b = classifyLink('https://www.linkedin.com/jobs/search/?currentJobId=4475706427&keywords=ai')!;
    expect(a.key).toBe('linkedin:4475706427');
    expect(b.key).toBe(a.key);
    expect(a.url).toBe('https://www.linkedin.com/jobs/view/4475706427/');
    const i1 = classifyLink('https://ca.indeed.com/viewjob?jk=0123456789abcdef&from=serp')!;
    const i2 = classifyLink('https://ca.indeed.com/jobs?q=ai&vjk=0123456789abcdef')!;
    expect(i1.key).toBe('indeed:0123456789abcdef');
    expect(i2.key).toBe(i1.key);
    expect(i1.url).toBe('https://ca.indeed.com/viewjob?jk=0123456789abcdef');
    expect(classifyLink('https://www.ziprecruiter.com/c/Acme/Job/AI-Engineer/-in-Remote?jid=abc123')!.key).toBe('ziprecruiter:abc123');
    expect(googleJobId('https://www.google.com/search?q=x&ibp=htl;jobs#htidocid=Doc123%3D%3D')).toBe('Doc123==');
    const d = classifyLink('https://jobs.lever.co/acme/1234-abcd?lever-source=LinkedIn&utm_campaign=x')!;
    expect(d.key).toBe('direct:https://jobs.lever.co/acme/1234-abcd');
    expect(classifyLink('https://acme.com/careers/job?gh_jid=55&utm=1')!.key).toBe('direct:https://acme.com/careers/job?gh_jid=55');
  });
});

describe('links.csv', () => {
  it('reads a plain list, a header, quotes, notes, comments and Excel noise', () => {
    const text = '﻿url,note\r\n# my links\r\nhttps://a.test/1\r\n"https://b.test/2?x=1,2",dream job\r\n;https://c.test/3;"note, with comma"\r\n\r\nnot a link\r\n';
    expect(parseLinksCsv(text)).toEqual([
      { url: 'https://a.test/1', note: '', row: 3 },
      { url: 'https://b.test/2?x=1,2', note: 'dream job', row: 4 },
      { url: 'https://c.test/3', note: 'note, with comma', row: 5 },
    ]);
    expect(splitCsvLine('"a ""quoted"" cell",b')).toEqual(['a "quoted" cell', 'b']);
  });

  it('writes a status file Excel opens', () => {
    const out = formatStatusCsv([{ url: 'https://a.test/1', company: 'Acme, Inc.', role: 'AI "Lead"', status: 'sent', updated: '2026-10-10 09:00', resume: '' }]);
    expect(out).toBe('url,company,role,status,updated,resume\r\nhttps://a.test/1,"Acme, Inc.","AI ""Lead""",sent,2026-10-10 09:00,\r\n');
  });
});

describe('linkStatusText', () => {
  const base = { jobStatus: 'SHORTLISTED', jobReason: null, appStatus: null, appReason: null, outcome: null };
  it('says what happened, plainly', () => {
    expect(linkStatusText({ ...base, jobStatus: 'DISCOVERED' })).toBe('queued: opening the link');
    expect(linkStatusText({ ...base, appStatus: 'FORM_FILLED' })).toBe('applying');
    expect(linkStatusText({ ...base, appStatus: 'SUBMITTED' })).toBe('sent');
    expect(linkStatusText({ ...base, appStatus: 'SUBMITTED', outcome: 'interview' })).toBe('sent: they want to interview you');
    expect(linkStatusText({ ...base, appStatus: 'AWAITING_VERIFICATION' })).toMatch(/^needs you: paste the security code/);
    expect(linkStatusText({ ...base, appStatus: 'CANCELLED', appReason: 'skipped: requires a GitHub profile' })).toBe('not sent: requires a GitHub profile');
    expect(linkStatusText({ ...base, jobStatus: 'BLOCKED', jobReason: 'Indeed showed a human check (captcha)' })).toMatch(/^needs you: Indeed showed a human check/);
  });

  it('says "ready for review" for a filled form, and "apply yourself" when there is no form to fill', () => {
    expect(linkStatusText({ ...base, appStatus: 'READY_FOR_REVIEW' })).toBe('ready for review');
    expect(linkStatusText({ ...base, appStatus: 'UNSUPPORTED_FORM' })).toBe('needs you: apply yourself (the posting has no form the agent can fill)');
  });

  it('an open APPLY_MANUALLY task on a job with no application row says "apply yourself", never "queued"', () => {
    // The planner parks an unsupported ATS before any application row exists; the job stays SHORTLISTED.
    expect(linkStatusText({ ...base, jobStatus: 'SHORTLISTED' })).toBe('queued: about to apply');
    expect(linkStatusText({ ...base, jobStatus: 'SHORTLISTED', manualApply: true })).toBe('needs you: apply yourself (the posting has no form the agent can fill)');
    expect(linkStatusText({ ...base, jobStatus: 'DISCOVERED', manualApply: true })).toBe('needs you: apply yourself (the posting has no form the agent can fill)');
    // An application row still wins: its own status is the truth once the agent got that far.
    expect(linkStatusText({ ...base, appStatus: 'SUBMITTED', manualApply: true })).toBe('sent');
    expect(linkStatusText({ ...base, manualApply: false })).toBe('queued: about to apply');
  });

  it('says why a deferred row is waiting to retry', () => {
    const now = new Date('2026-11-14T12:00:00Z');
    const retryAt = new Date('2026-11-14T12:05:00Z');
    expect(linkStatusText({ ...base, appStatus: 'PREPARING', retryAt, lastError: 'provider 503: the model is overloaded', now })).toBe(
      'waiting to retry: provider 503: the model is overloaded',
    );
    expect(linkStatusText({ ...base, jobStatus: 'DISCOVERED', retryAt, lastError: 'Indeed showed a human check', now })).toBe(
      'waiting to retry: Indeed showed a human check',
    );
    // Due again (or a status a stage does not defer): the normal text, not a stale "waiting".
    expect(linkStatusText({ ...base, appStatus: 'PREPARING', retryAt: new Date('2026-11-14T11:59:00Z'), lastError: 'x', now })).toBe('applying');
    expect(linkStatusText({ ...base, appStatus: 'READY_FOR_REVIEW', retryAt, lastError: 'x', now })).toBe('ready for review');
  });
});

describe('googleApplyLinks', () => {
  it('prefers the employer ATS over job-board copies and never returns Google or board links', () => {
    const html = `<div>
      <a href="https://www.linkedin.com/jobs/view/1">Apply on LinkedIn</a>
      <a href="https://www.google.com/url?url=https%3A%2F%2Fwww.example-jobs.test%2Fjob%2F9">Apply on Example Jobs</a>
      <a href="https://job-boards.greenhouse.io/acme/jobs/123">Apply on Greenhouse</a>
      <a href="https://acme.test/about">About Acme</a>
    </div>`;
    expect(googleApplyLinks(html)).toEqual(['https://job-boards.greenhouse.io/acme/jobs/123', 'https://www.example-jobs.test/job/9']);
  });
});

describe('link intake stage', () => {
  let db: Db;
  let close: () => Promise<void>;
  let root: string;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
    root = mkdtempSync(join(tmpdir(), 'links-'));
  });
  afterEach(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });

  it('enqueueLink adds one job per posting without touching links.csv', async () => {
    const first = await enqueueLink(db, 'https://www.linkedin.com/jobs/view/4475706427/?trackingId=abc', { note: 'first' });
    expect(first).toMatchObject({ ok: true, created: true, link: { kind: 'linkedin', key: 'linkedin:4475706427' } });
    if (!first.ok) throw new Error('expected a job');
    expect(existsSync(join(root, 'links.csv'))).toBe(false);

    const second = await enqueueLink(db, 'https://www.linkedin.com/jobs/search/?currentJobId=4475706427');
    expect(second).toMatchObject({ ok: true, created: false, jobId: first.jobId });

    const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.sourceId, LINK_SOURCE_ID));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.sourceJobId).toBe('linkedin:4475706427');
    expect(await enqueueLink(db, 'not a link')).toEqual({ ok: false, reason: 'not an http(s) job link' });
  });

  it('creates links.csv when missing, then adds each new link once and writes links-status.csv', async () => {
    const ctx = makeCtx(db, { rootDir: root });
    expect(await ingestLinks(ctx)).toEqual({ new: 0, known: 0, invalid: 0 });
    expect(readFileSync(join(root, 'links.csv'), 'utf-8')).toMatch(/^url,note/);

    writeFileSync(
      join(root, 'links.csv'),
      'url,note\nhttps://www.linkedin.com/jobs/view/4475706427/\nhttps://www.linkedin.com/jobs/search/?currentJobId=4475706427\nhttps://ca.indeed.com/viewjob?jk=0123456789abcdef,want this\nnot a link\nmailto:x@y.z\n',
    );
    const r = await linkIntakeStage.tick(ctx);
    expect(r.counters).toMatchObject({ links_new: 2, links_known: 0, status_written: 1 });
    const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.sourceId, LINK_SOURCE_ID));
    expect(jobs.map((j) => [j.sourceJobId, j.status, j.discoveryMethod]).sort()).toEqual([
      ['indeed:0123456789abcdef', 'DISCOVERED', 'link:indeed'],
      ['linkedin:4475706427', 'DISCOVERED', 'link:linkedin'],
    ]);

    // pasting the same links again changes nothing
    expect((await linkIntakeStage.tick(ctx)).counters).toMatchObject({ links_new: 0, links_known: 2 });

    // the status file follows the job
    const li = jobs.find((j) => j.sourceJobId.startsWith('linkedin'))!;
    await transitionJob(db, { jobId: li.id, from: 'DISCOVERED', to: 'SHORTLISTED', actor: 'system', summary: 'read', patch: { company: 'Acme', title: 'AI Engineer' } });
    await linkIntakeStage.tick(ctx);
    const status = readFileSync(join(root, 'links-status.csv'), 'utf-8');
    expect(status).toContain('https://www.linkedin.com/jobs/view/4475706427/,Acme,AI Engineer,queued: about to apply');
    expect(status).toContain('https://ca.indeed.com/viewjob?jk=0123456789abcdef,,,queued: opening the link');
  });
});
