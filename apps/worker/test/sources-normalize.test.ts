import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, transitionJob, type Db } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { runRowStage } from '../src/runner.ts';
import { normalizeStage } from '../src/stages/normalize.ts';
import { addSource, insertJob, makeCtx } from './helpers.ts';

let db: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await addSource(db, 'acme');
  await addSource(db, 'globex', { id: 'lever:globex', kind: 'lever' });
  await addSource(db, 'rem', { id: 'remotive:main', kind: 'remotive', config: { queries: ['ai'] } });
});
afterEach(() => close());

const get = async (id: string) => (await db.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0]!;
const run = () => runRowStage(normalizeStage as never, makeCtx(db));
const TEXT = 'Build and ship LLM agents for enterprise customers across the company. '.repeat(4);

describe('multi-location merge', () => {
  it('merges the per-city copy into the original and still marks the newcomer DUPLICATE', async () => {
    const orig = await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Toronto, ON'], country: 'CA', descriptionText: TEXT, url: 'https://x.test/a', firstSeenAt: new Date('2026-01-01') });
    const vanc = await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Vancouver, BC'], descriptionText: TEXT, url: 'https://x.test/b', firstSeenAt: new Date('2026-01-02') });
    await run();
    const o = await get(orig.id);
    expect(o.status).toBe('VERIFIED');
    expect(o.locations).toEqual(['Toronto, ON', 'Vancouver, BC']);
    expect(o.country).toBe('CA');
    expect(Object.keys(o.provenance)).toContain(`locations.merged.${vanc.id}`);
    expect(await get(vanc.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_DESCRIPTION', duplicateOf: orig.id, reasonDetail: `merged locations into ${orig.id}` });
  });

  it('country becomes null when merged locations span countries; known locations are not re-added', async () => {
    const orig = await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Toronto, ON'], country: 'CA', descriptionText: TEXT, url: 'https://x.test/a', firstSeenAt: new Date('2026-01-01') });
    const same = await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Toronto, Ontario, Canada'], descriptionText: TEXT, url: 'https://x.test/same', firstSeenAt: new Date('2026-01-02') });
    const uk = await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['London, UK'], descriptionText: TEXT, url: 'https://x.test/uk', firstSeenAt: new Date('2026-01-03') });
    await run();
    const o = await get(orig.id);
    expect(o.locations).toEqual(['Toronto, ON', 'London, UK']);
    expect(o.country).toBeNull();
    // Same bucket: plain duplicate (fingerprint), nothing merged.
    expect(await get(same.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_FINGERPRINT' });
    expect((await get(same.id)).reasonDetail).not.toMatch(/merged/);
    expect((await get(uk.id)).reasonDetail).toBe(`merged locations into ${orig.id}`);
  });

  it('does not merge when titles differ (same description, different roles)', async () => {
    const orig = await insertJob(db, { company: 'Acme', title: 'Role A', locations: ['Toronto, ON'], descriptionText: TEXT, url: 'https://x.test/a', firstSeenAt: new Date('2026-01-01') });
    const other = await insertJob(db, { company: 'Acme', title: 'Role B', locations: ['Berlin'], descriptionText: TEXT, url: 'https://x.test/b', firstSeenAt: new Date('2026-01-02') });
    await run();
    expect((await get(orig.id)).locations).toEqual(['Toronto, ON']);
    expect(await get(other.id)).toMatchObject({ status: 'DUPLICATE', reasonCode: 'DUPLICATE_DESCRIPTION' });
    expect((await get(other.id)).reasonDetail).not.toMatch(/merged/);
  });

  it('re-triages an original REJECTED for MARKET_MISMATCH when the merge adds an in-market location', async () => {
    const orig = await insertJob(db, {
      company: 'Acme', title: 'AI Engineer', locations: ['Berlin, Germany'], country: 'DE', descriptionText: TEXT, url: 'https://x.test/a',
      status: 'REJECTED', reasonCode: 'MARKET_MISMATCH', firstSeenAt: new Date('2026-01-01'),
    });
    await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Toronto, ON'], descriptionText: TEXT, url: 'https://x.test/b', firstSeenAt: new Date('2026-01-02') });
    await run();
    const o = await get(orig.id);
    expect(o).toMatchObject({ status: 'VERIFIED', reasonCode: 'CONTENT_CHANGED', reasonDetail: 'CONTENT_CHANGED: new location', relevanceScore: null });
    expect(o.locations).toEqual(['Berlin, Germany', 'Toronto, ON']);
    const hist = await db.select().from(schema.jobStatusHistory).where(eq(schema.jobStatusHistory.jobId, orig.id));
    expect(hist.map((h) => `${h.fromStatus}>${h.toStatus}`)).toContain('REJECTED>VERIFIED');
  });

  it('keeps the rejection when the added location is not in market, or the reason is not MARKET_MISMATCH', async () => {
    const out = await insertJob(db, {
      company: 'Acme', title: 'AI Engineer', locations: ['Berlin, Germany'], country: 'DE', descriptionText: TEXT, url: 'https://x.test/a',
      status: 'REJECTED', reasonCode: 'MARKET_MISMATCH', firstSeenAt: new Date('2026-01-01'),
    });
    await insertJob(db, { company: 'Acme', title: 'AI Engineer', locations: ['Paris, France'], descriptionText: TEXT, url: 'https://x.test/b', firstSeenAt: new Date('2026-01-02') });
    const low = await insertJob(db, {
      company: 'Globex', title: 'ML Engineer', locations: ['Berlin, Germany'], country: 'DE', descriptionText: TEXT + ' globex', url: 'https://x.test/c',
      status: 'REJECTED', reasonCode: 'LOW_RELEVANCE', firstSeenAt: new Date('2026-01-01'),
    });
    await insertJob(db, { company: 'Globex', title: 'ML Engineer', locations: ['Toronto, ON'], descriptionText: TEXT + ' globex', url: 'https://x.test/d', firstSeenAt: new Date('2026-01-02') });
    await run();
    expect(await get(out.id)).toMatchObject({ status: 'REJECTED', reasonCode: 'MARKET_MISMATCH', locations: ['Berlin, Germany', 'Paris, France'] });
    expect(await get(low.id)).toMatchObject({ status: 'REJECTED', reasonCode: 'LOW_RELEVANCE', locations: ['Berlin, Germany', 'Toronto, ON'] });
  });
});

describe('ATS wins over aggregator copies', () => {
  const posting = { company: 'Acme', title: 'AI Engineer', descriptionText: TEXT };

  it('an aggregator job that arrives after (or before, while undiscovered) its ATS original is the duplicate', async () => {
    const agg = await insertJob(db, { ...posting, sourceId: 'remotive:main', url: 'https://remotive.com/x/1', locations: ['Worldwide'], firstSeenAt: new Date('2026-01-01') });
    const ats = await insertJob(db, { ...posting, sourceId: 'lever:globex', url: 'https://jobs.lever.co/acme/1', locations: ['Toronto, ON'], firstSeenAt: new Date('2026-01-02') });
    await run();
    expect((await get(ats.id)).status).toBe('VERIFIED');
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id, reasonCode: 'DUPLICATE_DESCRIPTION' });
  });

  it('an ATS job found later takes over from a still-NORMALIZED aggregator copy (swap)', async () => {
    const agg = await insertJob(db, { ...posting, sourceId: 'remotive:main', url: 'https://remotive.com/x/2', locations: ['Worldwide'], firstSeenAt: new Date('2026-01-01') });
    await transitionJob(db, { jobId: agg.id, from: 'DISCOVERED', to: 'NORMALIZED', actor: 'system', summary: 'x' });
    const ats = await insertJob(db, { ...posting, sourceId: 'lever:globex', url: 'https://jobs.lever.co/acme/2', locations: ['Toronto, ON'], firstSeenAt: new Date('2026-01-02') });
    await run(); // normalizeStage only claims DISCOVERED rows: the ATS job
    expect((await get(ats.id)).status).toBe('VERIFIED');
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id });
    expect((await get(agg.id)).reasonDetail).toMatch(/ATS posting .* preferred/);
  });

  it('demotes an aggregator copy that is already VERIFIED (not yet triaged) when the ATS posting arrives', async () => {
    const agg = await insertJob(db, { ...posting, sourceId: 'remotive:main', url: 'https://remotive.com/x/3', locations: ['Worldwide'], firstSeenAt: new Date('2026-01-01') });
    await run();
    expect((await get(agg.id)).status).toBe('VERIFIED');
    const ats = await insertJob(db, { ...posting, sourceId: 'lever:globex', url: 'https://jobs.lever.co/acme/3', locations: ['Toronto, ON'], firstSeenAt: new Date('2026-01-02') });
    await run();
    expect(await get(agg.id)).toMatchObject({ status: 'DUPLICATE', duplicateOf: ats.id });
    expect((await get(ats.id)).status).toBe('VERIFIED');
  });

  it('never merges locations from or into aggregator copies', async () => {
    const ats = await insertJob(db, { ...posting, sourceId: 'lever:globex', url: 'https://jobs.lever.co/acme/4', locations: ['Toronto, ON'], firstSeenAt: new Date('2026-01-01') });
    await insertJob(db, { ...posting, sourceId: 'remotive:main', url: 'https://remotive.com/x/4', locations: ['Worldwide'], firstSeenAt: new Date('2026-01-02') });
    await run();
    expect((await get(ats.id)).locations).toEqual(['Toronto, ON']);
  });
});
