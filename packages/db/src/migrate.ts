import { readMigrationFiles } from 'drizzle-orm/migrator';
import { fileURLToPath } from 'node:url';
import type { Db } from './client.ts';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

/** Apply pending migrations. Works for any drizzle pg-core driver (node-postgres, PGlite). */
export async function migrate(db: Db): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
  // Same code path drizzle's driver-specific migrators use.
  const d = db as unknown as {
    dialect: { migrate(m: unknown, session: unknown, config: unknown): Promise<void> };
    session: unknown;
  };
  await d.dialect.migrate(migrations, d.session, { migrationsFolder: MIGRATIONS_FOLDER });
}

async function main() {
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
  const { createDb } = await import('./client.ts');
  const db = createDb(url);
  try {
    await migrate(db);
    console.log('migrations applied');
  } finally {
    await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
