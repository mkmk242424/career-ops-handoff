import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { createDb, createHumanTask, getSettings, migrate, schema, startRun } from '@career-ops/db';
import { seedSourcesFromPortals } from '@career-ops/sources';
import { createLogger } from './log.ts';
import { buildLlm, unavailableLlm } from './llm-setup.ts';
import { claimRequestedRun, executeRun, failOrphanedRuns, schedulerLoop, type RunMode, type RunnerDeps } from './runner.ts';

const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function parseArgs(argv: string[]): { once: boolean; mode: RunMode } {
  const once = argv.includes('--once');
  const i = argv.indexOf('--mode');
  const mode = (i >= 0 ? argv[i + 1] : 'full') as RunMode;
  if (!['full', 'discovery', 'evaluation', 'applications', 'links'].includes(mode)) throw new Error(`invalid --mode ${mode} (full | discovery | evaluation | applications | links)`);
  return { once, mode };
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile();
  } catch {
    // no .env — fine
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(2));
  const logger = createLogger({ rootDir });
  const db = createDb(url);
  const abort = new AbortController();
  process.on('SIGINT', () => {
    logger.info('SIGINT received: finishing current row then exiting');
    abort.abort();
  });
  process.on('SIGTERM', () => abort.abort());

  try {
    await migrate(db);
    const settings = await getSettings(db);
    const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.jobSources);
    if (n === 0) {
      const r = await seedSourcesFromPortals(db, rootDir);
      logger.info('seeded job sources from portals', { ...r });
    }
    const { rowStages: allRowStages, tickStages, applicationTickStages, finalStages, LLM_STAGE_NAMES } = await import('./registry.ts');
    const setup = await buildLlm(db, settings);
    const llm = setup.llm;
    let rowStages = allRowStages;
    if (!setup.llm) {
      rowStages = allRowStages.filter((s) => !LLM_STAGE_NAMES.includes(s.name));
      logger.warn('LLM unavailable: LLM stages disabled (found jobs wait in VERIFIED, applications in PREPARING)', { reason: setup.problem.reason });
      await createHumanTask(db, { type: 'SETUP', title: setup.problem.title, reason: setup.problem.reason, dedupeKey: setup.problem.key });
    } else {
      logger.info('LLM provider ready', { provider: settings.models.provider });
    }
    const deps: RunnerDeps = {
      db,
      workerId: process.env.WORKER_ID ?? `worker-${process.pid}`,
      rootDir,
      llm: llm ?? unavailableLlm,
      logger,
      tickStages,
      // Without an LLM the planner would still create applications that then can't be prepared;
      // they would just wait safely, but skip the planner to keep the queue clean.
      applicationTickStages: setup.llm ? applicationTickStages : applicationTickStages.filter((s) => s.name !== 'application-planner'),
      finalStages,
      rowStages,
      signal: abort.signal,
    };

    const orphans = await failOrphanedRuns(db);
    if (orphans > 0) logger.warn('marked orphaned runs failed', { count: orphans });

    if (args.once) {
      const run =
        (await claimRequestedRun(db, deps.workerId)) ?? { id: await startRun(db, { trigger: 'manual', mode: args.mode }), mode: args.mode };
      const status = await executeRun(deps, run);
      const [row] = await db.select().from(schema.agentRuns).where(sql`${schema.agentRuns.id} = ${run.id}`);
      logger.info('run finished', { runId: run.id, status, counters: row?.counters });
      console.log(JSON.stringify({ runId: run.id, status, counters: row?.counters ?? {} }));
    } else {
      logger.info('worker started', { workerId: deps.workerId });
      // Reads the inbox for job mail every 2 minutes on its own timer (rules only, no model), also while paused.
      const { inboxScanLoop } = await import('./inbox-scan.ts');
      void inboxScanLoop(db, { signal: abort.signal, rootDir, log: (msg, fields) => logger.info(msg, fields) });
      await schedulerLoop(deps);
      logger.info('worker stopped');
    }
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
