import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const appDir = join(import.meta.dirname, '..', 'app');
const files = readdirSync(appDir).filter((f) => /actions.*\.ts$/.test(f));

/** Body of each `export async function` = text from its opening line to the next top-level `export`/EOF. */
function exportedActions(src: string): { name: string; body: string }[] {
  const re = /^export async function (\w+)\b/gm;
  const hits = [...src.matchAll(re)];
  return hits.map((m, i) => ({ name: m[1], body: src.slice(m.index!, hits[i + 1]?.index ?? src.length) }));
}

describe('server actions assert the dashboard session', () => {
  it('finds the action files', () => expect(files.length).toBeGreaterThanOrEqual(2));
  for (const file of files) {
    const src = readFileSync(join(appDir, file), 'utf8').replace(/\r\n/g, '\n');
    const actions = exportedActions(src);
    it(`${file} exports actions`, () => expect(actions.length).toBeGreaterThan(0));
    for (const a of actions) {
      it(`${file}: ${a.name} calls assertSession() first`, () => {
        const open = a.body.indexOf('{\n');
        const firstStatement = a.body.slice(open + 1).split('\n').find((l) => l.trim() !== '') ?? '';
        expect(firstStatement.trim()).toBe('await assertSession();');
      });
    }
  }
  it('no action file exports a non-async function or const (use server rule + guard coverage)', () => {
    for (const file of files) {
      const src = readFileSync(join(appDir, file), 'utf8');
      expect(src).not.toMatch(/^export (?!async function|type |interface )/m);
    }
  });
});
