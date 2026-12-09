// One-off: generate the tailored resume for the Palona AI job through the pipeline's DocumentService,
// bypassing the LinkedIn form-extraction step that is failing. Prints the resume PDF path.
import { createDb, getSettings } from '@career-ops/db';
import { createClaudeCliProvider, createAnthropicProvider, createLlmClient } from '@career-ops/llm';
import { createDocumentService } from './apps/worker/src/documents/index.ts';
import { loadJob } from './apps/worker/src/stages/application/shared.ts';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const JOB_ID = 'd6c22710-f6b5-47f1-959b-6a427a965b6c';
const APP_ID = '53bdb1a4-f37b-427f-823e-74f1d309b5e9';
const rootDir = resolve(fileURLToPath(new URL('.', import.meta.url)));

const db = createDb(process.env.DATABASE_URL!);
const settings = await getSettings(db);
const provider =
  settings.models.provider === 'anthropic-api' ? createAnthropicProvider() : createClaudeCliProvider({ command: process.env.CLAUDE_CLI_PATH ?? 'claude' });
const llm = createLlmClient({ db, provider, getSettings: () => getSettings(db) });

const job = await loadJob(db, JOB_ID);
const ctx = {
  db,
  settings,
  owner: 'manual:gen-palona',
  runId: null,
  rootDir,
  llm,
  log: (m: string, f?: Record<string, unknown>) => console.error('[gen]', m, f ?? ''),
  signal: new AbortController().signal,
};

const docs = await createDocumentService().prepareDocuments(ctx as any, job, { needCoverLetter: false, applicationId: APP_ID });
console.log(JSON.stringify({ resumePdfPath: docs.resumePdfPath, documentIds: docs.documentIds, factGuardOk: docs.factGuard?.ok !== false, fallbacks: docs.fallbacks?.length ?? 0 }, null, 2));
await (db as any).$client.end();
