import { afterEach, describe, expect, it, vi } from 'vitest';
import { greenhouseAdapter, parseJobRef } from '../src/greenhouse.ts';

describe('greenhouse parseJobRef: applicationUrl-only fallback', () => {
  it('boards / job-boards / EU job-boards posting URLs', () => {
    expect(parseJobRef('https://boards.greenhouse.io/acme/jobs/123?gh_src=x', {}, 'jsearch:1')).toEqual({ slug: 'acme', id: '123' });
    expect(parseJobRef('https://job-boards.greenhouse.io/acme/jobs/456', {}, '')).toEqual({ slug: 'acme', id: '456' });
    expect(parseJobRef('https://job-boards.eu.greenhouse.io/polyai/jobs/4965884101', {}, '')).toEqual({ slug: 'polyai', id: '4965884101' });
  });
  it('embed form: for=<slug>&token=<id>', () => {
    expect(parseJobRef('https://job-boards.greenhouse.io/embed/job_app?for=n26&token=8239610', {}, '')).toEqual({ slug: 'n26', id: '8239610' });
    expect(parseJobRef('https://boards.greenhouse.io/embed/job_app?for=n26&token=8239610', {}, 'whatever')).toEqual({ slug: 'n26', id: '8239610' });
  });
  it('API URL', () => {
    expect(parseJobRef('https://boards-api.greenhouse.io/v1/boards/acme/jobs/789', {}, '')).toEqual({ slug: 'acme', id: '789' });
  });
  it('company page with ?gh_jid=<id>: id from the URL, slug only from the source config', () => {
    expect(parseJobRef('https://n26.com/en/careers/positions/8239610?gh_jid=8239610', { slug: 'n26' }, 'greenhouse:x')).toEqual({ slug: 'n26', id: '8239610' });
    expect(parseJobRef('https://example.com/careers?gh_jid=77', { boardToken: 'acme' }, '')).toEqual({ slug: 'acme', id: '77' });
    expect(() => parseJobRef('https://example.com/careers?gh_jid=77', {}, '')).toThrow(/cannot derive Greenhouse/);
  });
  it('the Greenhouse URL wins over a stale/foreign config slug; config and stored id still serve ATS-sourced jobs', () => {
    expect(parseJobRef('https://job-boards.greenhouse.io/real/jobs/5', { slug: 'stale' }, '')).toEqual({ slug: 'real', id: '5' });
    expect(parseJobRef('https://careers.acme.com/listing/x', { slug: 'acme' }, '5390799008')).toEqual({ slug: 'acme', id: '5390799008' });
    expect(parseJobRef('https://careers.acme.com/listing/x', { slug: 'acme' }, 'gh-5390799008')).toEqual({ slug: 'acme', id: '5390799008' });
  });
  it('non-numeric ids and garbage never produce a ref', () => {
    expect(() => parseJobRef('https://job-boards.greenhouse.io/acme/jobs/abc', {}, 'x')).toThrow();
    expect(() => parseJobRef('not a url', {}, '')).toThrow();
    expect(() => parseJobRef('https://job-boards.greenhouse.io/embed/job_app?for=n26&token=abc', {}, '')).toThrow();
  });
});

describe('greenhouse extractForm from an applicationUrl alone', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('hits the board API for the slug/id in the URL, ignoring an aggregator source config with no slug', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      calls.push(String(u));
      return new Response(JSON.stringify({ absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/123', questions: [{ label: 'First Name', required: true, fields: [{ name: 'first_name', type: 'input_text' }] }] }), { status: 200 });
    });
    const s = await greenhouseAdapter.extractForm({ url: 'https://www.google.com/job', applicationUrl: 'https://boards.greenhouse.io/acme/jobs/123', sourceConfig: { query: 'engineer' }, sourceJobId: 'jsearch:abc' });
    expect(calls).toEqual(['https://boards-api.greenhouse.io/v1/boards/acme/jobs/123?questions=true']);
    expect(s.applyUrl).toBe('https://job-boards.greenhouse.io/acme/jobs/123');
    expect(s.fields.map((f) => f.id)).toEqual(['first_name']);
  });
});
