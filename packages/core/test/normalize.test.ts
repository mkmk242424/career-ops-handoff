import { describe, expect, it } from 'vitest';
import {
  canonicalizeUrl,
  descHash,
  fingerprint,
  inferCountry,
  inferRemotePolicy,
  inferSeniority,
  locationBucket,
  normalizeTitle,
} from '../src/index.ts';

describe('canonicalizeUrl', () => {
  it('lowercases host, drops fragment and trailing slash', () => {
    expect(canonicalizeUrl('HTTPS://Jobs.Lever.co/Acme/abc-123/#apply')).toBe('https://jobs.lever.co/Acme/abc-123');
    expect(canonicalizeUrl('https://example.com/')).toBe('https://example.com');
  });
  it('strips utm_*, gh_src, lever-source, ref, source', () => {
    expect(
      canonicalizeUrl('https://jobs.lever.co/acme/1?lever-source=LinkedIn&utm_source=x&utm_campaign=y&ref=abc&source=li'),
    ).toBe('https://jobs.lever.co/acme/1');
    expect(canonicalizeUrl('https://boards.greenhouse.io/acme/jobs/42?gh_src=abc123')).toBe('https://boards.greenhouse.io/acme/jobs/42');
  });
  it('drops gh_jid on greenhouse.io hosts (id is in the path)', () => {
    expect(canonicalizeUrl('https://job-boards.greenhouse.io/acme/jobs/42?gh_jid=42')).toBe('https://job-boards.greenhouse.io/acme/jobs/42');
  });
  it('KEEPS gh_jid on company-hosted pages (it is the job identity)', () => {
    expect(canonicalizeUrl('https://www.acme.com/careers?gh_jid=555&utm_source=x')).toBe('https://www.acme.com/careers?gh_jid=555');
    expect(canonicalizeUrl('https://acme.com/careers?gh_jid=1')).not.toBe(canonicalizeUrl('https://acme.com/careers?gh_jid=2'));
  });
  it('keeps identity params and sorts them for stability', () => {
    expect(canonicalizeUrl('https://x.com/job?b=2&a=1')).toBe('https://x.com/job?a=1&b=2');
    expect(canonicalizeUrl('https://apply.workable.com/acme/j/ABC123/')).toBe('https://apply.workable.com/acme/j/ABC123');
  });
  it('drops default ports and survives garbage', () => {
    expect(canonicalizeUrl('https://x.com:443/a/')).toBe('https://x.com/a');
    expect(canonicalizeUrl('  not a url ')).toBe('not a url');
  });
  it('same job via different tracking -> same canonical URL', () => {
    expect(canonicalizeUrl('https://jobs.ashbyhq.com/acme/uuid-1?utm_source=a')).toBe(
      canonicalizeUrl('https://JOBS.ashbyhq.com/acme/uuid-1/#x'),
    );
  });
});

describe('normalizeTitle', () => {
  it('lowercases, strips punctuation/diacritics, collapses spaces', () => {
    expect(normalizeTitle('  Senior  AI/ML Engineer - (Remote) ')).toBe('senior ai ml engineer remote');
    expect(normalizeTitle('Ingénieur   Données')).toBe('ingenieur donnees');
    expect(normalizeTitle('R&D Engineer')).toBe('r and d engineer');
  });
  it('keeps C++, C#, .NET-ish tokens meaningful', () => {
    expect(normalizeTitle('C++ Developer')).toBe('c++ developer');
    expect(normalizeTitle('C# Developer')).toBe('c# developer');
    expect(normalizeTitle('.NET Developer')).toBe('net developer');
  });
});

describe('inferSeniority', () => {
  const cases: Array<[string, string]> = [
    ['Software Engineering Intern', 'intern'],
    ['Chief Technology Officer', 'executive'],
    ['VP of Engineering', 'executive'],
    ['Director of AI', 'director'],
    ['Head of Platform', 'director'],
    ['Principal ML Engineer', 'principal'],
    ['Staff Software Engineer', 'staff'],
    ['Senior AI Engineer', 'senior'],
    ['Sr. Backend Engineer', 'senior'],
    ['Software Engineer III', 'senior'],
    ['Tech Lead, Platform', 'lead'],
    ['Engineering Manager', 'manager'],
    ['Senior Product Manager', 'senior'],
    ['Junior Developer', 'junior'],
    ['Associate Product Manager', 'junior'],
    ['Software Engineer II', 'mid'],
    ['AI Engineer', 'unknown'],
    ['Staffing Coordinator', 'unknown'],
  ];
  for (const [title, want] of cases) {
    it(`${title} -> ${want}`, () => expect(inferSeniority(title)).toBe(want));
  }
});

describe('inferRemotePolicy', () => {
  it('detects remote / hybrid / onsite / unknown', () => {
    expect(inferRemotePolicy(['Remote - Canada'])).toBe('remote');
    expect(inferRemotePolicy(['Toronto, ON', 'Hybrid (3 days)'])).toBe('hybrid');
    expect(inferRemotePolicy(['Remote or hybrid'])).toBe('hybrid');
    expect(inferRemotePolicy(['On-site in Austin'])).toBe('onsite');
    expect(inferRemotePolicy(['San Francisco, CA'])).toBe('unknown');
    expect(inferRemotePolicy([])).toBe('unknown');
  });
  it('"not remote" is not remote', () => {
    expect(inferRemotePolicy(['This role is not remote'])).toBe('onsite');
  });
});

describe('inferCountry', () => {
  const cases: Array<[string[], string | undefined]> = [
    [['Toronto, ON'], 'CA'],
    [['Waterloo, Ontario, Canada'], 'CA'],
    [['London, ON'], 'CA'], // London is a UK city, but the province wins
    [['Vancouver, BC'], 'CA'],
    [['Montreal, QC'], 'CA'],
    [['San Francisco, CA'], 'US'], // California, NOT Canada
    [['Oakland, CA'], 'US'],
    [['Los Angeles, California'], 'US'],
    [['Austin, TX'], 'US'],
    [['New York, NY'], 'US'],
    [['Remote - Canada'], 'CA'],
    [['Remote - US'], 'US'],
    [['Remote, United States'], 'US'],
    [['US-Remote'], 'US'],
    [['Canada'], 'CA'],
    [['CA'], 'CA'], // bare ISO code
    [['Toronto, CA'], 'CA'], // Canadian city overrides the California reading of "CA"
    [['London, UK'], 'GB'],
    [['Berlin, Germany'], 'DE'],
    [['Dublin'], 'IE'],
    [['Remote'], undefined],
    [[], undefined],
    [['Toronto, ON', 'Remote'], 'CA'],
    [['Toronto, ON', 'Vancouver, BC'], 'CA'],
    [['Toronto, ON', 'San Francisco, CA'], undefined], // multiple countries
    [['Remote - Canada', 'Remote - US'], undefined],
    [['Springfield, IN'], 'US'], // Indiana, not India
    [['Wilmington, DE'], 'US'], // Delaware, not Germany
    [['Newfoundland and Labrador'], 'CA'],
  ];
  for (const [locs, want] of cases) {
    it(`${JSON.stringify(locs)} -> ${want}`, () => expect(inferCountry(locs)).toBe(want));
  }
});

describe('locationBucket / fingerprint / descHash', () => {
  it('buckets equivalent spellings together and is order-insensitive', () => {
    expect(locationBucket(['Toronto, ON'])).toBe(locationBucket(['Toronto, Ontario, Canada']));
    expect(locationBucket(['Toronto, ON', 'Remote - Canada'])).toBe(locationBucket(['Remote - Canada', 'Toronto, ON']));
    expect(locationBucket(['Toronto, ON'])).toBe('toronto:ca');
    expect(locationBucket([])).toBe('unknown');
  });
  it('distinguishes California from Canada', () => {
    expect(locationBucket(['San Francisco, CA'])).toBe('san francisco:us');
    expect(locationBucket(['Remote - Canada'])).not.toBe(locationBucket(['Remote - US']));
  });

  it('fingerprint is a stable sha256 hex, insensitive to company/title formatting', () => {
    const a = fingerprint('Acme, Inc.', 'Senior AI Engineer (Remote)', ['Toronto, ON']);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint('ACME Inc', ' senior ai engineer remote ', ['Toronto, Ontario, Canada'])).toBe(a);
    expect(fingerprint('Acme, Inc.', 'Senior AI Engineer (Remote)', ['Vancouver, BC'])).not.toBe(a);
    expect(fingerprint('Other', 'Senior AI Engineer (Remote)', ['Toronto, ON'])).not.toBe(a);
  });

  it('descHash collapses whitespace and case', () => {
    expect(descHash('Hello   World\n\nFoo')).toBe(descHash(' hello world foo '));
    expect(descHash('a')).not.toBe(descHash('b'));
    expect(descHash('x')).toMatch(/^[0-9a-f]{64}$/);
  });
});
