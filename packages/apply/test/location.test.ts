import { describe, expect, it } from 'vitest';
import { canonLocation, matchLocationOption, placeOption, sameLocation } from '../src/index.ts';

describe('location matching', () => {
  it('expands province / country abbreviations', () => {
    expect(canonLocation('Markham, ON, Canada')).toBe('markham, ontario, canada');
    expect(canonLocation('Markham, ON, CA')).toBe('markham, ontario, canada');
    expect(canonLocation('Austin, TX')).toBe('austin, texas');
  });
  it('Cohere live options: "Markham, ON, Canada" picks "Markham, Ontario, Canada"', () => {
    const live = ['Markham, Ontario, Canada', 'Ontario, Canada', 'La Cañada Flintridge, California, United States'];
    expect(matchLocationOption(live, 'Markham, ON, Canada')).toBe(0);
  });
  it('never a different city or a bare region', () => {
    expect(matchLocationOption(['Toronto, ON, Canada', 'Ontario, Canada'], 'Markham, ON, Canada')).toBe(-1);
    expect(matchLocationOption(['Markhamville, ON, Canada'], 'Markham, ON')).toBe(-1);
    expect(matchLocationOption(['Markham, Ontario, United States'], 'Markham, ON, Canada')).toBe(-1);
  });
  it('read-back: same place once expanded', () => {
    expect(sameLocation('Markham, Ontario, Canada', 'Markham, ON, Canada')).toBe(true);
    expect(sameLocation('Markham, Ontario', 'Markham, ON, Canada')).toBe(true);
    expect(sameLocation('Toronto, Ontario, Canada', 'Markham, ON, Canada')).toBe(false);
  });
  it('placeOption: city, then region, then country, then Other; never another place', () => {
    const o = (...l: string[]) => l.map((label, i) => ({ label, value: String(i) }));
    expect(placeOption('Markham, ON, Canada', o('NYC', 'Markham', 'Other'))?.label).toBe('Markham');
    expect(placeOption('Markham, ON, Canada', o('NYC', 'Canada', 'Other'))?.label).toBe('Canada');
    expect(placeOption('Markham, ON, Canada', o('NYC', 'SF', 'Other'))?.label).toBe('Other');
    expect(placeOption('Markham, ON, Canada', o('NYC', 'SF'))).toBeNull();
  });
});
