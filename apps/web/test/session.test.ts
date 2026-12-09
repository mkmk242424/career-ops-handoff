import { describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOGIN_TTL_MS,
  consumeLoginCode,
  guardRequest,
  isAllowedHost,
  isAllowedOrigin,
  mintLoginCode,
  parseCookie,
  sessionValue,
  verifySession,
} from '../lib/session.ts';
import { mintLoginCode as mintFromScript } from '../../../scripts/dashboard-login.mjs';

const TOKEN = 'a'.repeat(64);
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'co-login-')), 'login.json');

describe('host allowlist', () => {
  it('accepts only loopback hosts on the configured port', () => {
    for (const h of ['127.0.0.1:3000', 'localhost:3000', '[::1]:3000', 'LOCALHOST:3000']) expect(isAllowedHost(h, 3000)).toBe(true);
    for (const h of ['evil.com', 'evil.com:3000', '127.0.0.1', '127.0.0.1:3001', 'localhost.evil.com:3000', '127.0.0.1:3000.evil.com', '', null, undefined]) {
      expect(isAllowedHost(h as string, 3000)).toBe(false);
    }
    expect(isAllowedHost('127.0.0.1:4555', 4555)).toBe(true);
  });
});

describe('origin / request guard', () => {
  it('origin must be http loopback with the right port', () => {
    expect(isAllowedOrigin('http://127.0.0.1:3000', 3000)).toBe(true);
    expect(isAllowedOrigin('http://localhost:3000', 3000)).toBe(true);
    expect(isAllowedOrigin('https://127.0.0.1:3000', 3000)).toBe(false);
    expect(isAllowedOrigin('http://evil.com:3000', 3000)).toBe(false);
    expect(isAllowedOrigin('null', 3000)).toBe(false);
    expect(isAllowedOrigin(null, 3000)).toBe(false);
  });
  const ok = { method: 'POST', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', secFetchSite: 'same-origin' };
  it('passes a same-origin POST', () => expect(guardRequest(ok, 3000)).toBeNull());
  it('rejects a rebinding host even when origin matches it', () => {
    expect(guardRequest({ ...ok, host: 'evil.com:3000', origin: 'http://evil.com:3000' }, 3000)).toBe('bad host');
  });
  it('rejects POST without or with a foreign origin, and cross-site fetches', () => {
    expect(guardRequest({ ...ok, origin: null }, 3000)).toBe('bad origin');
    expect(guardRequest({ ...ok, origin: 'http://evil.com' }, 3000)).toBe('bad origin');
    expect(guardRequest({ ...ok, secFetchSite: 'cross-site' }, 3000)).toBe('cross-site request');
    expect(guardRequest({ ...ok, secFetchSite: 'same-site' }, 3000)).toBe('cross-site request');
  });
  it('GET only needs a good host', () => {
    expect(guardRequest({ method: 'GET', host: 'localhost:3000', origin: null, secFetchSite: 'cross-site' }, 3000)).toBeNull();
    expect(guardRequest({ method: 'GET', host: 'evil.com', origin: null, secFetchSite: null }, 3000)).toBe('bad host');
  });
});

describe('session cookie', () => {
  it('verifies the HMAC and rejects anything else', () => {
    const v = sessionValue(TOKEN);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(v).not.toContain(TOKEN);
    expect(verifySession(v, TOKEN)).toBe(true);
    expect(verifySession(v, 'b'.repeat(64))).toBe(false);
    expect(verifySession('x' + v.slice(1), TOKEN)).toBe(false);
    expect(verifySession(v.slice(0, 63), TOKEN)).toBe(false);
    expect(verifySession('', TOKEN)).toBe(false);
    expect(verifySession(v, null)).toBe(false); // fail closed without a token
  });
  it('parses the cookie header', () => {
    expect(parseCookie('a=1; co_session=abc; b=2')).toBe('abc');
    expect(parseCookie('a=1')).toBeNull();
    expect(parseCookie(null)).toBeNull();
  });
});

describe('one-time login code', () => {
  it('is single use and stores only a hash', () => {
    const f = tmpFile();
    const code = mintLoginCode(f);
    expect(readFileSync(f, 'utf8')).not.toContain(code);
    expect(consumeLoginCode(code, f)).toBe(true);
    expect(existsSync(f)).toBe(false);
    expect(consumeLoginCode(code, f)).toBe(false);
  });
  it('expires after the TTL', () => {
    const f = tmpFile();
    const code = mintLoginCode(f, 1_000);
    expect(consumeLoginCode(code, f, 1_000 + LOGIN_TTL_MS + 1)).toBe(false);
    expect(consumeLoginCode(code, f, 1_000)).toBe(false); // file removed on expiry
  });
  it('a wrong guess fails without burning the real code; empty/oversized input fails', () => {
    const f = tmpFile();
    const code = mintLoginCode(f);
    expect(consumeLoginCode('0'.repeat(48), f)).toBe(false);
    expect(consumeLoginCode('', f)).toBe(false);
    expect(consumeLoginCode('z'.repeat(1000), f)).toBe(false);
    expect(consumeLoginCode(null, f)).toBe(false);
    expect(consumeLoginCode(code, f)).toBe(true);
  });
  it('a newer code replaces the older one', () => {
    const f = tmpFile();
    const a = mintLoginCode(f);
    const b = mintLoginCode(f);
    expect(consumeLoginCode(a, f)).toBe(false);
    expect(consumeLoginCode(b, f)).toBe(true);
  });
  it('codes minted by the launcher script verify in the web app', () => {
    const f = tmpFile();
    expect(consumeLoginCode(mintFromScript(f), f)).toBe(true);
  });
});
