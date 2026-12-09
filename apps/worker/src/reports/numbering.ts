// Report numbers: sequential, 3-digit, unique under concurrency.
// A Postgres sequence (migration 0004) hands numbers out; before each reservation it is lifted to
// max(existing reports/NNN-*.md, evaluations.report_num) so it continues after hand-made reports and
// never goes backwards. A transaction-scoped advisory lock keeps the lift + nextval atomic.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { schema, type Db } from '@career-ops/db';

const LOCK_KEY = 7_731_001;

export function maxReportNumOnDisk(rootDir: string): number {
  const dir = join(rootDir, 'reports');
  if (!existsSync(dir)) return 0;
  let max = 0;
  for (const f of readdirSync(dir)) {
    const m = /^(\d+)-.*\.md$/.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function rowsOf<T>(res: unknown): T[] {
  return (Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? [])) as T[];
}

export async function reserveReportNum(db: Db, rootDir: string): Promise<number> {
  const fileMax = maxReportNumOnDisk(rootDir);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    const [m] = await tx.select({ max: sql<number | null>`max(${schema.evaluations.reportNum})` }).from(schema.evaluations);
    const dbMax = Number(m?.max ?? 0);
    const [st] = rowsOf<{ last_value: string | number; is_called: boolean }>(
      await tx.execute(sql`SELECT last_value, is_called FROM report_num_seq`),
    );
    const current = st && st.is_called ? Number(st.last_value) : 0;
    const target = Math.max(fileMax, dbMax, current);
    if (target > current) await tx.execute(sql`SELECT setval('report_num_seq', ${target}::bigint)`);
    const [n] = rowsOf<{ n: string | number }>(await tx.execute(sql`SELECT nextval('report_num_seq') AS n`));
    return Number(n!.n);
  });
}
