import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import type { FormSchema, ResolvedField } from '@career-ops/core';
import { configureBoardApply, resetBoardApply } from '../src/board-apply.ts';

const FX = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const fixtureHtml = (name: string): string => readFileSync(join(FX, name), 'utf-8');

/** 12:00 in Toronto (inside the 08:00-22:00 window); the platform day is 2026-10-07. */
export const NOON = new Date('2026-10-07T16:00:00Z');
export const NIGHT = new Date('2026-10-07T07:00:00Z'); // 03:00 in Toronto
export const DAY = '2026-10-07';

export function configureForTests(page: Page, now: Date = NOON): void {
  resetBoardApply();
  configureBoardApply({
    now: () => now,
    sleep: async () => undefined,
    stepDelayMs: 0,
    stepSpreadMs: 0,
    gapMs: 0,
    withPage: async (_kind, fn) => fn(page),
  });
}

/** Serve a fixture (with its query string) at any https URL. */
export async function serve(page: Page, hostPattern: string, html: string): Promise<void> {
  await page.route(hostPattern, (route) => route.fulfill({ contentType: 'text/html', body: html }));
}

export function tempResume(): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-apply-'));
  const p = join(dir, 'resume.pdf');
  writeFileSync(p, '%PDF-1.4 tailored resume');
  return p;
}

/** Approved values for a walked schema; unmatched fields stay empty. */
export function valuesFor(schema: FormSchema, answers: Array<[RegExp, string]>, resumePath: string): ResolvedField[] {
  return schema.fields.map((f) => {
    const hit = f.type === 'file' ? ([/./, resumePath] as [RegExp, string]) : answers.find(([re]) => re.test(f.label));
    return {
      fieldId: f.id,
      fieldClass: f.type === 'file' ? 'FILE_UPLOAD' : 'SAFE_AUTOFILL',
      value: hit ? hit[1] : null,
      valueSource: hit ? 'profile' : null,
      citation: null,
      confidence: 1,
      needsHuman: false,
      suggestion: null,
      reason: 'test',
    };
  });
}
