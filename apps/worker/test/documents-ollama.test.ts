// Resume engine routed to a LOCAL Ollama model (settings.models.documents.provider = 'ollama').
// Proves strict local-only: document generation uses the Ollama client and never touches ctx.llm
// (the Claude path). The Ollama HTTP call is replaced by a fake transport — no network, no GPU.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSettings } from '@career-ops/core';
import { schema, type Db, type Job } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { createLlmClient, type LLMProvider, type OllamaTransport } from '@career-ops/llm';
import type { StageContext } from '../src/stage.ts';
import { createDocumentService, type PdfRenderer } from '../src/documents/index.ts';

const CV = `# CV -- Jane Doe

**Title:** Software Engineer
**Location:** Markham, ON, Canada
**Phone:** +1 (416) 555-0100
**Email:** jane@example.com

## Professional Summary

Software Engineer building production applications with Python and SQL.

## Technical Skills

- **Languages:** Python, SQL, TypeScript

## Professional Experience

### Northwind Bank -- Toronto, ON
**Software Engineer**
June 2026 – Present

- Built internal tools with Python and SQL.
- Shipped a reporting service used by the finance team.

### Contoso Manufacturing -- St Thomas, ON
**Software Developer**
Aug 2025 – March 2026

- Developed services in Python.
- Maintained a SQL data pipeline.
- Automated manual reporting steps.

### Fabrikam Doors Inc. -- Vaughan, ON
**Software Developer**
Dec 2024 – Aug 2025

- Built a full-stack website with TypeScript.
- Integrated a payments API.

## Education

### Lakeshore University -- Oshawa, ON
**Bachelor of Science, Computer Science**
Sep 2019 – Aug 2023
`;

const PROFILE = `candidate:\n  full_name: "Jane Doe"\n  email: "jane@example.com"\n`;

const TEMPLATE = `<!DOCTYPE html><html lang="{{LANG}}"><head><meta charset="UTF-8"><title>{{NAME}}</title>
<style>body{font-family:Arial}</style></head><body><div class="page">
<div class="name">{{NAME}}</div><div class="headline">{{HEADLINE}}</div>
<div>{{PHONE}} {{EMAIL}} {{LOCATION}} <a href="{{LINKEDIN_URL}}">{{LINKEDIN_DISPLAY}}</a></div>
<div class="section-title">{{SECTION_SUMMARY}}</div><div>{{SUMMARY_TEXT}}</div>
<div class="section-title">{{SECTION_SKILLS}}</div>{{SKILLS}}
<div class="section-title">{{SECTION_EXPERIENCE}}</div>{{EXPERIENCE}}
<div class="section-title">{{SECTION_PROJECTS}}</div>{{PROJECTS}}
<div class="section-title">{{SECTION_EDUCATION}}</div>{{EDUCATION}}
<div class="section-title">{{SECTION_CERTIFICATIONS}}</div>{{CERTIFICATIONS}}
<div class="section-title">{{SECTION_HIGHLIGHTS}}</div>{{HIGHLIGHTS}}
</div></body></html>`;

const JD = 'We need a Software Engineer strong in Python and SQL to build reporting services.';

// A TailorPlan that keeps every original bullet (rewritten:null → no fact-guard risk) and reuses
// the CV's own summary verbatim so it passes the guard trivially.
const PLAN = {
  headline: null,
  summary: 'Software Engineer building production applications with Python and SQL.',
  selectedBullets: [
    { bulletId: 'exp.0.0', rewritten: null },
    { bulletId: 'exp.0.1', rewritten: null },
    { bulletId: 'exp.1.0', rewritten: null },
    { bulletId: 'exp.1.1', rewritten: null },
    { bulletId: 'exp.1.2', rewritten: null },
    { bulletId: 'exp.2.0', rewritten: null },
    { bulletId: 'exp.2.1', rewritten: null },
  ],
  addedBullets: [],
  skillsOrder: ['Python', 'SQL', 'TypeScript'],
  keywordsUsed: ['Python', 'SQL'],
};
const GRADE = { requirements: [{ requirement: 'Python and SQL', importance: 'must', status: 'met', evidence: 'Built internal tools with Python and SQL.', note: '', skill: 'Python' }] };

/** Fake Ollama transport: answers the tailor plan or the grader by looking at the output schema. */
const ollamaTransport: OllamaTransport = async (req) => {
  const props = (req.format as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const body = 'selectedBullets' in props ? PLAN : 'requirements' in props ? GRADE : {};
  return { message: { role: 'assistant', content: JSON.stringify(body) }, done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 5 };
};

let db: Db;
let close: () => Promise<void>;
let root: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(schema.jobSources).values({ id: 'src', kind: 'manual', name: 'src' });
  root = mkdtempSync(join(tmpdir(), 'documents-ollama-'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'cv.md'), CV);
  writeFileSync(join(root, 'config', 'profile.yml'), PROFILE);
  writeFileSync(join(root, 'config', 'cv-template.html'), TEMPLATE);
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

function fakeRenderer(): PdfRenderer {
  return { async render(html: string) { return { pdf: Buffer.from(`%PDF\n${html}`), pages: 2 }; }, async close() {} };
}

async function mkJob(): Promise<Job> {
  const [j] = await db
    .insert(schema.jobs)
    .values({
      sourceId: 'src', sourceJobId: 'o1', company: 'Anthropic', title: 'Software Engineer', normalizedTitle: 'software engineer',
      url: 'https://x.test/o1', canonicalUrl: 'https://x.test/o1', country: 'CA', remotePolicy: 'remote', employmentType: 'full_time',
      discoveryMethod: 'api', fingerprint: 'ofp1', descHash: 'odh1', descriptionText: JD, status: 'SHORTLISTED',
    })
    .returning();
  return j!;
}

describe('documents on a local Ollama provider (strict local-only)', () => {
  it('generates the resume via Ollama and never calls the Claude ctx.llm', async () => {
    const job = await mkJob();
    const [app] = await db.insert(schema.applications).values({ jobId: job.id, ats: 'greenhouse' }).returning();

    // Sentinel ctx.llm: counts calls and fails. If documents ever used it, the run would error.
    let ctxLlmCalls = 0;
    const sentinel: LLMProvider = {
      name: 'sentinel',
      billing: 'subscription',
      async structured() {
        ctxLlmCalls++;
        return { ok: false, error: { kind: 'provider_error', retryable: false, message: 'ctx.llm must not be used for documents' } };
      },
    };

    const settings = defaultSettings();
    settings.models.documents.provider = 'ollama';
    settings.models.documents.ollama.model = 'mistral:7b';
    const ctx: StageContext = {
      db, settings, owner: 'test', runId: null, rootDir: root,
      llm: createLlmClient({ db, provider: sentinel, getSettings: () => settings, sleep: async () => {} }),
      log: () => {}, signal: new AbortController().signal,
    };

    const svc = createDocumentService({ renderer: fakeRenderer(), ollamaTransport });
    const docs = await svc.prepareDocuments(ctx, job, { needCoverLetter: false, applicationId: app!.id });

    expect(ctxLlmCalls).toBe(0); // strict local-only: the Claude client was never touched
    expect(docs.resumePdfPath).toMatch(/\.pdf$/);
    expect(docs.factGuard.ok).toBe(true);

    // The recorded LLM calls are the local model (metered → bare model name), never a claude-cli: call.
    const calls = await db.select().from(schema.llmCalls);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.model === 'mistral:7b')).toBe(true);
    expect(calls.some((c) => c.model.startsWith('claude-cli:'))).toBe(false);

    // The resume PDF was written and is the tailored CV.
    expect(readFileSync(docs.resumePdfPath, 'utf-8')).toContain('Jane Doe');
  });
});
