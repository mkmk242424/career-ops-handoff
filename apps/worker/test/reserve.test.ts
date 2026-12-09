import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultSettings } from '@career-ops/core';
import { schema, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { DeferError, reserveForApplications } from '../src/stage.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

async function spend(db: Db, n: number) {
  await db.insert(schema.llmCalls).values(
    Array.from({ length: n }, (_, i) => ({ role: 'fast', model: 'claude-cli:sonnet', promptId: 'p', promptVersion: '1', inputHash: `h${i}`, outputTokens: 10 })),
  );
}

describe('reserveForApplications', () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
  });
  afterEach(async () => {
    await close();
  });
  const ctx = () => {
    const settings = defaultSettings();
    settings.budget.dailySubscriptionCalls = 300;
    return makeCtx(db, { settings });
  };

  it('lets job reviews use the reserve while no application is in progress, but never the last calls', async () => {
    await spend(db, 200); // past the 60% share (180)
    await expect(reserveForApplications(ctx())).resolves.toBeUndefined();
    await spend(db, 60); // 260: only the last 40 are left
    await expect(reserveForApplications(ctx())).rejects.toBeInstanceOf(DeferError);
  });

  it('keeps the reserve for an application in progress', async () => {
    await spend(db, 190);
    await addSource(db, 'acme');
    const job = await insertJob(db);
    await db.insert(schema.applications).values({ jobId: job.id, ats: 'greenhouse', status: 'FORM_FILLED' });
    await expect(reserveForApplications(ctx())).rejects.toBeInstanceOf(DeferError);
  });
});
