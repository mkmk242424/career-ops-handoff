import { describe, expect, it } from 'vitest';
import { gemAdapter, gemConfirmation, mapGemForm, parseGemRef } from '../src/gem.ts';

describe('gem', () => {
  it('parses board + posting id', () => {
    expect(parseGemRef('https://jobs.gem.com/11x-ai/am9icG9zdDpxgYkQGaIMX2GXxh4SSbNY?11x=linkedin')).toEqual({ board: '11x-ai', extId: 'am9icG9zdDpxgYkQGaIMX2GXxh4SSbNY' });
    expect(gemAdapter.matches('https://jobs.gem.com/11x-ai')).toBe(false);
  });
  it('maps standard fields and questions', () => {
    const s = mapGemForm(
      {
        fields: [{ fieldType: 'FIRST_NAME', isRequired: true }, { fieldType: 'RESUME', isRequired: true }, { fieldType: 'LINKEDIN_URL', isRequired: false }],
        questions: [
          { extId: 'a1', answerType: 'BOOLEAN', text: 'Can you work PT hours?', isRequired: true },
          { extId: 'a2', answerType: 'MULTI_SELECT', text: 'Stacks', options: [{ extId: 'x', value: 'React' }] },
        ],
      },
      'https://j',
      'https://jobs.gem.com/b/abcdefgh12',
    );
    expect(s.fields.map((f) => `${f.id}:${f.type}`)).toEqual(['first_name:text', 'resume:file', 'linkedin_url:url', 'q_a1:radio', 'q_a2:multiselect']);
    expect(s.fields[3]!.options.map((o) => o.label)).toEqual(['Yes', 'No']);
  });
  it('recognises the confirmation with the role name in the middle', () => {
    expect(gemConfirmation('Congratulations!\nYour application for Forward Deployed Engineer [REMOTE - Canada] has been received!\nSave')?.[0]).toMatch(/has been received/);
    expect(gemConfirmation('Apply for this job\nFirst name')).toBeNull();
  });
});
