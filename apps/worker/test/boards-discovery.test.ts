import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, type Db } from '@career-ops/db';
import type { JobSource } from '@career-ops/core';
import { BoardGuard, linkedinSource } from '@career-ops/sources';
import { createTestDb } from '@career-ops/db/testing';
import { createDiscoveryStage } from '../src/stages/discovery.ts';
import { fakeNetwork, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
const NOON = new Date('2026-10-07T16:00:00Z'); // 12:00 Toronto
beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(() => close());

const addBoard = (config: Record<string, unknown>) =>
  db.insert(schema.jobSources).values({ id: 'linkedin:main', kind: 'linkedin', name: 'LinkedIn', config, enabled: true });

describe('logged-in board sources in the discovery stage', () => {
  it('not connected: skipped quietly, adapter never called', async () => {
    await addBoard({ session_ok: false });
    let called = false;
    const adapter: JobSource = { ...linkedinSource, async *discover() { called = true; } };
    const r = await createDiscoveryStage({ http: fakeNetwork().http, now: () => NOON, getAdapter: () => adapter }).tick(makeCtx(db));
    expect(called).toBe(false);
    expect(r.counters).toMatchObject({ sources_skipped_not_connected: 1, sources_scanned: 0 });
  });

  it('challenge: persists counters, pauses 48 h, creates exactly ONE human task, no retry next tick', async () => {
    await addBoard({ session_ok: true });
    let scans = 0;
    const adapter: JobSource = {
      ...linkedinSource,
      async *discover(ctx) {
        scans++;
        const g = ctx.config.__guard as BoardGuard;
        g.recordSession();
        g.recordView();
        g.recordChallenge({ kind: 'captcha', detail: 'CAPTCHA element', url: 'https://www.linkedin.com/jobs/view/1/' });
      },
    };
    const stage = createDiscoveryStage({ http: fakeNetwork().http, now: () => NOON, getAdapter: () => adapter });
    const r = await stage.tick(makeCtx(db));
    expect(r.counters).toMatchObject({ board_challenges: 1 });
    const [src] = await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'linkedin:main'));
    expect(src!.blockedUntil!.toISOString()).toBe('2026-10-09T16:00:00.000Z');
    expect((src!.config.guard as any)).toMatchObject({ day: '2026-10-07', sessions: 1, views: 1, lastChallenge: { kind: 'captcha' } });
    const tasks = await db.select().from(schema.humanTasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ type: 'SOURCE_BLOCKED', title: 'LinkedIn needs you to sign in / verify' });
    expect(tasks[0]!.reason).toContain('npm run connect -- linkedin');
    expect(await db.select().from(schema.blockedEvents)).toHaveLength(1);

    await stage.tick(makeCtx(db));
    expect(scans).toBe(1);
    expect(await db.select().from(schema.humanTasks)).toHaveLength(1);
  });

  it('outside Toronto hours: skipped', async () => {
    await addBoard({ session_ok: true });
    const adapter: JobSource = { ...linkedinSource, async *discover() { throw new Error('should not run'); } };
    const r = await createDiscoveryStage({ http: fakeNetwork().http, now: () => new Date('2026-10-07T08:00:00Z'), getAdapter: () => adapter }).tick(makeCtx(db));
    expect(r.counters).toMatchObject({ sources_skipped_board_limits: 1 });
  });
});
