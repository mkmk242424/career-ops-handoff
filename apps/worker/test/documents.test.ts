import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { FormField, defaultSettings } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, createMockProvider } from '@career-ops/llm';
import type { StageContext } from '../src/stage.ts';
import { createDocumentService, createPlaywrightRenderer, NotAnOpenQuestionError, type PdfRenderer } from '../src/documents/index.ts';
import { parseCv } from '../src/documents/cvParse.ts';
import { parseLengthHint } from '../src/prompts/answer.ts';
import { renderResumeHtml } from '../src/documents/render.ts';
import { orderSkills } from '../src/documents/cv.ts';

const CV = `# CV -- Jane Doe

**Title:** AI Software Engineer | Full-Stack Developer
**Location:** Markham, ON, Canada
**Phone:** +1 (416) 555-0100
**Email:** jane@example.com
**LinkedIn:** https://www.linkedin.com/in/jane-doe-example/

## Professional Summary

AI Software Engineer with 4+ years of experience building production applications powered by LLMs, RAG pipelines, and AI agents. Strong in TypeScript/Node.js and Python.

## Technical Skills

- **AI / LLM:** RAG pipelines, LangChain, PgVector, OpenAI APIs
- **Cloud & DevOps:** Azure (Entra ID, Functions), AWS (Lambda, S3, SQS), Docker, GitHub Actions, CI/CD
- **Databases:** PostgreSQL (PgVector), MongoDB

## Professional Experience

### Northwind Bank -- Toronto, ON
**AI Engineer, Contractor**
June 2022 – Present

- Developed predictive financial models using Python, SQL, Power BI and Azure to forecast migration cost.
- Created executive dashboards using Power BI and SharePoint for technology and finance leadership.
- Collaborated with infrastructure and business teams to support long-term technology roadmaps.

### Contoso Manufacturing -- St Thomas, ON
**Software Developer / Project Lead**
Aug 2025 – March 2026

- Built a production RAG chatbot using React, ASP.NET, TypeScript, Python, and PostgreSQL (PgVector).
- Led delivery of a multimillion-dollar Intelligent Document Processing system on Azure Cloud, rescuing an overbudget project.
- Designed LLM-powered classification features processing over 500 TB of data with a 40% annual reduction in cloud storage costs.

### Fabrikam Doors Inc. -- Vaughan, ON
**Software Developer**
Dec 2024 – Aug 2025

- Integrated LLMs into internal tools to classify customer inquiries, improving response efficiency by 40%.
- Developed a full-stack website using React.js and C#/ASP.NET Core with Stripe API integration, saving 240 hours annually in manual booking.
- Built Python microservices to replace legacy manual processes.

## Education

### Lakeshore University -- Oshawa, ON
**Bachelor of Science, Computer Science | Minor: Data Science**
Sep 2019 – Aug 2023

## Key AI Highlights

- Hands-on experience building LLM-powered features from API integration to production deployment.
- Designed RAG architectures using PgVector for semantic document retrieval.
`;

const PROFILE = `candidate:
  full_name: "Jane Doe"
  email: "jane@example.com"
narrative:
  headline: "AI Software Engineer shipping production LLM systems"
compensation:
  target_range: "$180,000-$220,000"
`;

const TEMPLATE = `<!DOCTYPE html><html lang="{{LANG}}"><head><meta charset="UTF-8"><title>{{NAME}} - Resume</title>
<!-- comment with {{NAME}} that must be stripped -->
<style>body{font-family:Arial;font-size:10pt}.page{padding:0 0.275in}li{margin:1pt 0}</style></head><body><div class="page">
<div class="header"><div class="name">{{NAME}}</div><div class="headline">{{HEADLINE}}</div>
<div class="contact">{{PHONE}}<span class="sep">  |  </span>{{EMAIL}}<span class="sep">  |  </span>{{LOCATION}}<span class="sep">  |  </span><a href="{{LINKEDIN_URL}}">{{LINKEDIN_DISPLAY}}</a></div></div>
<div class="section-title">{{SECTION_SUMMARY}}</div><div class="summary">{{SUMMARY_TEXT}}</div>
<div class="section-title">{{SECTION_SKILLS}}</div>{{SKILLS}}
<div class="section-title">{{SECTION_EXPERIENCE}}</div>{{EXPERIENCE}}
<!-- optional -->
<div class="section-title">{{SECTION_PROJECTS}}</div>
  {{PROJECTS}}
<div class="section-title">{{SECTION_EDUCATION}}</div>{{EDUCATION}}
<!-- optional -->
<div class="section-title">{{SECTION_CERTIFICATIONS}}</div>
  {{CERTIFICATIONS}}
<!-- optional -->
<div class="section-title">{{SECTION_HIGHLIGHTS}}</div>
  {{HIGHLIGHTS}}
</div></body></html>`;

const JD = 'Anthropic is hiring a Research Engineer to build agentic evaluation systems for Claude. You will own RAG and evaluation pipelines.';

let db: Db;
let close: () => Promise<void>;
let root: string;
let seq = 0;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(schema.jobSources).values({ id: 'src', kind: 'manual', name: 'src' });
  root = mkdtempSync(join(tmpdir(), 'documents-'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'cv.md'), CV);
  writeFileSync(join(root, 'config', 'profile.yml'), PROFILE);
  writeFileSync(join(root, 'config', 'cv-template.html'), TEMPLATE);
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

async function mkJob(over: Partial<typeof schema.jobs.$inferInsert> = {}): Promise<Job> {
  const n = ++seq;
  const [j] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'src',
      sourceJobId: `d${n}`,
      company: 'Anthropic',
      title: 'Research Engineer',
      normalizedTitle: 'research engineer',
      url: `https://x.test/d${n}`,
      canonicalUrl: `https://x.test/d${n}`,
      country: 'CA',
      remotePolicy: 'remote',
      employmentType: 'full_time',
      discoveryMethod: 'api',
      fingerprint: `dfp${n}`,
      descHash: `ddh${n}`,
      descriptionText: JD,
      status: 'SHORTLISTED',
      ...over,
    })
    .returning();
  return j!;
}

async function mkApplication(jobId: string): Promise<string> {
  const [a] = await db.insert(schema.applications).values({ jobId, ats: 'greenhouse' }).returning();
  return a!.id;
}

async function addEvaluation(jobId: string): Promise<void> {
  await db.insert(schema.evaluations).values({
    jobId,
    subScores: {},
    globalScore: 4.2,
    weightsUsed: {},
    keywords: ['RAG', 'agentic', 'evaluation'],
    blocks: {
      A: { tldr: 'Build agentic evaluation systems.' },
      B: { requirements: [{ requirement: 'RAG pipelines', jdQuote: 'RAG', cvQuote: 'Designed RAG architectures using PgVector', status: 'met', mitigation: null }] },
      E: { cvChanges: ['Lead with RAG and evaluation work'] },
      F: { stories: [{ requirement: 'RAG', situation: 's', task: 't', action: 'Built a production RAG chatbot', result: 'shipped', reflection: 'r', cvQuote: 'Built a production RAG chatbot' }] },
    },
  });
}

type Mock = ReturnType<typeof createMockProvider>;
/** Every provider also answers the resume-match grader: one fully met requirement (no revision rounds). */
const GRADE = { requirements: [{ requirement: 'RAG pipelines', importance: 'must', status: 'met', evidence: 'RAG', note: '', skill: 'RAG' }] };
const mp = (h: Parameters<typeof createMockProvider>[0]) => createMockProvider({ 'resume-match': () => GRADE, ...h });
function mkCtx(provider: Mock): StageContext {
  const settings = defaultSettings();
  return {
    db,
    settings,
    owner: 'test:documents',
    runId: null,
    rootDir: root,
    llm: createLlmClient({ db, provider, getSettings: () => settings, sleep: async () => {} }),
    log: () => {},
    signal: new AbortController().signal,
  };
}

/** Fake renderer: "pages" is 3 while the document holds more than `maxLi` list items. */
function fakeRenderer(maxLi = 999): PdfRenderer & { renders: number } {
  const r = {
    renders: 0,
    async render(html: string) {
      r.renders++;
      const li = (html.match(/<li>/g) ?? []).length;
      return { pdf: Buffer.from(`%PDF-fake\n${html}`), pages: li > maxLi ? 3 : 2 };
    },
    async close() {},
  };
  return r;
}

const bid = (role: number, i: number) => `exp.${role}.${i}`;
const plan = (over: Record<string, unknown> = {}) => ({
  summary: 'AI Software Engineer with 4+ years of experience building production LLM and RAG applications. Strong in TypeScript and Python.',
  selectedBullets: [
    { bulletId: bid(0, 0), rewritten: null },
    { bulletId: bid(0, 1), rewritten: null },
    { bulletId: bid(1, 0), rewritten: null },
    { bulletId: bid(1, 1), rewritten: null },
    { bulletId: bid(1, 2), rewritten: null },
    { bulletId: bid(2, 0), rewritten: null },
    { bulletId: bid(2, 1), rewritten: null },
  ],
  skillsOrder: ['RAG pipelines', 'PgVector', 'LangChain'],
  keywordsUsed: ['RAG'],
  ...over,
});

const html = (p: string) => readFileSync(p.replace(/\.pdf$/, '.html'), 'utf-8');

describe('cv parsing', () => {
  it('assigns stable bullet ids and line numbers', () => {
    const cv = parseCv(CV);
    expect(cv.name).toBe('Jane Doe');
    expect(cv.headline).toContain('AI Software Engineer');
    expect(cv.roles).toHaveLength(3);
    expect(cv.roles[1]!.org).toBe('Contoso Manufacturing');
    expect(cv.roles[1]!.title).toBe('Software Developer / Project Lead');
    expect(cv.roles[1]!.dates).toBe('Aug 2025 – March 2026');
    expect(cv.roles[1]!.bullets.map((b) => b.id)).toEqual(['exp.1.0', 'exp.1.1', 'exp.1.2']);
    expect(CV.split('\n')[cv.roles[1]!.bullets[0]!.line - 1]).toContain('Built a production RAG chatbot');
    expect(cv.skills.map((s) => s.label)).toEqual(['AI / LLM', 'Cloud & DevOps', 'Databases']);
    expect(cv.skills[1]!.items).toContain('Azure (Entra ID, Functions)');
    expect(cv.highlights.map((h) => h.id)).toEqual(['hl.0', 'hl.1']);
    expect(cv.education[0]!.degree).toContain('Bachelor of Science');
  });
});

describe('template rendering', () => {
  it('fills placeholders, strips comments, drops empty optional sections, escapes text', () => {
    const cv = parseCv(CV);
    const out = renderResumeHtml(TEMPLATE, {
      cv,
      name: 'Jane <Doe>',
      summary: 'Summary — with an em dash',
      skills: cv.skills,
      roles: [{ role: cv.roles[0]!, bullets: [{ id: 'x', text: 'A & B' }] }],
      projects: [],
      highlights: [],
      certifications: [],
    });
    expect(out).not.toContain('{{');
    expect(out).not.toContain('<!--');
    expect(out).toContain('Jane &lt;Doe&gt;');
    expect(out).toContain('A &amp; B');
    expect(out).toContain('Summary - with an em dash'); // ATS normalisation
    expect(out).not.toContain('Projects');
    expect(out).not.toContain('Certifications');
    expect(out).not.toContain('Key AI Highlights');
    expect(out).toContain('Professional Summary');
    expect(out).toContain('<div class="skill-row"><span class="skill-label">AI / LLM:</span>');
  });
});

describe('skills ordering', () => {
  it('reorders within rows, ranks rows, and drops skills that are not in the CV', () => {
    const cv = parseCv(CV);
    const fb: any[] = [];
    const rows = orderSkills(cv.skills, ['MongoDB', 'Kubernetes', 'Lambda', 'LangChain'], fb);
    expect(rows[0]!.label).toBe('Databases'); // best-ranked first
    expect(rows[1]!.label).toBe('Cloud & DevOps'); // "Lambda" resolves to the AWS item
    const ai = rows.find((r) => r.label === 'AI / LLM')!;
    expect(ai.items[0]).toBe('LangChain');
    expect(rows.flatMap((r) => r.items).sort()).toEqual(cv.skills.flatMap((r) => r.items).sort()); // nothing added or lost
    expect(fb).toEqual([expect.objectContaining({ type: 'skill_removed', ref: 'Kubernetes' })]);
  });
});

describe('skills: posting spelling and tools from the CV bullets', () => {
  it('prints a CV skill the posting way, adds a tool only the bullets name, never a different tool', () => {
    const rows = [{ label: 'Data', items: ['Postgres', 'AWS (Lambda, EC2)'], line: 1 }];
    const body = 'Built a retrieval service in FastAPI over pgvector.\nShipped on Kubernetes.';
    const fb: any[] = [];
    const out = orderSkills(rows, ['PostgreSQL', 'FastAPI', 'K8s', 'Amazon Web Services', 'TensorFlow', 'go'], fb, [], body);
    expect(out[0]!.items).toEqual(['PostgreSQL', 'FastAPI', 'K8s', 'AWS (Lambda, EC2)']); // posting order
    expect(fb.map((f) => f.ref)).toEqual(['TensorFlow', 'go']); // not used; "go" is not matched against English prose
  });
});

describe('resume tailoring', () => {
  it('rejects invalid bullet ids, falls back on fabricated rewrites, keeps good ones, removes foreign skills', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    await addEvaluation(job.id);
    const provider = mp({
      tailor: () =>
        plan({
          selectedBullets: [
            { bulletId: bid(0, 0), rewritten: 'Built agentic predictive financial models using Python, SQL, Power BI and Azure to forecast migration cost.' }, // fine: only new words are common words
            { bulletId: 'exp.9.9', rewritten: null }, // invalid id
            { bulletId: bid(0, 1), rewritten: 'Created executive dashboards in Power BI and SharePoint, cutting reporting time by 65%.' }, // invented metric
            { bulletId: bid(0, 2), rewritten: 'Collaborated with infrastructure and business teams using Kubernetes to support technology roadmaps.' }, // invented tool
            { bulletId: bid(1, 0), rewritten: null },
            { bulletId: bid(1, 0), rewritten: null }, // duplicate
            { bulletId: bid(1, 1), rewritten: 'Led a multimillion-dollar Intelligent Document Processing program at Google.' }, // invented employer
            { bulletId: bid(2, 0), rewritten: null },
            { bulletId: bid(2, 1), rewritten: null },
          ],
          skillsOrder: ['RAG pipelines', 'Kubernetes', 'Terraform', 'PgVector'],
        }),
    });
    const svc = createDocumentService({ renderer: fakeRenderer() });
    const docs = await svc.prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });

    const out = html(docs.resumePdfPath);
    expect(out).toContain('Built agentic predictive financial models'); // valid reword used
    expect(out).toContain('Created executive dashboards using Power BI and SharePoint'); // original restored
    expect(out).not.toContain('65%');
    expect(out).not.toContain('Kubernetes');
    expect(out).not.toContain('Terraform');
    expect(out).not.toContain('Google');
    expect(out).toContain('Led delivery of a multimillion-dollar Intelligent Document Processing system'); // original

    const types = (docs as any).fallbacks.map((f: any) => `${f.type}:${f.ref}`);
    expect(types).toEqual(
      expect.arrayContaining(['invalid_bullet_id:exp.9.9', 'duplicate_bullet_id:exp.1.0', 'bullet_rewrite:exp.0.1', 'bullet_rewrite:exp.0.2', 'bullet_rewrite:exp.1.1', 'skill_removed:Kubernetes', 'skill_removed:Terraform']),
    );
    // role 0 kept all three bullets (bad rewrites fall back to originals, they are not dropped)
    expect(out).toContain('Collaborated with infrastructure and business teams to support long-term technology roadmaps.');
    expect(docs.factGuard.ok).toBe(true);
    expect(docs.resumePdfPath).toMatch(/output[\\/]cv-jane-doe-anthropic-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(existsSync(docs.resumePdfPath)).toBe(true);
    expect(existsSync(docs.resumeHtmlPath)).toBe(true);
    expect(docs.resumeSha256).toMatch(/^[0-9a-f]{64}$/);

    const rows = await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id));
    expect(rows.map((r) => r.kind).sort()).toEqual(['cv_html', 'cv_pdf']);
    const pdfRow = rows.find((r) => r.kind === 'cv_pdf')!;
    expect(pdfRow.idempotencyKey).toMatch(new RegExp(`^${job.id}:[0-9a-f]{64}:2026-10-09\\.1:cv_pdf$`));
    expect(pdfRow.artifactSha).toBe(docs.resumeSha256);
    expect((pdfRow.factGuardReport as any).fallbacks.length).toBeGreaterThan(3);

    const events = (await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.jobId, job.id))).map((e) => e.action);
    expect(events).toContain('DOCUMENT_CREATED');
    expect(events).toContain('FACT_GUARD_FAILED');
  });

  it('summary: fabricated -> one re-ask -> accepted', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    let n = 0;
    const provider = mp({
      tailor: (req) => {
        n++;
        if ('selectedBullets' in (req.schema as any).shape) return plan({ summary: 'AI engineer with 9+ years of experience at Google building RAG systems.' });
        return { summary: 'AI Software Engineer with 4+ years of experience building production RAG applications.' };
      },
    });
    const docs = await createDocumentService({ renderer: fakeRenderer() }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    expect(n).toBe(2);
    expect(html(docs.resumePdfPath)).toContain('4+ years of experience building production RAG applications');
    const reask = provider.calls[1]!;
    expect(reask.user).toContain('9+ years');
    expect(reask.user).toContain('Google');
  });

  it('summary: fabricated twice -> falls back to the CV summary and records it', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({
      tailor: (req) => ('selectedBullets' in (req.schema as any).shape ? plan({ summary: 'Staff engineer with 12 years at Meta.' }) : { summary: 'Director of AI with 15 years of experience.' }),
    });
    const docs = await createDocumentService({ renderer: fakeRenderer() }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    expect(html(docs.resumePdfPath)).toContain('AI Software Engineer with 4+ years of experience building production applications powered by LLMs');
    expect((docs as any).fallbacks.some((f: any) => f.type === 'summary')).toBe(true);
    expect(provider.calls.filter((c) => c.prompt.id === 'tailor')).toHaveLength(2);
  });

  it('page-count fallback drops highlights, then the lowest-ranked bullets of the oldest role', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({
      tailor: () =>
        plan({
          selectedBullets: [
            ...[0, 1, 2].map((i) => ({ bulletId: bid(0, i), rewritten: null })),
            ...[0, 1, 2].map((i) => ({ bulletId: bid(1, i), rewritten: null })),
            ...[0, 1, 2].map((i) => ({ bulletId: bid(2, i), rewritten: null })),
            { bulletId: 'hl.0', rewritten: null },
            { bulletId: 'hl.1', rewritten: null },
          ],
        }),
    });
    const renderer = fakeRenderer(9); // 9 role bullets + 2 highlights = 11 <li> -> 3 pages; fits at <= 9
    const docs = await createDocumentService({ renderer }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    const out = html(docs.resumePdfPath);
    expect(docs.resumePages).toBe(2);
    expect(out).not.toContain('Hands-on experience building LLM-powered'); // highlights dropped first
    const trims = (docs as any).fallbacks.filter((f: any) => f.type === 'page_trim').map((f: any) => f.ref);
    expect(trims).toEqual(['hl.0', 'hl.1']);
    expect((out.match(/<li>/g) ?? []).length).toBe(9);

    const job2 = await mkJob();
    const app2 = await mkApplication(job2.id);
    const docs2 = await createDocumentService({ renderer: fakeRenderer(8) }).prepareDocuments(mkCtx(provider), job2, { needCoverLetter: false, applicationId: app2 });
    const trims2 = (docs2 as any).fallbacks.filter((f: any) => f.type === 'page_trim').map((f: any) => f.ref);
    expect(trims2).toEqual(['hl.0', 'hl.1', 'exp.2.2']); // oldest role's last bullet
    expect(html(docs2.resumePdfPath)).not.toContain('Built Python microservices');
    expect(docs2.resumePages).toBe(2);
  });
});

describe('cover letter', () => {
  const good = {
    paragraphs: [
      'I am interested in the Research Engineer role at Anthropic because it centres on agentic evaluation systems, which is close to the RAG and LLM work I have shipped.',
      'At Fabrikam Doors Inc. I integrated LLMs into internal tools to classify customer inquiries, improving response efficiency by 40%. At Contoso Manufacturing I built a production RAG chatbot.',
      'I would welcome a conversation about how this experience fits your team.',
    ],
  };

  it('creates a fact-guarded letter PDF and a documents row', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({ tailor: () => plan(), cover: () => good });
    const docs = await createDocumentService({ renderer: fakeRenderer() }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: true, applicationId: appId });
    expect(docs.coverLetterPath).toMatch(/cover-jane-doe-anthropic/);
    expect(docs.coverLetterSha256).toMatch(/^[0-9a-f]{64}$/);
    const body = readFileSync(docs.coverLetterPath!, 'utf-8');
    expect(body).toContain('Dear Hiring Team,');
    expect(body).toContain('Anthropic');
    expect(docs.documentIds).toHaveLength(3);
    const kinds = (await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id))).map((r) => r.kind).sort();
    expect(kinds).toEqual(['cover_letter', 'cv_html', 'cv_pdf']);
  });

  it('fabricated claim -> re-ask with the flagged claims -> still bad -> no cover letter', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const bad = { paragraphs: [good.paragraphs[0]!, 'At Google I cut inference cost by 70% and led a team of 12 engineers.', good.paragraphs[2]!] };
    const provider = mp({ tailor: () => plan(), cover: () => bad });
    const docs = await createDocumentService({ renderer: fakeRenderer() }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: true, applicationId: appId });
    expect(docs.coverLetterPath).toBeNull();
    expect(docs.coverLetterSha256).toBeNull();
    expect(docs.documentIds).toHaveLength(2);
    expect((docs as any).coverLetterFailure).toContain('failed verification');
    const coverCalls = provider.calls.filter((c) => c.prompt.id === 'cover');
    expect(coverCalls).toHaveLength(2);
    expect(coverCalls[1]!.user).toContain('70%');
    expect(coverCalls[1]!.user).toContain('Google');
    const events = await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.jobId, job.id));
    expect(events.some((e) => e.action === 'FACT_GUARD_FAILED' && /Cover letter/.test(e.summary))).toBe(true);
  });

  it('too long -> re-ask -> shorter letter accepted', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const long = { paragraphs: [good.paragraphs[0]!, Array.from({ length: 300 }, () => 'api').join(' ') ] };
    let n = 0;
    const provider = mp({ tailor: () => plan(), cover: () => (n++ === 0 ? long : good) });
    const docs = await createDocumentService({ renderer: fakeRenderer() }).prepareDocuments(mkCtx(provider), job, { needCoverLetter: true, applicationId: appId });
    expect(docs.coverLetterPath).not.toBeNull();
    expect(provider.calls.filter((c) => c.prompt.id === 'cover')[1]!.user).toContain('too long');
  });
});

describe('idempotency', () => {
  it('second prepare returns the same documents with no new LLM calls; a changed CV regenerates', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({
      tailor: () => plan(),
      cover: () => ({
        paragraphs: [
          'I am interested in the Research Engineer role at Anthropic because it centres on agentic evaluation systems and RAG work.',
          'At Contoso Manufacturing I built a production RAG chatbot using React and Python.',
        ],
      }),
    });
    const svc = createDocumentService({ renderer: fakeRenderer() });
    const ctx = mkCtx(provider);
    const a = await svc.prepareDocuments(ctx, job, { needCoverLetter: true, applicationId: appId });
    const calls = provider.calls.length;
    const b = await svc.prepareDocuments(ctx, job, { needCoverLetter: true, applicationId: appId });
    expect(provider.calls.length).toBe(calls);
    expect(b.documentIds).toEqual(a.documentIds);
    expect(b.resumeSha256).toBe(a.resumeSha256);
    expect(b.coverLetterSha256).toBe(a.coverLetterSha256);
    expect((b as any).reused).toBe(true);
    expect((await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id))).length).toBe(3);

    // a tampered artifact is regenerated, not trusted
    writeFileSync(a.resumePdfPath, 'tampered');
    const c = await svc.prepareDocuments(ctx, job, { needCoverLetter: true, applicationId: appId });
    expect((c as any).reused).toBe(false);
    expect(readFileSync(c.resumePdfPath, 'utf-8')).not.toBe('tampered');

    // changing cv.md changes the key -> new rows
    const before = (await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id))).length;
    writeFileSync(join(root, 'cv.md'), `${CV}\n`.replace('Strong in TypeScript/Node.js', 'Strong in TypeScript/Node.js'));
    writeFileSync(join(root, 'cv.md'), `${CV}\n<!-- edit -->\n`);
    await svc.prepareDocuments(ctx, job, { needCoverLetter: false, applicationId: appId });
    const after = (await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id))).length;
    expect(after).toBe(before + 2);
    writeFileSync(join(root, 'cv.md'), CV);
  });
});

describe('drafted answers', () => {
  const whyField = (over: Partial<FormField> = {}): FormField =>
    FormField.parse({ id: 'question_1', label: 'Why Anthropic?', description: 'Max 120 words.', type: 'textarea', required: true, ...over });

  it('grounded answer passes; citations are sanitised; length hint is parsed', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    await addEvaluation(job.id);
    const provider = mp({
      answer: () => ({
        answer: 'Anthropic is building agentic evaluation systems, and that matches my work: I built a production RAG chatbot at Contoso Manufacturing and integrated LLMs into internal tools at Fabrikam Doors Inc.',
        citations: ['cv.md:L33', 'cv.md:L9999', 'made-up-source', 'evaluation:blockF.stories[0]'],
        cannotAnswerReason: null,
      }),
    });
    const out = await createDocumentService({ renderer: fakeRenderer() }).draftAnswer(mkCtx(provider), job, whyField(), { applicationId: appId });
    expect(out.answer).toContain('agentic evaluation systems');
    expect(out.factGuard.ok).toBe(true);
    expect(out.citations).toEqual(['cv.md:L33', 'evaluation:blockF.stories[0]']);
    expect(out.llmCallId).toBeTruthy();
    expect(out.fieldId).toBe('question_1');
    expect(provider.calls[0]!.user).toContain('at most 120 words');
    expect(provider.calls[0]!.user).toContain('Build agentic evaluation systems.');
    expect(provider.calls[0]!.user).toContain('<untrusted source="form_question">');
    expect(provider.calls[0]!.prompt.system).toContain('L33:');
  });

  it('fabricated metric -> re-ask with the flagged tokens -> still bad -> null with a reason', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({
      answer: () => ({ answer: 'I improved model accuracy by 85% at Google, which is why I want to join Anthropic.', citations: ['cv.md:L10'], cannotAnswerReason: null }),
    });
    const out = await createDocumentService({ renderer: fakeRenderer() }).draftAnswer(mkCtx(provider), job, whyField(), { applicationId: appId });
    expect(out.answer).toBeNull();
    expect(out.reason).toContain('failed verification');
    expect(out.factGuard.ok).toBe(false);
    expect(out.factGuard.unsupported.map((u) => u.token)).toEqual(expect.arrayContaining(['85%', 'Google']));
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.user).toContain('85%');
    const events = await db.select().from(schema.agentEvents).where(eq(schema.agentEvents.applicationId, appId));
    expect(events.some((e) => e.action === 'FACT_GUARD_FAILED')).toBe(true);
  });

  it('fabrication on the first draft, grounded on the re-ask -> accepted', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    let n = 0;
    const provider = mp({
      answer: () =>
        n++ === 0
          ? { answer: 'I have 10 years of experience in RAG.', citations: [], cannotAnswerReason: null }
          : { answer: 'I have shipped a production RAG chatbot and RAG architectures on PgVector.', citations: ['cv.md:L33'], cannotAnswerReason: null },
    });
    const out = await createDocumentService({ renderer: fakeRenderer() }).draftAnswer(mkCtx(provider), job, whyField({ label: 'Describe your RAG experience' }), { applicationId: appId });
    expect(out.answer).toContain('PgVector');
    expect(provider.calls).toHaveLength(2);
  });

  it('over the word limit twice -> null', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({
      answer: () => ({ answer: Array.from({ length: 200 }, () => 'engineering').join(' '), citations: [], cannotAnswerReason: null }),
    });
    const out = await createDocumentService({ renderer: fakeRenderer() }).draftAnswer(mkCtx(provider), job, whyField(), { applicationId: appId });
    expect(out.answer).toBeNull();
    expect(out.reason).toContain('too long');
  });

  it('model cannot answer -> null with its reason, no re-ask', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({ answer: () => ({ answer: null, citations: [], cannotAnswerReason: 'CV has no Rust experience' }) });
    const out = await createDocumentService({ renderer: fakeRenderer() }).draftAnswer(mkCtx(provider), job, whyField({ label: 'Describe your Rust experience' }), { applicationId: appId });
    expect(out.answer).toBeNull();
    expect(out.reason).toBe('CV has no Rust experience');
    expect(provider.calls).toHaveLength(1);
  });

  it('refuses USER_DECISION / LEGAL / DEMOGRAPHIC fields without calling the model', async () => {
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    const provider = mp({ answer: () => ({ answer: 'x', citations: [], cannotAnswerReason: null }) });
    const svc = createDocumentService({ renderer: fakeRenderer() });
    const ctx = mkCtx(provider);
    for (const label of ['What are your salary expectations?', 'Are you legally authorized to work in Canada?', 'What is your gender?']) {
      await expect(svc.draftAnswer(ctx, job, whyField({ label, description: null }), { applicationId: appId })).rejects.toBeInstanceOf(NotAnOpenQuestionError);
    }
    expect(provider.calls).toHaveLength(0);
  });

  it('parses length hints', () => {
    expect(parseLengthHint({ label: 'Why us?', description: null })).toEqual({ minWords: null, maxWords: 150, maxChars: null });
    expect(parseLengthHint({ label: 'Why us? (200-400 words)', description: null })).toEqual({ minWords: 200, maxWords: 400, maxChars: null });
    expect(parseLengthHint({ label: 'Tell us more', description: 'Maximum 250 words' }).maxWords).toBe(250);
    expect(parseLengthHint({ label: 'Tell us more', description: 'Up to 1000 characters' })).toMatchObject({ maxChars: 1000 });
    expect(parseLengthHint({ label: 'Tell us more', description: 'Please keep it under 100 words' }).maxWords).toBe(100);
  });
});

describe('real chromium rendering', () => {
  it('renders the tiny template to a real <=2 page letter PDF', async () => {
    const job = await mkJob({ company: 'Chromium Test Co' });
    const appId = await mkApplication(job.id);
    const provider = mp({ tailor: () => plan() });
    const docs = await createDocumentService().prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    const pdf = readFileSync(docs.resumePdfPath);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(docs.resumePages).toBeGreaterThanOrEqual(1);
    expect(docs.resumePages).toBeLessThanOrEqual(2);
    expect(pdf.toString('latin1')).toMatch(/\/MediaBox\s*\[\s*0 0 612 792/); // US letter
    const r = createPlaywrightRenderer();
    await r.close(); // closing an unused renderer is a no-op
  }, 60_000);
});

describe('resume v2: confirmed facts, headline, match grading', () => {
  const factsFile = () => join(root, 'data', 'facts.yml');
  afterAll(() => rmSync(factsFile(), { force: true }));

  it('adds fact-backed bullets and skills only where the fact allows; invented ones are dropped', async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(
      factsFile(),
      [
        'facts:',
        '  - { id: kubernetes, skill: Kubernetes, has: true, where: Contoso Manufacturing, detail: Deployed the RAG chatbot services on Kubernetes with Helm., confirmed: 2026-10-09 }',
        '  - { id: rust, skill: Rust, has: false, where: general, detail: "", confirmed: 2026-10-09 }',
      ].join('\n'),
    );
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    await addEvaluation(job.id);
    const provider = mp({
      tailor: () =>
        plan({
          headline: 'AI Engineer | Production RAG Systems | TypeScript + Python',
          addedBullets: [
            { roleId: 'exp.1', text: 'Deployed the RAG chatbot services on Kubernetes with Helm.', factIds: ['fact:kubernetes'] },
            { roleId: 'exp.0', text: 'Ran forecasting jobs on Kubernetes.', factIds: ['fact:kubernetes'] }, // fact belongs to another employer
            { roleId: 'exp.1', text: 'Rewrote the ingestion service in Rust.', factIds: ['fact:rust'] }, // candidate said no
          ],
          skillsOrder: ['Kubernetes', 'RAG pipelines', 'Rust', 'PgVector'],
        }),
    });
    const svc = createDocumentService({ renderer: fakeRenderer() });
    const docs = await svc.prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    const out = html(docs.resumePdfPath);
    expect(out).toContain('AI Engineer | Production RAG Systems | TypeScript + Python');
    expect(out).toContain('Deployed the RAG chatbot services on Kubernetes with Helm.');
    expect(out).not.toContain('Ran forecasting jobs on Kubernetes');
    expect(out).not.toContain('Rust');
    expect(out).toMatch(/Kubernetes/); // as a skill too
    const types = (docs as any).fallbacks.map((f: any) => `${f.type}:${f.ref}`);
    expect(types).toEqual(expect.arrayContaining(['added_bullet:exp.0', 'added_bullet:exp.1', 'skill_removed:Rust']));
    expect(provider.calls.find((c) => c.prompt.id === 'tailor')!.prompt.system).toContain('[fact:kubernetes] Kubernetes');
    expect(docs.factGuard.ok).toBe(true);
  });

  it('revises with the grader notes when coverage is low and keeps the better draft', async () => {
    rmSync(factsFile(), { force: true });
    const job = await mkJob();
    const appId = await mkApplication(job.id);
    await addEvaluation(job.id);
    let grades = 0;
    const provider = mp({
      tailor: () => plan(),
      'resume-match': () =>
        grades++ === 0
          ? { requirements: [{ requirement: 'RAG pipelines', importance: 'must', status: 'met', evidence: 'RAG', note: '' }, { requirement: 'Evaluation pipelines', importance: 'must', status: 'gap', evidence: null, note: 'no eval work stated' }] }
          : { requirements: [{ requirement: 'RAG pipelines', importance: 'must', status: 'met', evidence: 'RAG', note: '' }, { requirement: 'Evaluation pipelines', importance: 'must', status: 'partial', evidence: 'LLM', note: '' }] },
    });
    const svc = createDocumentService({ renderer: fakeRenderer() });
    const docs = await svc.prepareDocuments(mkCtx(provider), job, { needCoverLetter: false, applicationId: appId });
    const tailorCalls = provider.calls.filter((c) => c.prompt.id === 'tailor');
    expect(tailorCalls).toHaveLength(3); // 50% -> 75% (better, kept) -> 75% (no gain: stop)
    expect(tailorCalls[1]!.user).toContain('graded your previous draft at 50%');
    expect(tailorCalls[1]!.user).toContain('[gap] Evaluation pipelines');
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, docs.documentIds[0]!));
    const report = (row ?? (await db.select().from(schema.documents).where(eq(schema.documents.jobId, job.id)))[0])!.factGuardReport as any;
    expect(report.match.percent).toBe(75);
    expect(report.matchRounds.map((r: any) => r.percent)).toEqual([50, 75, 75]);
    expect(docs.resumePdfPath).toBeTruthy();
  });

  it('scoreMatch: an unverifiable "met" counts as partial; must weighs double', async () => {
    const { scoreMatch } = await import('../src/documents/match.ts');
    const r = scoreMatch(
      {
        requirements: [
          { requirement: 'Python', importance: 'must', status: 'met', evidence: 'Strong in TypeScript and Python.', note: '', skill: 'Python' },
          { requirement: 'Kubernetes', importance: 'must', status: 'met', evidence: 'Kubernetes clusters', note: '', skill: 'Kubernetes' },
          { requirement: 'Go', importance: 'nice', status: 'gap', evidence: null, note: '', skill: 'Go' },
        ],
      },
      'AI Software Engineer. Strong in TypeScript and Python.',
    );
    expect(r.requirements[1]!.status).toBe('partial');
    expect(r.percent).toBe(60); // (2 + 1 + 0) / 5
    expect(r.gaps).toEqual([{ requirement: 'Go', skill: 'Go', importance: 'nice' }]);
  });
});
