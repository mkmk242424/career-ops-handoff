import { describe, expect, it } from 'vitest';
import { parseLengthHint, SINGLE_LINE_MAX_CHARS } from '../src/prompts/answer.ts';

describe('parseLengthHint: single-line inputs', () => {
  it('caps a single-line text input at its usual maxlength', () => {
    const h = parseLengthHint({ label: 'Which coding agents do you use daily, and for what?', description: null, type: 'text' });
    expect(h.maxChars).toBe(SINGLE_LINE_MAX_CHARS);
    expect(h.maxWords).toBeLessThanOrEqual(39);
  });
  it('keeps a stricter stated limit and leaves textareas alone', () => {
    expect(parseLengthHint({ label: 'In up to 100 characters, why us?', description: null, type: 'text' }).maxChars).toBe(100);
    expect(parseLengthHint({ label: 'Why us?', description: null, type: 'textarea' }).maxChars).toBeNull();
  });
});
