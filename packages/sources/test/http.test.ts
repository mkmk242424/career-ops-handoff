import { describe, expect, it } from 'vitest';
import { BlockedError } from '@career-ops/core';
import { createHttpClient } from '../src/http.ts';

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const client = (f: typeof fetch, extra = {}) => createHttpClient({ fetchImpl: f, perHostIntervalMs: 0, ...extra });

describe('http client', () => {
  it('sends an honest user agent and returns json', async () => {
    let ua = '';
    const { fn } = fakeFetch((_u, init) => {
      ua = (init?.headers as Record<string, string>)['user-agent']!;
      return new Response(JSON.stringify({ ok: 1 }), { headers: { 'content-type': 'application/json' } });
    });
    const res = await client(fn).get('https://api.example.com/x');
    expect(await res.json()).toEqual({ ok: 1 });
    expect(ua).toMatch(/^career-ops-agent\/0\.1/);
  });

  it.each([401, 403, 429])('throws BlockedError on %i with Retry-After', async (status) => {
    const { fn } = fakeFetch(() => new Response('no', { status, headers: { 'retry-after': '120' } }));
    const err = await client(fn)
      .get('https://api.example.com/x')
      .catch((e) => e);
    expect(err).toBeInstanceOf(BlockedError);
    expect(err.status).toBe(status);
    expect(err.retryAfterMs).toBe(120_000);
  });

  it('throws BlockedError on challenge pages', async () => {
    const { fn } = fakeFetch(
      () => new Response('<html><title>Just a moment...</title><div id="cf-challenge"></div></html>', { headers: { 'content-type': 'text/html' } }),
    );
    await expect(client(fn).get('https://jobs.example.com/')).rejects.toBeInstanceOf(BlockedError);
  });

  it('respects robots.txt only when asked and caches it', async () => {
    const { fn, calls } = fakeFetch((url) =>
      url.endsWith('/robots.txt') ? new Response('User-agent: *\nDisallow: /private\nAllow: /private/ok\n') : new Response('hello'),
    );
    const c = client(fn);
    await expect(c.get('https://site.example.com/private/x', { respectRobots: true })).rejects.toBeInstanceOf(BlockedError);
    expect(await (await c.get('https://site.example.com/private/ok/y', { respectRobots: true })).text()).toBe('hello');
    expect(await (await c.get('https://site.example.com/public', { respectRobots: true })).text()).toBe('hello');
    expect(calls.filter((u) => u.endsWith('/robots.txt'))).toHaveLength(1);
    const noRobots = fakeFetch(() => new Response('x'));
    await client(noRobots.fn).get('https://api.example.com/private', { respectRobots: false });
    expect(noRobots.calls).toEqual(['https://api.example.com/private']);
  });

  it('serializes requests per host with a minimum interval', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const { fn } = fakeFetch(() => new Response('x'));
    const c = createHttpClient({
      fetchImpl: fn,
      perHostIntervalMs: 1000,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    await Promise.all([c.get('https://a.example.com/1'), c.get('https://a.example.com/2'), c.get('https://b.example.com/1')]);
    expect(sleeps).toEqual([1000]);
  });

  it('does not treat an ordinary page that merely mentions captcha as a challenge', async () => {
    const { fn } = fakeFetch(
      () => new Response('<html><body><h1>Engineer</h1><p>We use captcha-free hiring and never ask you to solve a captcha.</p></body></html>', { headers: { 'content-type': 'text/html' } }),
    );
    const res = await client(fn).get('https://jobs.example.com/1');
    expect(res.status).toBe(200);
  });

  it('detects a 503 Cloudflare challenge and a g-recaptcha form', async () => {
    const cf = fakeFetch(() => new Response('<html><body><div id="cf-browser-verification"></div></body></html>', { status: 503, headers: { 'content-type': 'text/html' } }));
    await expect(client(cf.fn).get('https://jobs.example.com/')).rejects.toBeInstanceOf(BlockedError);
    const rc = fakeFetch(
      () => new Response('<html><form action="/verify"><div class="g-recaptcha" data-sitekey="k"></div></form></html>', { headers: { 'content-type': 'text/html' } }),
    );
    await expect(client(rc.fn).get('https://jobs.example.com/')).rejects.toBeInstanceOf(BlockedError);
    // g-recaptcha outside a form (e.g. a script reference in an application page) is not a block
    const ok = fakeFetch(() => new Response('<html><script src="x"></script><p>g-recaptcha is mentioned in docs</p></html>', { headers: { 'content-type': 'text/html' } }));
    expect((await client(ok.fn).get('https://jobs.example.com/')).status).toBe(200);
  });

  it('re-checks robots.txt on a cross-host redirect for robots-checked fetches', async () => {
    const { fn, calls } = fakeFetch((url) => {
      if (url === 'https://a.example.com/robots.txt') return new Response('User-agent: *\nAllow: /\n');
      if (url === 'https://b.example.com/robots.txt') return new Response('User-agent: *\nDisallow: /jobs\n');
      if (url === 'https://a.example.com/start') return new Response(null, { status: 302, headers: { location: 'https://b.example.com/jobs/1' } });
      return new Response('landed');
    });
    const err = await client(fn)
      .get('https://a.example.com/start', { respectRobots: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BlockedError);
    expect(err.reason).toMatch(/robots/);
    expect(calls).not.toContain('https://b.example.com/jobs/1');
    expect(calls).toContain('https://b.example.com/robots.txt');
  });

  it('follows an allowed redirect for robots-checked fetches and reports the final url', async () => {
    const { fn } = fakeFetch((url) => {
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n');
      if (url === 'https://a.example.com/start') return new Response(null, { status: 301, headers: { location: '/final' } });
      return new Response('landed');
    });
    const res = await client(fn).get('https://a.example.com/start', { respectRobots: true });
    expect(await res.text()).toBe('landed');
    expect(res.url).toBe('https://a.example.com/final');
  });
});
