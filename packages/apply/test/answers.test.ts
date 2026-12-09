import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FormField } from '@career-ops/core';
import { answerFromFile, classifyField, currentEmployerFromCv, cvSpokenLanguages, educationFromCv, GH_DEGREES, parseAnswers, type JobContext } from '../src/index.ts';

const YAML = `
work_authorization: { canada_authorized: "Yes", canada_requires_sponsorship: "No", us_authorized: "No", us_requires_sponsorship: "Yes", other_countries_authorized: "No" }
location:
  current_location: "Markham, Ontario, Canada"
  willing_to_relocate: "Yes"
  gta_cities: [Toronto, Markham, Mississauga, Vaughan, Richmond Hill]
  in_office_gta: "Yes"
  in_office_elsewhere_canada: "Yes"
  in_office_us: "Yes, with visa sponsorship"
availability: { start_date: "Two weeks after an offer is accepted", notice_period: "2 weeks", timeline_or_deadlines: "No hard deadlines" }
compensation: { currency: "CAD", expected_range: "CAD 120,000 - 180,000", expected_single_number: 150000, minimum: 120000 }
history: { previously_applied_or_interviewed_here: "No", previously_employed_here: "No", related_to_employee: "No", referred_by_employee: "No" }
legal: { accept_required_acknowledgements: "Yes", criminal_conviction: "No", non_compete_or_restrictive_agreement: "No", over_18: "Yes", security_clearance: "No" }
demographics: { answer: "Decline to self-identify" }
`;
const answers = parseAnswers(YAML);
const CV = [
  '# CV -- Test Person',
  '## Technical Skills',
  '- **Languages:** TypeScript, Python, Java',
  '## Professional Experience',
  '### Canadian Imperial Bank of Commerce – CIBC -- Toronto, ON',
  '**AI Engineer, Contractor**',
  'June 2026 – Present',
  '### Older Co -- Remote',
  '**Developer**',
  '## Education',
].join('\n');

const SF: JobContext = { country: 'US', locations: ['San Francisco, CA'], remotePolicy: 'hybrid', sourceKind: 'greenhouse', company: 'Anthropic', title: 'Engineer' };
const TOR: JobContext = { country: 'CA', locations: ['Toronto, ON'], remotePolicy: 'hybrid', sourceKind: 'lever', company: 'Acme', title: 'Engineer' };
const REMOTE_US: JobContext = { country: 'US', locations: ['Remote - US'], remotePolicy: 'remote', sourceKind: 'google', company: 'R', title: 'E' };

const yn = [{ label: 'Yes', value: '1' }, { label: 'No', value: '0' }];
let n = 0;
function f(label: string, type: FormField['type'] = 'text', over: Partial<FormField> = {}): FormField {
  return { id: `q${++n}`, label, description: null, type, required: true, options: [], group: null, ...over };
}
const ans = (field: FormField, job: JobContext = SF, extra: { today?: Date } = {}) => answerFromFile(field, classifyField(field), { answers, job, cvText: CV, ...extra });
const val = (field: FormField, job?: JobContext) => ans(field, job)?.value;

describe('answerFromFile: work authorization and sponsorship (real questions)', () => {
  it('visa sponsorship (SF job) -> Yes', () => expect(val(f('Do you require visa sponsorship?', 'select', { options: yn }))).toBe('1'));
  it('future sponsorship named US -> Yes', () => expect(val(f('Will you now or will you in the future require employment visa sponsorship to work in the United States?', 'radio', { options: yn }), TOR)).toBe('1'));
  it('legally authorized to work in the United States -> No', () => expect(val(f('Are you legally authorized to work in the United States?', 'select', { options: yn }), TOR)).toBe('0'));
  it('authorized in Canada -> Yes', () => expect(val(f('Are you legally authorized to work in Canada?', 'select', { options: yn }))).toBe('1'));
  it('no country named uses the job country (CA job -> authorized)', () => expect(val(f('Are you legally authorized to work in this country?', 'select', { options: yn }), TOR)).toBe('1'));
  it('no country named, US job -> not authorized', () => expect(val(f('Are you authorized to work for any employer?', 'select', { options: yn }), SF)).toBe('0'));
  it('no sponsorship needed in a Canadian job -> No', () => expect(val(f('Do you require sponsorship?', 'select', { options: yn }), TOR)).toBe('0'));
  it('authorized without sponsorship (US) -> No', () => expect(val(f('Are you authorized to work in the US without sponsorship?', 'select', { options: yn }))).toBe('0'));
  it('US and Canada both named: sponsorship Yes (US needs it)', () => expect(val(f('Do you require sponsorship to work in the US or Canada?', 'select', { options: yn }))).toBe('1'));
  it('sentence-style options are matched', () => {
    const o = [{ label: 'Yes, I am authorized to work', value: 'a' }, { label: 'No, I am not authorized', value: 'b' }];
    expect(val(f('Are you legally authorized to work in the United States?', 'select', { options: o }), TOR)).toBe('b');
  });
  it('Canadian citizenship', () => expect(val(f('Are you a Canadian citizen?', 'select', { options: yn }))).toBe('1'));
  it('US citizenship -> No', () => expect(val(f('Are you a US citizen?', 'select', { options: yn }))).toBe('0'));
  it('security clearance -> No', () => expect(val(f('Do you currently hold an active security clearance?', 'select', { options: yn }))).toBe('0'));
});

describe('answerFromFile: relocation and office', () => {
  it('relocation -> Yes', () => expect(val(f('Are you open to relocation for this role?', 'select', { options: yn }))).toBe('1'));
  it('relocation text', () => expect(val(f('Would you be willing to relocate?', 'text'))).toBe('Yes'));
  it('in-person 25% (SF job) -> Yes (US office, willing)', () => {
    const a = ans(f('Are you open to working in-person in one of our offices 25% of the time?', 'text'));
    expect(a?.value).toBe('Yes, with visa sponsorship');
    expect(a?.citation).toContain('in_office_us');
  });
  it('in-person 25% (select) maps Yes', () => expect(val(f('Are you open to working in-person in one of our offices 25% of the time?', 'select', { options: yn }))).toBe('1'));
  it('Toronto office -> in_office_gta', () => expect(ans(f('Are you able to work from our Toronto office?', 'text'))?.citation).toContain('in_office_gta'));
  it('able to work from San Francisco, CA -> US office', () => expect(ans(f('Are you able to work from San Francisco, CA?', 'text'), TOR)?.citation).toContain('in_office_us'));
  it('a Sierra office (no city): job location decides (SF -> US)', () => expect(ans(f('Are you able to work from a Sierra office?', 'text'))?.citation).toContain('in_office_us'));
  it('office question on a GTA job -> in_office_gta', () => expect(ans(f('Can you work from our office?', 'text'), TOR)?.citation).toContain('in_office_gta'));
  it('Vancouver office -> elsewhere in Canada', () => expect(ans(f('Are you able to work from our Vancouver office?', 'text'), TOR)?.citation).toContain('in_office_elsewhere_canada'));
  it('remote work question -> Yes', () => expect(val(f('Are you comfortable working remotely?', 'select', { options: yn }), REMOTE_US)).toBe('1'));
  it('"experience working in" is not an office question', () => expect(ans(f('Do you have experience working in a fast-paced environment?', 'text'))?.citation ?? '').not.toContain('in_office'));
});

describe('answerFromFile: availability, compensation, location', () => {
  it('earliest start', () => expect(val(f('When is the earliest you would want to start working with us?', 'text'))).toBe('Two weeks after an offer is accepted'));
  it('start date field -> ISO two weeks out', () => expect(ans(f('Available start date', 'date'), SF, { today: new Date('2026-10-07T12:00:00Z') })?.value).toBe('2026-10-21'));
  it('notice period', () => expect(val(f('What is your notice period?', 'text'))).toBe('2 weeks'));
  it('notice period select picks the two-week option', () => expect(val(f('Notice period', 'select', { options: [{ label: 'Immediately', value: 'a' }, { label: '2 weeks', value: 'b' }, { label: '1 month', value: 'c' }] }))).toBe('b'));
  it('deadlines text', () => expect(val(f('Do you have any deadlines or timeline considerations we should be aware of?', 'textarea'))).toBe('No hard deadlines'));
  it('deadlines yes/no -> No', () => expect(val(f('Do you have any deadlines we should know about?', 'select', { options: yn }))).toBe('0'));
  it('salary text -> range', () => expect(val(f('What are your salary expectations?', 'text'))).toBe('CAD 120,000 - 180,000'));
  it('salary number field -> single number', () => expect(val(f('Expected salary', 'number'))).toBe('150000'));
  it('salary "numbers only" text', () => expect(val(f('Desired compensation (numbers only)', 'text'))).toBe('150000'));
  it('salary band select picks the containing band', () => expect(val(f('Expected salary range', 'select', { options: [{ label: '$100k-$130k', value: 'a' }, { label: '$140k-$170k', value: 'b' }, { label: '$180k+', value: 'c' }] }))).toBe('b'));
  it('current salary is not disclosed', () => expect(val(f('What is your current salary?', 'text'))).toContain('Prefer not to disclose'));
  it('address from which you plan on working -> city level only', () => expect(val(f('What is the address from which you plan on working?', 'text'))).toBe('Markham, Ontario, Canada'));
  it('current location', () => expect(val(f('Current location', 'text'))).toBe('Markham, Ontario, Canada'));
  it('city', () => expect(val(f('City', 'text'))).toBe('Markham'));
  it('province', () => expect(val(f('Province', 'text'))).toBe('Ontario'));
});

describe('answerFromFile: history and source', () => {
  it('ever interviewed at Anthropic before -> No', () => expect(val(f('Have you ever interviewed at Anthropic before?', 'select', { options: yn }))).toBe('0'));
  it('previously employed -> No', () => expect(val(f('Have you previously worked for this company?', 'select', { options: yn }))).toBe('0'));
  it('related to an employee -> No', () => expect(val(f('Are you related to a current employee?', 'select', { options: yn }))).toBe('0'));
  it('referred by an employee? -> No', () => expect(val(f('Were you referred by an employee?', 'select', { options: yn }))).toBe('0'));
  it('how did you hear (greenhouse) -> Company website', () => expect(val(f('How did you hear about this opportunity?', 'text'))).toBe('Company website'));
  it('how did you hear (pasted Google Jobs link) -> Google Jobs', () => expect(val(f('How did you hear about this opportunity?', 'text'), REMOTE_US)).toBe('Google Jobs'));
  it('how did you hear select picks matching option', () => {
    const o = [{ label: 'LinkedIn', value: 'l' }, { label: 'Google Jobs', value: 'g' }, { label: 'Other', value: 'o' }];
    expect(val(f('How did you hear about us?', 'select', { options: o }), REMOTE_US)).toBe('g');
    expect(val(f('How did you hear about us?', 'select', { options: o }), { ...REMOTE_US, sourceKind: 'linkedin' })).toBe('l');
  });
});

describe('answerFromFile: legal acknowledgements and declarations', () => {
  it('arbitration agreement checkbox -> true', () => expect(val(f('Please read the arbitration agreement below', 'checkbox'))).toBe('true'));
  it('Agreement to Arbitrate select -> agree option', () => expect(val(f('Agreement to Arbitrate', 'select', { options: [{ label: 'I agree', value: 'y' }, { label: 'I do not agree', value: 'n' }] }))).toBe('y'));
  it('AI Policy for Application -> accepted', () => expect(val(f('AI Policy for Application', 'checkbox'))).toBe('true'));
  it('Metaview notetaker consent', () => expect(val(f('We use Metaview, an AI notetaking tool, to record interviews. Do you consent?', 'select', { options: yn }))).toBe('1'));
  it('privacy policy text field -> I agree', () => expect(val(f('I have read the privacy policy', 'text'))).toBe('I agree'));
  it('criminal conviction -> No', () => expect(val(f('Have you ever been convicted of a felony?', 'select', { options: yn }))).toBe('0'));
  it('non-compete -> No', () => expect(val(f('Are you bound by a non-compete agreement?', 'select', { options: yn }))).toBe('0'));
  it('employment agreements / post-employment restrictions (GitLab, live) -> No, not an acknowledgement', () =>
    expect(val(f('Are you subject to any employment agreements and/or post-employment restrictions (such as a non-solicitation or non-competition agreement)?', 'select', { options: yn }))).toBe('0'));
  it('real acknowledgements still accepted', () =>
    expect(val(f('Please read the arbitration agreement below and confirm', 'select', { options: [{ value: 'a', label: 'I agree' }, { value: 'b', label: 'I do not agree' }] }))).toBe('a'));
  it('over 18 -> Yes', () => expect(val(f('Are you at least 18 years of age?', 'select', { options: yn }))).toBe('1'));
  it('background check consent -> Yes', () => expect(val(f('Are you willing to consent to a background check?', 'select', { options: yn }))).toBe('1'));
});

describe('answerFromFile: demographics always decline', () => {
  const opts = [{ label: 'Male', value: 'm' }, { label: 'Female', value: 'f' }, { label: 'Decline to self-identify', value: 'd' }];
  it('gender with decline option', () => expect(val(f('Gender', 'select', { options: opts }))).toBe('d'));
  it('"I don\'t wish to answer"', () => expect(val(f('Race', 'select', { options: [{ label: 'Asian', value: 'a' }, { label: "I don't wish to answer", value: 'x' }] }))).toBe('x'));
  it('"Prefer not to say"', () => expect(val(f('Veteran status', 'select', { options: [{ label: 'Veteran', value: 'v' }, { label: 'Prefer not to say', value: 'p' }] }))).toBe('p'));
  it('optional with no decline option -> left empty', () => {
    const a = ans(f('Sexual orientation', 'select', { required: false, options: [{ label: 'Straight', value: 's' }, { label: 'Gay', value: 'g' }] }));
    expect(a).toMatchObject({ value: null, source: 'policy_skip' });
  });
  it('required with no decline option -> neutral option, reason recorded', () => {
    const a = ans(f('Disability status', 'select', { options: [{ label: 'Yes', value: 'y' }, { label: 'No', value: 'n' }, { label: 'Other', value: 'o' }] }));
    expect(a?.value).toBe('o');
    expect(a?.reason).toContain('neutral');
  });
  it('free-text demographic -> decline text', () => expect(val(f('Pronouns', 'text'))).toBe('Decline to self-identify'));
});

describe('answerFromFile: CV-backed and policy', () => {
  it('current company comes from cv.md', () => {
    const a = ans(f('Current company', 'text'));
    expect(a?.value).toContain('Canadian Imperial Bank of Commerce');
    expect(a?.source).toBe('cv');
  });
  it('current title', () => expect(val(f('Current title', 'text'))).toBe('AI Engineer'));
  it('spoken languages: nothing stated in the CV -> conservative option', () => {
    const o = [{ label: 'French', value: 'fr' }, { label: 'Spanish', value: 'es' }, { label: 'None of the above', value: 'none' }];
    expect(val(f('Are you fluent in any of these languages?', 'select', { options: o }))).toBe('none');
  });
  it('optional "Anything else?" is left blank', () => expect(ans(f('Anything else? (Optional)', 'textarea', { required: false }))).toMatchObject({ value: null, source: 'policy_skip' }));
  it('"Why <Company>?" is not answered deterministically (LLM)', () => expect(ans(f('Why Anthropic?', 'textarea'))).toBeNull());
  it('favorite junk food is not answered deterministically (LLM)', () => expect(ans(f("What's your favorite junk food?", 'text'))).toBeNull());
  it('a skill with no CV role is 0 years, answered from cv.md (never the model)', () => {
    const a = ans(f('How many years of experience do you have with Rust?', 'text'));
    expect(a).toMatchObject({ value: '0', source: 'cv' });
    expect(a?.reason).toContain('rounded down');
  });
});

describe('cv helpers', () => {
  it('currentEmployerFromCv takes the first entry', () => expect(currentEmployerFromCv(CV)?.company).toContain('CIBC'));
  it('cvSpokenLanguages only counts explicit spoken-language statements', () => {
    expect(cvSpokenLanguages('## Skills\n- **Languages:** TypeScript, Python, Java')).toEqual([]);
    expect(cvSpokenLanguages('Languages: English (native), French (conversational)')).toEqual(['English', 'French']);
  });
  it('education comes from cv.md: school as typed, degree as the matching Greenhouse option', () => {
    const cv = `${CV}

### Ontario Tech University -- Oshawa, ON
**Bachelor of Science, Computer Science | Minor: Data Science**
Sep 2019 – Aug 2023
`;
    expect(educationFromCv(cv)).toMatchObject({ school: 'Ontario Tech University', degree: 'Bachelor of Science' });
    const ctx = { answers, job: TOR, cvText: cv };
    const school: FormField = { id: 'school--0', label: 'School', description: null, type: 'select', required: true, options: [], group: 'education' };
    const degree: FormField = { id: 'degree--0', label: 'Degree', description: null, type: 'select', required: true, options: GH_DEGREES.map((d) => ({ label: d, value: d })), group: 'education' };
    expect(answerFromFile(school, classifyField(school), ctx)?.value).toBe('Ontario Tech University');
    expect(answerFromFile(degree, classifyField(degree), ctx)?.value).toBe("Bachelor's Degree");
    expect(educationFromCv(CV)).toBeNull();
  });
  it('parseAnswers applies defaults', () => expect(parseAnswers('').work_authorization.us_authorized).toBe('No'));
});

describe('answerFromFile: location questions are facts, never yes/no (live: n8n, Parloa)', () => {
  it('n8n "preferred main location for your contract" (description mentions visa) -> location, not Yes', () => {
    const field = f('What would be your preferred main location for your contract?', 'text', { description: 'We can support visa sponsorship for some locations.' });
    expect(val(field)).toBe('Markham, Ontario, Canada');
  });
  it('Parloa "Where are you currently located?" [NYC | SF | Other] -> Other', () => {
    const o = [{ label: 'NYC', value: 'nyc' }, { label: 'SF', value: 'sf' }, { label: 'Other', value: 'other' }];
    expect(val(f('Where are you currently located?', 'select', { options: o }))).toBe('other');
  });
  it('a listed matching place wins over Other', () => {
    const o = [{ label: 'Toronto', value: 't' }, { label: 'Ontario (outside Toronto)', value: 'on' }, { label: 'Other', value: 'x' }];
    expect(val(f('Where are you currently located?', 'select', { options: o }))).toBe('on');
  });
  it('no matching place and no Other -> not answered by the location rule', () => {
    const o = [{ label: 'NYC', value: 'nyc' }, { label: 'SF', value: 'sf' }];
    expect(val(f('Where are you currently located?', 'select', { options: o }))).toBeUndefined();
  });
  it('yes/no-shaped label still uses the description (sponsorship)', () => {
    expect(val(f('Do you need this?', 'select', { options: yn, description: 'Visa sponsorship for the US role.' }))).toBe('1');
  });
});

describe('answerFromFile: "are you located in X?" (live: Deepgram)', () => {
  it('New York City Area -> No (and "City" is not the city field)', () => {
    const field = f('Are you located in the New York City Area?', 'select', { options: yn });
    expect(classifyField(field).key).not.toBe('city');
    expect(val(field)).toBe('0');
  });
  it('Toronto / GTA / Ontario -> Yes', () => {
    expect(val(f('Are you located in the Greater Toronto Area?', 'select', { options: yn }))).toBe('1');
    expect(val(f('Do you live in Toronto?', 'radio', { options: yn }))).toBe('1');
    expect(val(f('Are you based in Ontario?', 'select', { options: yn }))).toBe('1');
    expect(val(f('Are you located in Canada?', 'select', { options: yn }))).toBe('1');
  });
  it('San Francisco Bay Area -> No', () => expect(val(f('Are you currently based in the San Francisco Bay Area?', 'select', { options: yn }))).toBe('0'));
});

describe('answerFromFile: required demographic with no decline / neutral option (live: RBC "Sex")', () => {
  it('is never answered with the last listed identity', () => {
    const o = [{ label: 'Male', value: 'm' }, { label: 'Female', value: 'f' }, { label: 'X/Additional option not listed', value: 'x' }];
    expect(ans(f('Sex', 'select', { options: o }))).toBeNull();
  });
});

describe('answerFromFile: options that each name a country or an office (EvenUp)', () => {
  const EVENUP: JobContext = { country: 'CA', locations: ['Toronto (hybrid); San Francisco (hybrid)'], remotePolicy: 'hybrid', sourceKind: 'ashby', company: 'EvenUp', title: 'Software Engineer' };
  it('sponsorship options per country: answers for Canada, where the candidate is based', () => {
    const o = [
      { label: 'No, I do not require visa sponsorship to work in the United States', value: 'a' },
      { label: 'Yes, I require visa sponsorship to work in the United States', value: 'b' },
      { label: 'No, I do not require work permit sponsorship to work in Canada', value: 'c' },
      { label: 'Yes, I require work permit sponsorship to work in Canada', value: 'd' },
    ];
    expect(val(f('For the country in which you will be based, do you now, or will you at any time in the future, require visa/work permit sponsorship to work in the United States or Canada?', 'radio', { options: o }), EVENUP)).toBe('c');
  });
  it('office hub options: the Toronto office, never the first Yes by position', () => {
    const o = [
      { label: 'Yes, in the San Francisco office', value: 'sf' },
      { label: 'Yes, in the Toronto office', value: 'to' },
      { label: "No, I'm not able to work in-person at least 3 days a week from an office", value: 'no' },
    ];
    expect(val(f('Are you able to work in-person at least 3 days a week from one of our office hubs?', 'radio', { options: o }), EVENUP)).toBe('to');
  });
});

describe('answerFromFile: "US or Canada" questions for a job doable from Canada', () => {
  const CA_REMOTE: JobContext = { country: 'CA', locations: ['Remote - Canada'], remotePolicy: 'remote', sourceKind: 'workable', company: 'Valsoft', title: 'AI Engineer' };
  const o = [{ label: 'YES', value: 'YES' }, { label: 'NO', value: 'NO' }];
  it('authorized in the US or Canada -> YES', () => expect(val(f('Are you legally authorized to work in the US or Canada?', 'radio', { options: o }), CA_REMOTE)).toBe('YES'));
  it('sponsorship in the US or Canada -> NO', () => expect(val(f('Will you require sponsorship to work in the US or Canada?', 'radio', { options: o }), CA_REMOTE)).toBe('NO'));
});

describe('answerFromFile: the user\'s custom answers', () => {
  const custom = parseAnswers(`${YAML}
custom:
  - match: 'coding (agents?|assistants?)|(which|what) (ai|llm)\\b.*\\buse'
    answer: "Claude, daily."
  - match: '(unclosed'
    answer: "never"
`);
  const run = (field: FormField) => answerFromFile(field, classifyField(field), { answers: custom, job: SF, cvText: CV });
  it('answers a matching question with the saved text, before any rule', () => {
    const d = run(f('Which coding agents do you use daily, and for what?', 'textarea'));
    expect(d).toMatchObject({ value: 'Claude, daily.', source: 'answers_file', citation: 'application-answers.yml:custom[0]' });
    expect(run(f('What AI tools do you use?'))?.value).toBe('Claude, daily.');
  });
  it('skips a broken pattern and leaves other questions to the usual path', () => {
    expect(run(f('Why do you want to work here?', 'textarea'))).toBeNull();
  });
  it('defaults to an empty list', () => {
    expect(answers.custom).toEqual([]);
  });
});
