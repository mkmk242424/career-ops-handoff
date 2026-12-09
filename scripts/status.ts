#!/usr/bin/env node
// Read-only: is the worker running, and has anything been submitted?
import { sql } from 'drizzle-orm';
import { createDb } from '@career-ops/db';

const db = createDb(process.env.DATABASE_URL!);
const q = async (text: string) => (await db.execute(sql.raw(text))).rows ?? (await db.execute(sql.raw(text)));

console.log('=== application status counts ===');
console.log((await db.execute(sql`select status, count(*) from applications group by status order by count(*) desc`)).rows);

console.log('\n=== most recent agent_runs (is the worker alive?) ===');
console.log((await db.execute(sql`select id, mode, status, started_at, heartbeat_at, finished_at from agent_runs order by started_at desc limit 5`)).rows);

console.log('\n=== recent submit-related events (last 20) ===');
console.log((await db.execute(sql`select created_at, action, result, summary from agent_events where action ilike '%submit%' or action ilike '%applied%' or action = 'DOCUMENT_CREATED' order by created_at desc limit 20`)).rows);
process.exit(0);
