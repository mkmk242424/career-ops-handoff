import { describe, expect, it } from 'vitest';
import { resolveGreenhouseCompanyLink, slugCandidates } from '../src/resolve-apply.ts';

/** A fake fetch: maps URL prefixes to responses; anything else is a 404. */
function fakeFetch(routes: Record<string, { status?: number; url?: string; body?: string }>): typeof fetch {
  return (async (input: string | URL) => {
    const href = String(input);
    const key = Object.keys(routes).find((k) => href.startsWith(k));
    const r = key ? routes[key]! : { status: 404 };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, url: r.url ?? href, text: async () => r.body ?? '' } as Response;
  }) as typeof fetch;
}

describe('slugCandidates', () => {
  it('builds board slugs from a company name', () => {
    expect(slugCandidates('Mozilla / Thunderbird')).toEqual(['mozilla', 'mozillathunderbird', 'mozilla-thunderbird']);
    expect(slugCandidates('Acme Technologies Inc.')).toEqual(['acme']);
  });
});

describe('resolveGreenhouseCompanyLink', () => {
  it('follows a grnh.se short link to the company page and confirms the board through the API', async () => {
    const f = fakeFetch({
      'https://grnh.se/abc': { url: 'https://www.example.org/careers/?gh_jid=123' },
      'https://boards-api.greenhouse.io/v1/boards/example/jobs/123': {},
    });
    expect(await resolveGreenhouseCompanyLink('https://grnh.se/abc', 'Example', f)).toEqual({
      kind: 'greenhouse', slug: 'example', jobId: '123', postingUrl: 'https://job-boards.greenhouse.io/example/jobs/123',
    });
  });

  it('prefers the board named by the page embed script over the company name', async () => {
    const f = fakeFetch({
      'https://ascend.example/jobs': { body: '<script src="https://boards.greenhouse.io/embed/job_board/js?for=ascendpartners"></script>' },
      'https://boards-api.greenhouse.io/v1/boards/ascendpartners/jobs/55': {},
    });
    const ref = await resolveGreenhouseCompanyLink('https://ascend.example/jobs?gh_jid=55', 'Ascend', f);
    expect(ref?.slug).toBe('ascendpartners');
  });

  it('returns null when no board confirms the job (closed or unknown)', async () => {
    const f = fakeFetch({ 'https://shop.example/job': { body: '' } });
    expect(await resolveGreenhouseCompanyLink('https://shop.example/job?gh_jid=9', 'Shop', f)).toBeNull();
  });
});
