import { describe, expect, it } from 'vitest';
import { eightfoldAdapter, eightfoldApplyUrl, mapEightfoldQuestions, parseEightfoldUrl, regionOption, type EfQuestions } from '../src/index.ts';

const Q: EfQuestions = {
  fields: [
    { title: 'Resume', questions: [{ questionId: 'resume', label: 'Upload your resume', required: true, type: 'resumeUpload' }] },
    { title: 'Contact', questions: [{ questionId: 'email', label: 'Email', required: true, type: 'text' }, { questionId: 'phone', label: 'Phone', required: true, type: 'phone' }] },
    {
      title: 'Position Specific Questions',
      questions: [
        { questionId: 'q_country', label: 'Country', required: true, type: 'select', selectOptions: { choices: [{ label: 'Afghanistan', value: '4294' }, { label: 'Canada', value: '4332' }] } },
        { questionId: 'q_state_q_country_4294', label: 'State/Province', required: true, type: 'select', parentDependencies: [{ questionId: 'q_country', values: ['4294'] }], selectOptions: { choices: [{ label: 'Badakhshan', value: '1' }] } },
        { questionId: 'q_state_q_country_4332', label: 'State/Province', required: true, type: 'select', parentDependencies: [{ questionId: 'q_country', values: ['4332'] }], selectOptions: { choices: [{ label: 'AB', value: '2' }, { label: 'ON', value: '3' }] } },
        { questionId: 'q_referral_main', label: 'Have you been referred?', required: true, type: 'select', selectOptions: { choices: [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }] } },
        { questionId: 'q_referral', label: 'How do you know the person that referred you?', required: true, type: 'select', parentDependencies: [{ questionId: 'q_referral_main', values: ['Yes'] }], selectOptions: { choices: [{ label: 'A friend', value: 'f' }] } },
        { questionId: 'q_info', label: '<p><b>EEO INFO</b></p>', type: 'instruction' },
        { questionId: 'q_appGender', label: 'Gender', required: true, type: 'radio', radioOptions: { choices: [{ label: 'Decline to Self Identify', value: 'd' }, { label: 'Male', value: 'm' }] } },
        { questionId: 'q_middleName', label: 'Middle Name or Initial *', required: false, type: 'text' },
      ],
    },
  ],
};

describe('eightfold', () => {
  it('parses job and apply URLs (custom domain and eightfold.ai)', () => {
    const r = parseEightfoldUrl('https://careers.insight.com/careers/job/171841764664?domain=insight.com')!;
    expect(r).toEqual({ origin: 'https://careers.insight.com', domain: 'insight.com', pid: '171841764664' });
    expect(eightfoldApplyUrl(r)).toBe('https://careers.insight.com/careers/apply?domain=insight.com&pid=171841764664');
    expect(parseEightfoldUrl('https://careers.insight.com/careers/apply?domain=insight.com&pid=171841764664')?.pid).toBe('171841764664');
    expect(eightfoldAdapter.matches('https://insight.eightfold.ai/careers/job/171841764664')).toBe(true);
    expect(eightfoldAdapter.matches('https://example.com/careers/job/171841764664')).toBe(false);
    expect(eightfoldAdapter.matches('https://job-boards.greenhouse.io/x/jobs/1')).toBe(false);
  });

  it('maps questions: instructions dropped, only the candidate-country State/Province kept, other dependents optional', () => {
    const s = mapEightfoldQuestions(Q, 'https://j', 'https://a', 'Canada');
    const ids = s.fields.map((f) => f.id);
    expect(ids).not.toContain('q_info');
    expect(ids).not.toContain('q_state_q_country_4294');
    expect(s.fields.find((f) => f.id === 'q_state_q_country_4332')).toMatchObject({ type: 'select', required: true });
    expect(s.fields.find((f) => f.id === 'q_referral')).toMatchObject({ required: false });
    expect(s.fields.find((f) => f.id === 'resume')).toMatchObject({ type: 'file', required: true });
    expect(s.fields.find((f) => f.id === 'phone')?.type).toBe('tel');
    expect(s.fields.find((f) => f.id === 'q_appGender')).toMatchObject({ type: 'radio', options: [{ label: 'Decline to Self Identify', value: 'Decline to Self Identify' }, { label: 'Male', value: 'Male' }] });
    expect(s.fields.find((f) => f.id === 'q_middleName')?.label).toBe('Middle Name or Initial');
    expect(s.ats).toBe('eightfold');
  });

  it('province abbreviations match the profile value', () => {
    expect(regionOption('Ontario', [{ label: 'AB', value: '2' }, { label: 'ON', value: '3' }])?.value).toBe('3');
    expect(regionOption('ON', [{ label: 'Ontario', value: 'o' }])?.value).toBe('o');
    expect(regionOption('Ontario', [{ label: 'Quebec', value: 'q' }])).toBeNull();
  });
});
