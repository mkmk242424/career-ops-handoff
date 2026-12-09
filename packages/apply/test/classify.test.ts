import { describe, expect, it } from 'vitest';
import type { FormField } from '@career-ops/core';
import { classifyField } from '../src/classify.ts';

const f = (label: string, over: Partial<FormField> = {}): FormField => ({
  id: 'question_1', label, description: null, type: 'text', required: false, options: [], group: null, ...over,
});

describe('classifyField regressions (legacy apply-fill.mjs bugs)', () => {
  it('Ethnicity is DEMOGRAPHIC, not city', () => {
    expect(classifyField(f('Ethnicity')).fieldClass).toBe('DEMOGRAPHIC');
    expect(classifyField(f('Race/Ethnicity')).fieldClass).toBe('DEMOGRAPHIC');
  });
  it('"Tell us ..." is not a phone field', () => {
    const c = classifyField(f('Tell us about a project you are proud of', { type: 'textarea' }));
    expect(c.fieldClass).toBe('OPEN_QUESTION');
    expect(c.key).not.toBe('phone');
  });
  it('"United States" in an authorization question is LEGAL, not state/province', () => {
    expect(classifyField(f('Are you legally authorized to work in the United States?', { type: 'select' })).fieldClass).toBe('LEGAL');
    expect(classifyField(f('Which United States office would you prefer?')).key).not.toBe('province');
  });
  it('plain "Name" is the full name', () => {
    const c = classifyField(f('Name', { id: 'q' }));
    expect(c).toMatchObject({ fieldClass: 'SAFE_AUTOFILL', key: 'full_name' });
  });
  it('hidden fields are skipped', () => {
    expect(classifyField(f('Latitude', { type: 'hidden', id: 'latitude' })).skip).toBe(true);
  });
  it('resume_text / cover_letter_text are alternates of the upload', () => {
    expect(classifyField(f('Resume/CV', { id: 'resume_text', type: 'textarea' }))).toMatchObject({ fieldClass: 'FILE_UPLOAD', key: 'resume_alt' });
    expect(classifyField(f('Cover Letter', { id: 'cover_letter_text', type: 'textarea' }))).toMatchObject({ fieldClass: 'FILE_UPLOAD', key: 'cover_letter_alt' });
  });
});

const TABLE: Array<[string, Partial<FormField>, string, string?]> = [
  ['First Name', { id: 'first_name' }, 'SAFE_AUTOFILL', 'first_name'],
  ['Last Name', { id: 'last_name' }, 'SAFE_AUTOFILL', 'last_name'],
  ['Preferred First Name', {}, 'SAFE_AUTOFILL', 'first_name'],
  ['Full Name', {}, 'SAFE_AUTOFILL', 'full_name'],
  ['Email', { id: 'email' }, 'SAFE_AUTOFILL', 'email'],
  ['Email Address *', {}, 'SAFE_AUTOFILL', 'email'],
  ['Phone', { id: 'phone' }, 'SAFE_AUTOFILL', 'phone'],
  ['Mobile phone number', {}, 'SAFE_AUTOFILL', 'phone'],
  ['LinkedIn Profile', {}, 'SAFE_AUTOFILL', 'linkedin'],
  ['LinkedIn URL', {}, 'SAFE_AUTOFILL', 'linkedin'],
  ['GitHub', {}, 'SAFE_AUTOFILL', 'github'],
  ['Website', {}, 'SAFE_AUTOFILL', 'website'],
  ['Portfolio URL', {}, 'SAFE_AUTOFILL', 'website'],
  ['Personal website', {}, 'SAFE_AUTOFILL', 'website'],
  ['City', {}, 'SAFE_AUTOFILL', 'city'],
  ['Where are you located?', {}, 'SAFE_AUTOFILL', 'location'],
  ['Current location', {}, 'SAFE_AUTOFILL', 'location'],
  ['Location', { id: 'location' }, 'SAFE_AUTOFILL', 'location'],
  ['State/Province', {}, 'SAFE_AUTOFILL', 'province'],
  ['Postal Code', {}, 'SAFE_AUTOFILL', 'postal'],
  ['Resume/CV', { type: 'file', id: 'resume' }, 'FILE_UPLOAD', 'resume'],
  ['Cover Letter', { type: 'file', id: 'cover_letter' }, 'FILE_UPLOAD', 'cover_letter'],
  ['What are your salary expectations for this role?', {}, 'USER_DECISION'],
  ['Desired compensation (USD)', {}, 'USER_DECISION'],
  ['What is your current notice period?', {}, 'USER_DECISION'],
  ['When is the earliest you would want to start working with us?', {}, 'USER_DECISION'],
  ['Are you open to relocation for this role?', {}, 'USER_DECISION'],
  ['Are you open to working in-person in one of our offices 25% of the time?', {}, 'USER_DECISION'],
  ['What percentage of time are you willing to travel?', {}, 'USER_DECISION'],
  ['Do you have any deadlines or timeline considerations we should be aware of?', {}, 'USER_DECISION'],
  ['Will you now or in the future require visa sponsorship?', {}, 'LEGAL'],
  ['Do you require sponsorship to work in Canada?', {}, 'LEGAL'],
  ['Are you authorized to work in the country in which this job is located?', {}, 'LEGAL'],
  ['Are you a U.S. citizen?', {}, 'LEGAL'],
  ['Do you hold an active security clearance?', {}, 'LEGAL'],
  ['Are you subject to a non-compete agreement?', {}, 'LEGAL'],
  ['Have you ever been convicted of a criminal offense?', {}, 'LEGAL'],
  ['Do you consent to a background check?', {}, 'LEGAL'],
  ['I certify the information provided is accurate', {}, 'LEGAL'],
  ['I acknowledge the Privacy Policy', {}, 'LEGAL'],
  ['AI Policy for Application', {}, 'LEGAL'],
  ['Gender', {}, 'DEMOGRAPHIC'],
  ['Are you Hispanic/Latino?', {}, 'DEMOGRAPHIC'],
  ['Veteran Status', {}, 'DEMOGRAPHIC'],
  ['Disability Status', {}, 'DEMOGRAPHIC'],
  ['What are your pronouns?', {}, 'DEMOGRAPHIC'],
  ['Sexual orientation', {}, 'DEMOGRAPHIC'],
  ['How did you hear about this job?', {}, 'PROFILE_DERIVED', 'how_did_you_hear'],
  ['How many years of experience do you have with Kubernetes?', {}, 'OPEN_QUESTION'],
  ['Do you have expertise coding in Python?', {}, 'OPEN_QUESTION'],
  ['Why Anthropic?', { type: 'textarea' }, 'OPEN_QUESTION'],
  ['Describe a challenging system you built', { type: 'textarea' }, 'OPEN_QUESTION'],
  ['Additional Information', { type: 'textarea' }, 'OPEN_QUESTION'],
  ['Have you ever interviewed at Anthropic before?', {}, 'UNKNOWN'],
  ['(Optional) Personal Preferences', {}, 'UNKNOWN'],
  ['Favourite colour', {}, 'UNKNOWN'],
];

describe('classifyField label table', () => {
  expect(TABLE.length).toBeGreaterThanOrEqual(40);
  it.each(TABLE)('%s', (label, over, cls, key) => {
    const c = classifyField(f(label, over));
    expect(c.fieldClass).toBe(cls);
    if (key) expect(c.key).toBe(key);
  });
});
