// Server-only DB access. Never import from a client component.
import 'server-only';
import pg from 'pg';
import { createDb } from '@db/client.ts';

const FALLBACK_URL = 'postgres://careerops:careerops@localhost:5432/careerops';

export function databaseUrl(): string {
  if (!process.env.DATABASE_URL) {
    for (const p of ['../../.env', '../.env', '.env']) {
      try {
        process.loadEnvFile(p);
        break;
      } catch {
        /* try next */
      }
    }
  }
  return process.env.DATABASE_URL || FALLBACK_URL;
}

const g = globalThis as unknown as { __coDb?: ReturnType<typeof createDb> };

/** Singleton drizzle handle (one pool, survives dev HMR). */
export function db() {
  return (g.__coDb ??= createDb(databaseUrl(), { max: 5 }));
}

/** Dedicated (non-pooled) client for LISTEN. */
export function newListenClient() {
  return new pg.Client({ connectionString: databaseUrl() });
}
