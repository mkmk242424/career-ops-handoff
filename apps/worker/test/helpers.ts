import { defaultSettings } from '@career-ops/core';
import { fingerprint, descHash, canonicalizeUrl, normalizeTitle } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import type { LlmClient } from '@career-ops/llm';
import { createHttpClient } from '@career-ops/sources';
import { createLogger } from '../src/log.ts';
import type { RunnerDeps } from '../src/runner.ts';
import type { StageContext } from '../src/stage.ts';

export const LONG_DESC = 'We are hiring an engineer to build agentic systems. '.repeat(6);

export interface GhJob {
  id: number;
  title: string;
  content?: string;
  location?: string;
}

export function ghBoard(jobs: GhJob[]) {
  return {
    jobs: jobs.map((j) => ({
      id: j.id,
      title: j.title,
      absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${j.id}`,
      updated_at: '2026-10-01T10:00:00-04:00',
      location: { name: j.location ?? 'Toronto, ON' },
      content: (j.content ?? LONG_DESC).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    })),
  };
}

export type Route = { json: unknown } | { status: number; headers?: Record<string, string> } | { throw: Error };

/** Fake network keyed by greenhouse slug. Mutate `routes` between scans. */
export function fakeNetwork() {
  const routes = new Map<string, Route>();
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const slug = /boards\/([^/]+)\/jobs/.exec(url)?.[1] ?? '';
    const r = routes.get(slug);
    if (!r) return new Response('not found', { status: 404 });
    if ('throw' in r) throw r.throw;
    if ('status' in r) return new Response('blocked', { status: r.status, headers: r.headers });
    return new Response(JSON.stringify(r.json), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { routes, calls, http: createHttpClient({ fetchImpl, perHostIntervalMs: 0 }) };
}

/** Strictly increasing clock so scan-ordering comparisons are deterministic. */
export function fakeClock(start = '2026-10-06T00:00:00Z') {
  let t = Date.parse(start);
  const now = () => new Date((t += 10));
  const advance = (ms: number) => void (t += ms);
  return { now, advance };
}

export const stubLlm = {
  structured: async () => {
    throw new Error('llm not available in tests');
  },
  spentTodayUsd: async () => 0,
} as unknown as LlmClient;

export function makeCtx(db: Db, over: Partial<StageContext> = {}): StageContext {
  return {
    db,
    settings: defaultSettings(),
    owner: 'test-worker',
    runId: null,
    rootDir: process.cwd(),
    llm: stubLlm,
    log: () => undefined,
    signal: new AbortController().signal,
    ...over,
  };
}

export function makeDeps(db: Db, over: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    db,
    workerId: 'test-worker',
    rootDir: process.cwd(),
    llm: stubLlm,
    logger: createLogger({ stdout: false }),
    tickStages: [],
    rowStages: [],
    signal: new AbortController().signal,
    baseDelayMs: 0,
    ...over,
  };
}

export async function addSource(db: Db, slug: string, over: Partial<typeof schema.jobSources.$inferInsert> = {}) {
  await db.insert(schema.jobSources).values({
    id: `greenhouse:${slug}`,
    kind: 'greenhouse',
    name: slug,
    config: { slug, company: slug },
    enabled: true,
    ...over,
  });
}

let seq = 0;
/** Insert a job row directly (status DISCOVERED by default). */
export async function insertJob(db: Db, over: Partial<typeof schema.jobs.$inferInsert> = {}) {
  seq++;
  const sourceId = over.sourceId ?? 'greenhouse:acme';
  const company = over.company ?? 'Acme';
  const title = over.title ?? `Engineer ${seq}`;
  const url = over.url ?? `https://example.com/jobs/${seq}`;
  const locations = over.locations ?? ['Toronto, ON'];
  const descriptionText = over.descriptionText ?? `${LONG_DESC} unique-${seq}`;
  const [row] = await db
    .insert(schema.jobs)
    .values({
      sourceId,
      sourceJobId: String(seq),
      company,
      title,
      normalizedTitle: normalizeTitle(title),
      descriptionText,
      url,
      canonicalUrl: canonicalizeUrl(url),
      locations,
      discoveryMethod: 'api',
      fingerprint: fingerprint(company, title, locations),
      descHash: descHash(descriptionText),
      ...over,
    })
    .returning();
  return row!;
}
