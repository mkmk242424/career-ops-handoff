import { describe, expect, it } from 'vitest';
import { mapWorkableForm, parseWorkableRef, workableAdapter, workableApplyUrl } from '../src/workable.ts';

describe('workable', () => {
  it('parses account + shortcode and builds the apply URL', () => {
    expect(parseWorkableRef('https://apply.workable.com/valsoft-corp/j/48F3E57C7F?utm_source=x')).toEqual({ account: 'valsoft-corp', shortcode: '48F3E57C7F' });
    expect(workableApplyUrl('valsoft-corp', '48F3E57C7F')).toBe('https://apply.workable.com/valsoft-corp/j/48F3E57C7F/apply/');
    expect(workableAdapter.matches('https://apply.workable.com/valsoft-corp/j/48F3E57C7F')).toBe(true);
    expect(workableAdapter.matches('https://apply.workable.com/valsoft-corp/')).toBe(false);
  });

  it('maps the form API: yes/no questions, choices, files; optional education lists are dropped', () => {
    const s = mapWorkableForm(
      [
        { name: 'Personal information', fields: [{ id: 'firstname', label: 'First name', required: true, type: 'text' }, { id: 'phone', label: 'Phone', required: true, type: 'phone' }] },
        { name: 'Profile', fields: [{ id: 'education', label: 'Education', required: false, fields: [{ id: 'school', type: 'text' }] }, { id: 'resume', label: 'Resume', required: true, type: 'file' }] },
        {
          name: 'Details',
          fields: [
            { id: 'QA_1', label: 'Authorized?', required: true, type: 'boolean' },
            { id: 'QA_2', label: 'Pick one', required: true, type: 'multiple', singleOption: true, choices: [{ id: 7, body: 'Remote' }, { id: 8, body: 'Hybrid' }] },
            { id: 'QA_3', label: 'Pick many', required: false, type: 'multiple', choices: [{ id: 9, body: 'A' }] },
          ],
        },
      ],
      'https://x/job',
      'https://apply.workable.com/a/j/ABCDEF1/apply/',
    );
    expect(s.ats).toBe('workable');
    expect(s.fields.map((f) => `${f.id}:${f.type}`)).toEqual(['firstname:text', 'phone:tel', 'resume:file', 'QA_1:radio', 'QA_2:radio', 'QA_3:multiselect']);
    expect(s.fields.find((f) => f.id === 'QA_1')!.options.map((o) => o.label)).toEqual(['YES', 'NO']);
    expect(s.fields.find((f) => f.id === 'QA_2')!.options).toEqual([{ label: 'Remote', value: '7' }, { label: 'Hybrid', value: '8' }]);
  });
});
