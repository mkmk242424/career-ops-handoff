import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { CanonicalJob, type HttpClient, type RawJob, type RawJobRef, type SourceContext } from '@career-ops/core';
import { schema } from '@career-ops/db';
import { createTestDb } from '@career-ops/db/testing';
import { decodeEntities, greenhouseSource, htmlToText, splitLocations } from '../src/greenhouse.ts';
import { seedSourcesFromPortals } from '../src/seed.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/greenhouse-polyai.json', import.meta.url), 'utf-8'));
const config = { slug: 'polyai', company: 'PolyAI' };
const now = () => new Date('2026-10-06T12:00:00Z');

function http(): HttpClient {
  return {
    async get(url) {
      expect(url).toBe('https://boards-api.greenhouse.io/v1/boards/polyai/jobs?content=true');
      return { status: 200, url, headers: {}, text: async () => JSON.stringify(fixture), json: async () => fixture };
    },
  };
}

describe('greenhouse adapter', () => {
  it('discovers one ref per job with inline payloads (single request)', async () => {
    const ctx: SourceContext = { http: http(), config, signal: new AbortController().signal, now };
    const refs: RawJobRef[] = [];
    for await (const r of greenhouseSource.discover(ctx)) refs.push(r);
    expect(refs).toHaveLength(fixture.jobs.length);
    expect(refs[0]!.inline).toEqual(fixture.jobs[0]);
  });

  it('extracts a valid canonical job with provenance', () => {
    const j = fixture.jobs[0];
    const raw: RawJob = { ref: { sourceJobId: String(j.id), url: j.absolute_url, inline: j }, payload: j, fetchedAt: now().toISOString() };
    const job = greenhouseSource.extract(raw, { config, now });
    expect(() => CanonicalJob.parse(job)).not.toThrow();
    expect(job.company).toBe('PolyAI');
    expect(job.sourceJobId).toBe(String(j.id));
    expect(job.url).toBe(j.absolute_url);
    expect(job.descriptionHtml).toMatch(/^<div/);
    expect(job.descriptionText).not.toMatch(/<[a-z]/i);
    expect(job.descriptionText).not.toMatch(/&lt;|&amp;amp;/);
    expect(job.descriptionText.length).toBeGreaterThan(200);
    expect(job.locations).toEqual(['United States']);
    expect(job.country).toBe('US');
    expect(job.postedAt).toBe(new Date(j.updated_at).toISOString());
    expect(job.discoveryMethod).toBe('api');
    expect(job.provenance.locations).toMatchObject({ method: 'api_field', path: 'location.name', source: 'greenhouse:polyai' });
    expect(job.provenance.title?.path).toBe('title');
  });

  it('helpers decode, strip and split', () => {
    expect(decodeEntities('&lt;p&gt;a &amp;amp; b&lt;/p&gt;')).toBe('<p>a &amp; b</p>');
    expect(htmlToText('<p>Hello&nbsp;<b>world</b></p><ul><li>one</li><li>two</li></ul>')).toBe('Hello world\n- one\n- two');
    expect(splitLocations('Toronto, ON; Remote - Canada | New York')).toEqual(['Toronto, ON', 'Remote - Canada', 'New York']);
  });
});

describe('seedSourcesFromPortals', () => {
  it('upserts greenhouse sources, disables unimplemented kinds, and is idempotent', async () => {
    const { db, close } = await createTestDb();
    const dir = mkdtempSync(join(tmpdir(), 'portals-'));
    writeFileSync(
      join(dir, 'portals.yml'),
      [
        'tracked_companies:',
        '  - name: PolyAI',
        '    careers_url: https://job-boards.eu.greenhouse.io/polyai',
        '    api: https://boards-api.greenhouse.io/v1/boards/polyai/jobs',
        '    enabled: true',
        '  - name: Off Co',
        '    careers_url: https://job-boards.greenhouse.io/offco',
        '    enabled: false',
        '  - name: Leverco',
        '    careers_url: https://jobs.lever.co/leverco',
        '    enabled: true',
        '  - name: Custom',
        '    careers_url: https://example.com/careers',
        '    enabled: true',
        '',
      ].join('\n'),
    );
    const r1 = await seedSourcesFromPortals(db, dir);
    const r2 = await seedSourcesFromPortals(db, dir);
    expect(r2).toEqual(r1);
    const rows = await db.select().from(schema.jobSources);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(Object.keys(byId).sort()).toEqual(['adzuna:main', 'greenhouse:offco', 'greenhouse:polyai', 'hn:whoishiring', 'indeed:main', 'jooble:main', 'jsearch:main', 'lever:leverco', 'linkedin:main', 'remotive:main', 'weworkremotely:programming', 'ziprecruiter:main']);
    expect(byId['linkedin:main']).toMatchObject({ kind: 'linkedin', enabled: false, config: { session_ok: false } });
    expect(byId['jsearch:main']).toMatchObject({ kind: 'jsearch', enabled: true, config: { monthlyQuota: 190, queriesPerDay: 6 } });
    expect(byId['adzuna:main']!.config).toMatchObject({ dailyQuota: 200 });
    expect(byId['jooble:main']!.config).toMatchObject({ dailyQuota: 100 });
    expect((byId['jsearch:main']!.config.queries as unknown[]).length).toBeGreaterThan(0);
    expect(byId['greenhouse:polyai']).toMatchObject({ enabled: true, config: { slug: 'polyai', company: 'PolyAI' } });
    expect(byId['greenhouse:offco']!.enabled).toBe(false);
    expect(byId['lever:leverco']).toMatchObject({ enabled: true, tosNote: null, config: { slug: 'leverco', company: 'Leverco' } });
    expect(byId['remotive:main']).toMatchObject({ kind: 'remotive', enabled: true, tosNote: 'Data via Remotive — link back required' });
    expect(byId['weworkremotely:programming']).toMatchObject({ kind: 'weworkremotely', enabled: true });
    expect(byId['hn:whoishiring']).toMatchObject({ kind: 'hn_whoishiring', enabled: true });
    await close();
  });

  it('enables rows left by the old "not implemented" seed, but never overrides a manual disable or a new aggregator edit', async () => {
    const { db, close } = await createTestDb();
    const dir = mkdtempSync(join(tmpdir(), 'portals-'));
    writeFileSync(
      join(dir, 'portals.yml'),
      [
        'title_filter:',
        '  positive: ["AI", "ML", "LLM", "Agent", "Agentic", "GenAI", "NLP"]',
        'tracked_companies:',
        '  - name: Old Lever',
        '    careers_url: https://jobs.lever.co/oldlever',
        '    enabled: true',
        '  - name: Manual Off',
        '    careers_url: https://jobs.ashbyhq.com/manualoff',
        '    enabled: true',
        '  - name: Wk',
        '    careers_url: https://apply.workable.com/wk',
        '    enabled: true',
        '',
      ].join('\n'),
    );
    await db.insert(schema.jobSources).values([
      { id: 'lever:oldlever', kind: 'lever', name: 'Old Lever', config: {}, enabled: false, tosNote: 'adapter not yet implemented' },
      { id: 'ashby:manualoff', kind: 'ashby', name: 'Manual Off', config: {}, enabled: false, tosNote: null },
    ]);
    await seedSourcesFromPortals(db, dir);
    const rows = Object.fromEntries((await db.select().from(schema.jobSources)).map((r) => [r.id, r]));
    expect(rows['lever:oldlever']).toMatchObject({ enabled: true, tosNote: null });
    expect(rows['ashby:manualoff']!.enabled).toBe(false);
    expect(rows['workable:wk']).toMatchObject({ enabled: false, tosNote: 'adapter not yet implemented' });
    // Remotive queries: first ~5 positive terms of >= 3 chars; scans spaced 6h x queries apart.
    expect(rows['remotive:main']!.config).toEqual({ queries: ['LLM', 'Agent', 'Agentic', 'GenAI', 'NLP'], minIntervalMs: 30 * 3600_000 });

    // Aggregators are created once: later edits survive re-seeding.
    await db.update(schema.jobSources).set({ enabled: false }).where(eq(schema.jobSources.id, 'hn:whoishiring'));
    await seedSourcesFromPortals(db, dir);
    expect((await db.select().from(schema.jobSources).where(eq(schema.jobSources.id, 'hn:whoishiring')))[0]!.enabled).toBe(false);
    await close();
  });
});
