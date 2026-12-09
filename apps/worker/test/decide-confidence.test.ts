import { describe, expect, it } from 'vitest';
import { DecideOutput, normalizeConfidence } from '../src/prompts/decide.ts';

describe('decide confidence', () => {
  it('accepts a percentage from a local model and maps it to 0..1', () => {
    expect(DecideOutput.safeParse({ answer: 'Yes', basis: 'cv', confidence: 85, reason: 'r' }).success).toBe(true);
    expect(normalizeConfidence(0.7)).toBe(0.7);
    expect(normalizeConfidence(85)).toBeCloseTo(0.85);
    expect(normalizeConfidence(500)).toBe(1);
    expect(DecideOutput.safeParse({ answer: 'Yes', basis: 'cv', confidence: -1, reason: 'r' }).success).toBe(false);
  });
});
