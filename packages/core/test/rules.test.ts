import { describe, expect, it } from 'vitest';
import { applyRules, defaultSettings, isFallbackJob, isJobTooOld, jobAgeDays, type RuleJob } from '../src/index.ts';

const settings = defaultSettings(); // markets CA/US, allowRemoteGlobal, all policies
const titleFilter = { positive: ['AI', 'ML', 'Engineer'], negative: ['Intern', 'Sales'] };
const base: RuleJob = { title: 'Senior AI Engineer', country: 'CA', remotePolicy: 'hybrid', employmentType: 'full_time' };
const run = (job: Partial<RuleJob>, extra: Partial<Parameters<typeof applyRules>[1]> = {}) =>
  applyRules({ ...base, ...job }, { settings, titleFilter, ...extra });

describe('applyRules', () => {
  it('passes a clean job with no hits', () => {
    const r = run({});
    expect(r).toEqual({ pass: true, hits: [], notes: [] });
  });

  it('title negative / no positive', () => {
    expect(run({ title: 'Sales AI Lead' }).hits[0]?.code).toBe('TITLE_NEGATIVE');
    const r = run({ title: 'Barista' });
    expect(r.pass).toBe(false);
    expect(r.hits[0]?.code).toBe('TITLE_NO_POSITIVE');
    expect(r.hits[0]?.detail).toContain('Barista');
  });

  describe('market', () => {
    it('rejects an out-of-market country', () => {
      const r = run({ country: 'DE', remotePolicy: 'onsite' });
      expect(r.hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
    });
    it('accepts in-market country (case-insensitive)', () => {
      expect(run({ country: 'us' }).pass).toBe(true);
    });
    it('remote job abroad passes when allowRemoteGlobal', () => {
      expect(run({ country: 'DE', remotePolicy: 'remote' }).pass).toBe(true);
    });
    it('remote job abroad fails when global remote is disallowed', () => {
      const s = { markets: { ...settings.markets, allowRemoteGlobal: false } };
      const r = applyRules({ ...base, country: 'DE', remotePolicy: 'remote' }, { settings: s, titleFilter });
      expect(r.hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
    });
    it('worldwide board locations: Capco / GitLab abroad are rejected, a Canada-remote listing passes', () => {
      const s = { markets: { ...settings.markets, allowRemoteGlobal: false, remoteOnlyCountries: ['US'] } };
      const rule = (locations: string[], remotePolicy = 'unknown') => applyRules({ ...base, country: null, remotePolicy, locations }, { settings: s, titleFilter });
      expect(rule(['Slovakia - Bratislava']).hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
      expect(rule(['Czech Republic', 'Czech Republic - Brno', 'Czech Republic - Prague']).hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
      expect(rule(['China - Hong Kong']).hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
      expect(rule(['Bogota, Colombia (Remote Friendly)'], 'remote').hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
      expect(rule(['Remote, Poland'], 'remote').hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
      expect(rule(['Remote, Canada', 'Remote, United States', 'Remote, Israel'], 'remote').pass).toBe(true);
      expect(rule(['Markham, ON'], 'hybrid').pass).toBe(true);
    });
    it('UNKNOWN country passes with a note (never silently dropped)', () => {
      const r = run({ country: null });
      expect(r.pass).toBe(true);
      expect(r.notes.join(' ')).toMatch(/country unknown/);
      expect(run({ country: undefined, remotePolicy: 'onsite' }).pass).toBe(true);
    });
  });

  describe('remote policy', () => {
    const s = { markets: { ...settings.markets, remotePolicies: ['remote', 'hybrid'] as ('remote' | 'hybrid')[] } };
    it('rejects policy not allowed', () => {
      const r = applyRules({ ...base, remotePolicy: 'onsite' }, { settings: s, titleFilter });
      expect(r.hits.map((h) => h.code)).toEqual(['REMOTE_POLICY_MISMATCH']);
    });
    it('unknown policy is judged against the list like any other value', () => {
      expect(applyRules({ ...base, remotePolicy: undefined }, { settings: s, titleFilter }).hits[0]?.code).toBe('REMOTE_POLICY_MISMATCH');
      expect(run({ remotePolicy: 'unknown' }).pass).toBe(true); // default list includes unknown
    });
  });

  describe('employment type', () => {
    it.each(['internship', 'temporary', 'part_time'])('rejects %s', (t) => {
      expect(run({ employmentType: t }).hits.map((h) => h.code)).toEqual(['EMPLOYMENT_TYPE_MISMATCH']);
    });
    it.each(['full_time', 'contract'])('accepts %s', (t) => {
      expect(run({ employmentType: t }).pass).toBe(true);
    });
    it('unknown passes with a note', () => {
      const r = run({ employmentType: 'unknown' });
      expect(r.pass).toBe(true);
      expect(r.notes.join(' ')).toMatch(/employment type unknown/);
    });
  });

  describe('salary floor', () => {
    it('is skipped when no floor configured', () => {
      expect(run({ salaryMax: 10 }).pass).toBe(true);
    });
    it('rejects only when salaryMax is known and below floor', () => {
      expect(run({ salaryMax: 90_000 }, { minSalaryUsd: 120_000 }).hits.map((h) => h.code)).toEqual(['BELOW_SALARY_FLOOR']);
      expect(run({ salaryMax: 130_000 }, { minSalaryUsd: 120_000 }).pass).toBe(true);
      expect(run({ salaryMax: 120_000 }, { minSalaryUsd: 120_000 }).pass).toBe(true);
    });
    it('unknown salary passes with a note even if salaryMin is low', () => {
      const r = run({ salaryMax: null, salaryMin: 10 }, { minSalaryUsd: 120_000 });
      expect(r.pass).toBe(true);
      expect(r.notes.join(' ')).toMatch(/salary unknown/);
    });
  });

  describe('deal breakers', () => {
    it('matches case-insensitively in the title', () => {
      const r = run({ title: 'AI Engineer (Security Clearance Required)' }, { dealBreakers: ['security clearance'] });
      expect(r.hits.map((h) => h.code)).toEqual(['DEAL_BREAKER']);
      expect(r.hits[0]?.detail).toContain('security clearance');
    });
    it('ignores blank phrases and non-matches', () => {
      expect(run({}, { dealBreakers: ['', '  ', 'java'] }).pass).toBe(true);
    });
  });

  it('collects every hit (not just the first), with first hit = title', () => {
    const r = run({ title: 'Sales Rep', country: 'DE', remotePolicy: 'onsite', employmentType: 'internship' }, { dealBreakers: ['rep'] });
    expect(r.pass).toBe(false);
    expect(r.hits.map((h) => h.code)).toEqual(['TITLE_NEGATIVE', 'MARKET_MISMATCH', 'EMPLOYMENT_TYPE_MISMATCH', 'DEAL_BREAKER']);
  });
});

describe('market check across several locations (country unknown)', () => {
  it('rejects when every location resolves outside the markets', () => {
    const r = run({ country: undefined, remotePolicy: 'onsite', locations: ['Madrid', 'Munich', 'Sydney'] });
    expect(r.hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
  });
  it('passes when any location is in the markets', () => {
    expect(run({ country: undefined, remotePolicy: 'onsite', locations: ['San Francisco, CA', 'London', 'Toronto'] }).pass).toBe(true);
  });
  it('passes (with a note) when some location is unresolvable', () => {
    const r = run({ country: undefined, remotePolicy: 'onsite', locations: ['Madrid', 'Atlantis'] });
    expect(r.pass).toBe(true);
    expect(r.notes).toContain('country unknown: market check skipped');
  });
});

describe('remote-only countries', () => {
  const s = { markets: { ...settings.markets, remoteOnlyCountries: ['US'] } };
  const r = (job: Partial<RuleJob>) => applyRules({ ...base, ...job }, { settings: s, titleFilter });
  it('rejects non-remote roles in a remote-only country', () => {
    expect(r({ country: 'US', remotePolicy: 'hybrid' }).hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
    expect(r({ country: 'US', remotePolicy: 'unknown' }).hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
  });
  it('accepts remote roles there, and any role in other market countries', () => {
    expect(r({ country: 'US', remotePolicy: 'remote' }).pass).toBe(true);
    expect(r({ country: 'CA', remotePolicy: 'onsite' }).pass).toBe(true);
  });
  it('multi-location: SF + NYC onsite rejected, SF + Toronto onsite accepted', () => {
    expect(r({ country: undefined, remotePolicy: 'onsite', locations: ['San Francisco, CA', 'New York, NY'] }).pass).toBe(false);
    expect(r({ country: undefined, remotePolicy: 'onsite', locations: ['San Francisco, CA', 'Toronto'] }).pass).toBe(true);
  });
});

describe('freshness (maxJobAgeDays)', () => {
  const now = new Date('2026-10-08T12:00:00Z');
  const fresh = { ...settings, maxJobAgeDays: 2 };
  it('rejects a job posted more than the limit ago', () => {
    const r = applyRules({ ...base, postedAt: '2026-10-05T12:00:00Z' }, { settings: fresh, titleFilter, now });
    expect(r.hits.map((h) => h.code)).toEqual(['JOB_TOO_OLD']);
  });
  it('accepts a job inside the limit', () => {
    expect(applyRules({ ...base, postedAt: '2026-10-07T00:00:00Z' }, { settings: fresh, titleFilter, now }).pass).toBe(true);
  });
  it('falls back to first-seen when there is no posting date', () => {
    expect(applyRules({ ...base, postedAt: null, firstSeenAt: new Date('2026-10-01T00:00:00Z') }, { settings: fresh, titleFilter, now }).hits[0]?.code).toBe('JOB_TOO_OLD');
    expect(applyRules({ ...base, postedAt: null, firstSeenAt: null }, { settings: fresh, titleFilter, now }).pass).toBe(true);
  });
  it('0 disables the limit', () => {
    expect(applyRules({ ...base, postedAt: '2020-01-01T00:00:00Z' }, { settings: { ...settings, maxJobAgeDays: 0 }, titleFilter, now }).pass).toBe(true);
  });
  it('jobAgeDays / isJobTooOld', () => {
    expect(jobAgeDays({ postedAt: '2026-10-07T12:00:00Z' }, now)).toBeCloseTo(1);
    expect(isJobTooOld({ postedAt: '2026-10-07T12:00:00Z' }, 2, now)).toBe(false);
    expect(isJobTooOld({ postedAt: '2026-10-05T12:00:00Z' }, 2, now)).toBe(true);
  });
});

describe('fallback markets (US remote open to Canadians)', () => {
  const markets = { ...settings.markets, countries: ['CA', 'US'], allowRemoteGlobal: false, remotePolicies: ['remote', 'hybrid', 'unknown'] as ('remote' | 'hybrid' | 'unknown')[], remoteOnlyCountries: ['US'], fallbackCountries: ['US'] };
  const s = { ...settings, markets };
  const go = (job: Partial<RuleJob>) => applyRules({ ...base, ...job }, { settings: s, titleFilter });

  it('rejects a US remote role that never mentions Canada', () => {
    const r = go({ country: 'US', remotePolicy: 'remote', descriptionText: 'Remote across the United States.' });
    expect(r.hits.map((h) => h.code)).toEqual(['MARKET_MISMATCH']);
    expect(r.hits[0]!.detail).toContain('Canada');
  });
  it('accepts a US remote role open to Canada (text or location)', () => {
    expect(go({ country: 'US', remotePolicy: 'remote', descriptionText: 'Open to candidates in the US or Canada.' }).pass).toBe(true);
    expect(go({ country: undefined, locations: ['Remote - US', 'Remote - Canada'], remotePolicy: 'remote' }).pass).toBe(true);
  });
  it('rejects a US-only role even when Canada is named', () => {
    expect(go({ country: 'US', remotePolicy: 'remote', descriptionText: 'Our Canada team is great. You must reside in the United States.' }).pass).toBe(false);
  });
  it('rejects a US hybrid role and Canadian on-site roles', () => {
    expect(go({ country: 'US', remotePolicy: 'hybrid', descriptionText: 'Canada ok' }).pass).toBe(false);
    expect(go({ country: 'CA', remotePolicy: 'onsite' }).hits.map((h) => h.code)).toEqual(['REMOTE_POLICY_MISMATCH']);
  });
  it('Canadian remote and hybrid roles pass without any Canada text', () => {
    expect(go({ country: 'CA', remotePolicy: 'remote' }).pass).toBe(true);
    expect(go({ country: 'CA', remotePolicy: 'hybrid' }).pass).toBe(true);
  });
  it('isFallbackJob', () => {
    expect(isFallbackJob({ country: 'US' }, markets)).toBe(true);
    expect(isFallbackJob({ country: 'CA' }, markets)).toBe(false);
    expect(isFallbackJob({ country: null, locations: ['Toronto, ON', 'New York, NY'] }, markets)).toBe(false);
    expect(isFallbackJob({ country: 'US' }, settings.markets)).toBe(false);
  });
});
