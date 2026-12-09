import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyLiveness,
  detectAts,
  loadPortals,
  loadProfile,
  matchTitleFilter,
  normalizeTextForATS,
  parsePortals,
  profileGaps,
} from '../src/index.ts';

const ROOT = resolve(import.meta.dirname, '../../..');

describe('detectAts', () => {
  const cases: Array<[string, string | undefined, string, string | undefined]> = [
    ['https://job-boards.greenhouse.io/anthropic', undefined, 'greenhouse', 'anthropic'],
    ['https://boards.greenhouse.io/intercom/jobs/123', undefined, 'greenhouse', 'intercom'],
    ['https://job-boards.eu.greenhouse.io/polyai', undefined, 'greenhouse', 'polyai'],
    ['https://example.com/careers', 'https://boards-api.greenhouse.io/v1/boards/acme/jobs', 'greenhouse', 'acme'],
    ['https://boards.greenhouse.io/embed/job_board?for=acme', undefined, 'greenhouse', 'acme'],
    ['https://jobs.lever.co/mistral', undefined, 'lever', 'mistral'],
    ['https://jobs.ashbyhq.com/openai/abc', undefined, 'ashby', 'openai'],
    ['https://apply.workable.com/acme/', undefined, 'workable', 'acme'],
    ['https://openai.com/careers', undefined, 'other', undefined],
    ['not a url', undefined, 'other', undefined],
    ['', undefined, 'other', undefined],
  ];
  for (const [careers, api, kind, slug] of cases) {
    it(`${careers || '(empty)'} ${api ?? ''} -> ${kind}${slug ? ':' + slug : ''}`, () => {
      const r = detectAts(careers, api);
      expect(r.kind).toBe(kind);
      expect(r.slug).toBe(slug);
    });
  }
});

describe('parsePortals / loadPortals', () => {
  it('parses a minimal portals document with defaults', () => {
    const p = parsePortals(
      [
        'title_filter:',
        '  positive: ["AI"]',
        '  negative: ["Junior"]',
        'tracked_companies:',
        '  - name: Acme',
        '    careers_url: https://jobs.lever.co/acme',
        '  - name: Off',
        '    careers_url: https://x.com',
        '    enabled: false',
        '    scan_method: websearch',
        'search_queries:',
        '  - name: q',
        '    query: site:x',
      ].join('\n'),
    );
    expect(p.titleFilter).toEqual({ positive: ['AI'], negative: ['Junior'], seniorityBoost: [], required: [] });
    expect(p.trackedCompanies[0]).toMatchObject({ name: 'Acme', enabled: true, careersUrl: 'https://jobs.lever.co/acme' });
    expect(p.trackedCompanies[1]).toMatchObject({ enabled: false, scanMethod: 'websearch' });
    expect(p.searchQueries[0]).toEqual({ name: 'q', query: 'site:x', enabled: true });
  });
  it('rejects a company without a name', () => {
    expect(() => parsePortals('tracked_companies:\n  - careers_url: x')).toThrow();
  });
  it('falls back to the example template when portals.yml is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portals-'));
    try {
      mkdirSync(join(dir, 'templates'));
      cpSync(join(ROOT, 'templates', 'portals.example.yml'), join(dir, 'templates', 'portals.example.yml'));
      const p = loadPortals(dir);
      expect(p.source).toBe('templates/portals.example.yml');
      expect(p.trackedCompanies.length).toBeGreaterThan(10);
      expect(p.titleFilter.positive.length).toBeGreaterThan(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('loads the real repo portals (read-only) and every enabled company resolves to an ATS kind', () => {
    const p = loadPortals(ROOT);
    expect(p.trackedCompanies.length).toBeGreaterThan(0);
    const counts: Record<string, number> = {};
    for (const c of p.trackedCompanies) {
      const k = detectAts(c.careersUrl, c.api).kind;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    // Printed for the worker report.
    console.log(`[ATS counts for ${p.source}] total=${p.trackedCompanies.length}`, JSON.stringify(counts));
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(p.trackedCompanies.length);
  });
});

describe('profile', () => {
  it('profileGaps finds empty and TBD values by dotted path', () => {
    expect(
      profileGaps({
        candidate: { full_name: 'Jane', email: '', phone: 'tbd', links: ['a', 'TBD', ''] },
        narrative: { superpowers: [], nested: { x: null, y: {} } },
        ok: 1,
        flag: false,
      }),
    ).toEqual([
      'candidate.email',
      'candidate.phone',
      'candidate.links[1]',
      'candidate.links[2]',
      'narrative.superpowers',
      'narrative.nested.x',
      'narrative.nested.y',
    ]);
  });
  it('profileGaps is empty for a filled profile', () => {
    expect(profileGaps({ a: 'x', b: { c: 1, d: ['y'] } })).toEqual([]);
  });
  it('loadProfile falls back to profile.example.yml', () => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'));
    try {
      mkdirSync(join(dir, 'config'));
      cpSync(join(ROOT, 'config', 'profile.example.yml'), join(dir, 'config', 'profile.example.yml'));
      const p = loadProfile(dir) as Record<string, any>;
      expect(p.candidate.full_name).toBe('Jane Smith');
      writeFileSync(join(dir, 'config', 'profile.yml'), 'candidate:\n  full_name: TBD\n');
      const p2 = loadProfile(dir);
      expect(profileGaps(p2)).toEqual(['candidate.full_name']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('loadProfile on the real repo does not throw', () => {
    if (existsSync(join(ROOT, 'config', 'profile.yml')) || existsSync(join(ROOT, 'config', 'profile.example.yml'))) {
      expect(() => loadProfile(ROOT)).not.toThrow();
    }
  });
});

describe('matchTitleFilter (modes/scan.md)', () => {
  const filter = {
    positive: ['AI', 'LLM', 'Platform Engineer'],
    negative: ['Junior', 'Java ', 'iOS'],
    seniorityBoost: ['Senior', 'Staff'],
  };
  it('passes with >=1 positive and 0 negatives, case-insensitive', () => {
    const r = matchTitleFilter('Senior llm Engineer', filter);
    expect(r).toMatchObject({ pass: true, matched: ['LLM'], boosted: ['Senior'] });
  });
  it('rejects negatives first (TITLE_NEGATIVE) even with a positive', () => {
    expect(matchTitleFilter('Junior AI Engineer', filter)).toMatchObject({ pass: false, code: 'TITLE_NEGATIVE', matched: ['Junior'] });
  });
  it('rejects with no positive (TITLE_NO_POSITIVE)', () => {
    expect(matchTitleFilter('Account Executive', filter)).toMatchObject({ pass: false, code: 'TITLE_NO_POSITIVE', matched: [] });
  });
  it('whole-word semantics: "AI" never matches inside other words', () => {
    expect(matchTitleFilter('Retail Manager', filter).pass).toBe(false); // "retAIl"
    expect(matchTitleFilter('HTML Developer', { positive: ['ML'], negative: [] }).pass).toBe(false);
    expect(matchTitleFilter('Gen-AI Engineer', filter).pass).toBe(true);
    expect(matchTitleFilter('Engineer, AI/ML', filter).pass).toBe(true);
  });
  it('required role words: a positive alone is not enough', () => {
    const f = { ...filter, required: ['engineer', 'developer', 'scientist'] };
    expect(matchTitleFilter('AI Engineer', f).pass).toBe(true);
    expect(matchTitleFilter('AI Governance Lead', f)).toMatchObject({ pass: false, code: 'TITLE_NO_POSITIVE' });
  });
  it('seniority negatives (staff / principal) reject', () => {
    const f = { ...filter, negative: [...filter.negative, 'Staff', 'Principal'] };
    expect(matchTitleFilter('Staff ML Engineer', { ...f, positive: ['ML'] }).code).toBe('TITLE_NEGATIVE');
  });
  it('trailing-space keywords are respected ("Java " vs JavaScript)', () => {
    expect(matchTitleFilter('Java Developer AI', filter).code).toBe('TITLE_NEGATIVE');
    expect(matchTitleFilter('JavaScript AI Developer', filter).pass).toBe(true);
  });
  it('empty positive list imposes no positive requirement', () => {
    expect(matchTitleFilter('Anything', { positive: [], negative: ['x'] }).pass).toBe(true);
  });
});

describe('classifyLiveness (check-liveness.mjs rule order)', () => {
  const long = 'x '.repeat(200);
  it('404/410 -> expired before anything else', () => {
    expect(classifyLiveness({ httpStatus: 404, bodyText: 'Apply now ' + long })).toEqual({ result: 'expired', reason: 'HTTP 404' });
    expect(classifyLiveness({ httpStatus: 410 }).result).toBe('expired');
  });
  it('error=true redirect -> expired even with an apply button', () => {
    const r = classifyLiveness({ httpStatus: 200, finalUrl: 'https://boards.greenhouse.io/a?error=true', bodyText: 'Apply ' + long });
    expect(r.result).toBe('expired');
    expect(r.reason).toContain('redirect to');
  });
  it('apply text short-circuits expired patterns', () => {
    const r = classifyLiveness({ httpStatus: 200, bodyText: '663 jobs found. Apply for this Job. ' + long });
    expect(r).toEqual({ result: 'active', reason: 'apply button detected' });
  });
  it('hasApplyControl alone marks active', () => {
    expect(classifyLiveness({ httpStatus: 200, bodyText: '', hasApplyControl: true }).result).toBe('active');
  });
  it('expired pattern without apply', () => {
    const r = classifyLiveness({ httpStatus: 200, bodyText: 'The job you are looking for is no longer open. ' + long });
    expect(r.result).toBe('expired');
    expect(r.reason).toContain('pattern matched');
  });
  it('short content -> expired; long content with nothing -> uncertain', () => {
    expect(classifyLiveness({ httpStatus: 200, bodyText: 'Home | About' }).result).toBe('expired');
    expect(classifyLiveness({ httpStatus: 200, bodyText: long }).result).toBe('uncertain');
  });
  it('localized apply / expired patterns', () => {
    expect(classifyLiveness({ bodyText: 'Jetzt bewerben ' + long }).result).toBe('active');
    expect(classifyLiveness({ bodyText: 'Diese Stelle ist bereits besetzt. ' + long }).result).toBe('expired');
  });
});

describe('normalizeTextForATS', () => {
  it('replaces smart punctuation in body text and counts replacements', () => {
    const r = normalizeTextForATS('<p>A—B “q” it’s… x y​z</p>');
    expect(r.html).toBe('<p>A-B "q" it\'s... x yz</p>');
    expect(r.replacements).toEqual({
      'em-dash': 1,
      'smart-double-quote': 2,
      'smart-single-quote': 1,
      ellipsis: 1,
      nbsp: 1,
      'zero-width': 1,
    });
  });
  it('leaves <style>, <script> and tag attributes untouched', () => {
    const html = '<style>.a:after{content:"—"}</style><a title="x—y" href="/a–b">t–u</a><script>var s="‘";</script>';
    const r = normalizeTextForATS(html);
    expect(r.html).toBe('<style>.a:after{content:"—"}</style><a title="x—y" href="/a–b">t-u</a><script>var s="‘";</script>');
    expect(r.replacements).toEqual({ 'en-dash': 1 });
  });
  it('is a no-op on clean input', () => {
    expect(normalizeTextForATS('<b>plain</b>')).toEqual({ html: '<b>plain</b>', replacements: {} });
  });
});
