import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseProfile } from '@career-ops/core';
import { mapGreenhouseJob } from '../src/greenhouse.ts';
import { canonicalKeys, countriesIn, resolveFields, type ResolveContext, type StandingAnswer } from '../src/resolve.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf-8'));
const schema = mapGreenhouseJob(fx('greenhouse-form-api.json'), 'https://x.test/j', 'https://x.test/a', 'now');

const PROFILE = `
candidate:
  full_name: "Ada Mary Lovelace"
  email: "ada@example.com"
  phone: "+1 555 0100"
  location: "Markham, ON, Canada"
  linkedin: "https://linkedin.com/in/ada"
  portfolio_url: ""  # TBD
  github: "TBD"
compensation:
  target_range: "TBD"
location:
  country: "Canada"
  city: "Markham"
`;

function ctx(standing: Record<string, string> = {}, over: Partial<ResolveContext> = {}): ResolveContext {
  const m = new Map<string, StandingAnswer>();
  for (const [k, v] of Object.entries(standing)) m.set(k, { answer: v, fieldClass: 'LEGAL' });
  return { profile: parseProfile(PROFILE), cvText: '', digestText: '', standingAnswers: m, resumePath: '/tmp/cv.pdf', ...over };
}
const get = (r: ReturnType<typeof resolveFields>, id: string) => r.find((x) => x.fieldId === id)!;

describe('resolveFields', () => {
  it('fills SAFE_AUTOFILL from profile with citations; splits the name', () => {
    const r = resolveFields(schema, ctx());
    expect(get(r, 'first_name')).toMatchObject({ value: 'Ada Mary', valueSource: 'profile', citation: 'profile.yml:candidate.full_name', needsHuman: false });
    expect(get(r, 'last_name').value).toBe('Lovelace');
    expect(get(r, 'email')).toMatchObject({ value: 'ada@example.com', citation: 'profile.yml:candidate.email' });
    expect(get(r, 'location').value).toBe('Markham, ON, Canada');
  });

  it('treats TBD/empty profile values as missing: needsHuman when required, blank when optional', () => {
    const p = parseProfile('candidate:\n  full_name: "Ada Lovelace"\n  email: TBD\n  phone: ""\n');
    const r = resolveFields(schema, ctx({}, { profile: p }));
    expect(get(r, 'email')).toMatchObject({ value: null, needsHuman: true, reason: expect.stringContaining('missing in profile.yml') });
    expect(get(r, 'phone')).toMatchObject({ value: null, needsHuman: true });
    expect(get(r, 'question_1')).toMatchObject({ value: null, needsHuman: false }); // optional LinkedIn
  });

  it('uploads the resume and marks resume_text as not needed', () => {
    const r = resolveFields(schema, ctx());
    expect(get(r, 'resume')).toMatchObject({ value: '/tmp/cv.pdf', valueSource: 'document', fieldClass: 'FILE_UPLOAD' });
    expect(get(r, 'resume_text')).toMatchObject({ value: null, needsHuman: false });
  });

  it('skips hidden fields entirely', () => {
    expect(resolveFields(schema, ctx()).find((x) => x.fieldId === 'longitude')).toBeUndefined();
  });

  it('LEGAL / USER_DECISION without a standing answer need a human, with no invented suggestion', () => {
    const r = resolveFields(schema, ctx());
    expect(get(r, 'question_3')).toMatchObject({ fieldClass: 'LEGAL', value: null, needsHuman: true, suggestion: null });
    expect(get(r, 'question_2')).toMatchObject({ fieldClass: 'USER_DECISION', value: null, needsHuman: true, suggestion: null }); // target_range is TBD
    expect(get(r, 'question_4')).toMatchObject({ fieldClass: 'USER_DECISION', needsHuman: true });
  });

  it('suggests compensation.target_range only when set', () => {
    const p = parseProfile('compensation:\n  target_range: "$150K-200K"\n');
    const r = resolveFields(schema, ctx({}, { profile: p }));
    expect(get(r, 'question_2')).toMatchObject({ value: null, needsHuman: true, suggestion: '$150K-200K' });
  });

  it('uses standing answers (canonical + normalized-label keys) and maps to option values', () => {
    const r = resolveFields(schema, ctx({ work_authorization_us: 'Yes', 'are you open to relocation': 'No', salary_expectation: '140k CAD' }));
    expect(get(r, 'question_3')).toMatchObject({ value: '1', valueSource: 'standing_answer', needsHuman: false });
    expect(get(r, 'question_4')).toMatchObject({ value: '2', valueSource: 'standing_answer' });
    expect(get(r, 'question_2')).toMatchObject({ value: '140k CAD', valueSource: 'standing_answer' });
  });

  it('a standing answer that matches no option is not used', () => {
    const r = resolveFields(schema, ctx({ work_authorization_us: 'Sometimes' }));
    expect(get(r, 'question_3')).toMatchObject({ value: null, needsHuman: true });
  });

  it('demographic: optional + no policy is left blank; policy=decline selects the decline option', () => {
    expect(get(resolveFields(schema, ctx()), 'question_5')).toMatchObject({ value: null, valueSource: 'policy_skip', needsHuman: false });
    expect(get(resolveFields(schema, ctx({ demographic_policy: 'decline' })), 'question_5')).toMatchObject({ value: '3', valueSource: 'standing_answer' });
  });

  it('required demographic without policy needs a human', () => {
    const s = { ...schema, fields: schema.fields.map((x) => (x.id === 'question_5' ? { ...x, required: true } : x)) };
    expect(get(resolveFields(s, ctx()), 'question_5')).toMatchObject({ value: null, needsHuman: true });
  });

  const withLabel = (label: string, type: 'text' | 'radio' = 'text') => ({
    ...schema,
    fields: [{ id: 'q', label, description: null, type, required: true, options: type === 'radio' ? [{ label: 'Yes', value: '1' }, { label: 'No', value: '0' }] : [], group: null }],
  });

  it('country-scoped legal answers: a US answer never answers a German question', () => {
    const c = ctx({ work_authorization_us: 'Yes' });
    expect(resolveFields(withLabel('Are you legally authorized to work in Germany?', 'radio'), c)[0]).toMatchObject({ value: null, needsHuman: true });
    expect(resolveFields(withLabel('Are you legally authorized to work in the United States?', 'radio'), c)[0]).toMatchObject({ value: '1' });
    expect(resolveFields(withLabel('Will you require visa sponsorship in the U.S.?', 'radio'), ctx({ requires_sponsorship: 'No' }))[0]).toMatchObject({ value: null, needsHuman: true });
    expect(resolveFields(withLabel('Will you require visa sponsorship in the U.S.?', 'radio'), ctx({ requires_sponsorship_us: 'No' }))[0]).toMatchObject({ value: '0' });
  });

  it('generic legal answer is used only when no country is named', () => {
    const c = ctx({ work_authorization: 'Yes' });
    expect(resolveFields(withLabel('Are you legally authorized to work?', 'radio'), c)[0]).toMatchObject({ value: '1' });
    expect(resolveFields(withLabel('Are you legally authorized to work in Canada?', 'radio'), c)[0]).toMatchObject({ needsHuman: true });
    expect(canonicalKeys('Are you authorized to work in the EU?')).toEqual(['work_authorization_eu']);
  });

  it('several named countries require identical answers for all of them', () => {
    const q = withLabel('Are you authorized to work in the US or Canada?', 'radio');
    expect(resolveFields(q, ctx({ work_authorization_us: 'Yes' }))[0]).toMatchObject({ needsHuman: true });
    expect(resolveFields(q, ctx({ work_authorization_us: 'Yes', work_authorization_ca: 'No' }))[0]).toMatchObject({ needsHuman: true });
    expect(resolveFields(q, ctx({ work_authorization_us: 'Yes', work_authorization_ca: 'Yes' }))[0]).toMatchObject({ value: '1' });
  });

  it('"work for us" is not the United States', () => {
    expect(countriesIn('Why do you want to work for us?')).toEqual([]);
    expect(countriesIn('Are you authorized to work in the US?')).toEqual(['us']);
    expect(countriesIn('authorised to work in us')).toEqual(['us']);
    expect(canonicalKeys('Are you authorized to work for us?')).toEqual(['work_authorization']);
    const r = resolveFields(withLabel('Why do you want to work for us?'), ctx({ work_authorization_us: 'Yes' }))[0]!;
    expect(r).toMatchObject({ value: null, needsHuman: true });
  });

  it('placeholder standing answers are rejected', () => {
    for (const bad of ['', 'TBD', ' todo ', 'TBA', '?', '-', 'xxx', 'Placeholder']) {
      expect(resolveFields(withLabel('What are your salary expectations?'), ctx({ salary_expectation: bad }))[0], bad).toMatchObject({ value: null, needsHuman: true });
    }
    expect(resolveFields(withLabel('What are your salary expectations?'), ctx({ salary_expectation: '150k' }))[0]).toMatchObject({ value: '150k' });
    const hear = { ...schema, fields: [{ id: 'h', label: 'How did you hear about this job?', description: null, type: 'text' as const, required: true, options: [], group: null }] };
    expect(resolveFields(hear, ctx({ how_did_you_hear: 'TBD' }))[0]).toMatchObject({ value: null, needsHuman: true });
    expect(resolveFields(hear, ctx({ how_did_you_hear: 'LinkedIn' }))[0]).toMatchObject({ value: 'LinkedIn' });
  });

  it('open questions and unknowns need a human (no drafting yet)', () => {
    const s = {
      ...schema,
      fields: [
        { id: 'q_open', label: 'Why Anthropic?', description: null, type: 'textarea' as const, required: true, options: [], group: null },
        { id: 'q_unk', label: 'Favourite colour', description: null, type: 'text' as const, required: false, options: [], group: null },
      ],
    };
    const r = resolveFields(s, ctx());
    expect(r.every((x) => x.value === null && x.needsHuman)).toBe(true);
  });
});
