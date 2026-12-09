import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BoardExternalApplyError, BoardWizardError } from '../src/board-apply.ts';
import { ziprecruiterApplyAdapter as adapter, isZipRecruiterUrl } from '../src/ziprecruiter-apply.ts';
import { configureForTests, fixtureHtml, serve } from './board-helpers.ts';

const JOB = 'https://www.ziprecruiter.com/c/Acme/Job/AI-Engineer/-in-Remote?jid=abc123';
const job = (url = JOB) => ({ url, applicationUrl: url, sourceConfig: {}, sourceJobId: 'abc123' });
const html = fixtureHtml('ziprecruiter-job.html');

let browser: Browser;
let context: BrowserContext;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});
beforeEach(async () => {
  await context?.close().catch(() => undefined);
  context = await browser.newContext();
  page = await context.newPage();
  configureForTests(page);
  await serve(page, '**/www.ziprecruiter.com/**', html);
});

const clicks = () => page.evaluate(() => (globalThis as unknown as { clicks: number }).clicks);

describe('ZipRecruiter 1-Click Apply', () => {
  it('matches .com and .ca job pages only', () => {
    expect(isZipRecruiterUrl(JOB)).toBe(true);
    expect(isZipRecruiterUrl('https://www.ziprecruiter.ca/c/x/Job/y')).toBe(true);
    expect(isZipRecruiterUrl('https://jobs.lever.co/x')).toBe(false);
    expect(adapter.matches('https://ziprecruiter.com.evil.test/x')).toBe(false);
  });

  it('inspect finds the button, reports no fields, and never clicks it', async () => {
    const form = await adapter.extractForm(job());
    expect(form).toMatchObject({ ats: 'ziprecruiter', applyUrl: JOB, fields: [] });
    expect(await clicks()).toBe(0);
  });

  it('fill only loads the page; guard passes; submit clicks once and the outcome is confirmed', async () => {
    const form = await adapter.extractForm(job());
    const r = await adapter.fill(page, form, [], { resumePath: 'unused.pdf' });
    expect(r).toEqual({ results: [], blocked: null });
    expect(await clicks()).toBe(0);
    expect(await adapter.guard!(page)).toBeNull();
    await adapter.submit(page);
    expect(await clicks()).toBe(1);
    const ev = await adapter.detectOutcome(page);
    expect(ev?.confirmationText).toMatch(/application submitted/i);
  });

  it('no 1-Click button: inspect reports the employer site as external (never loops), fill reports it as blocked', async () => {
    await page.unroute('**/www.ziprecruiter.com/**');
    await serve(page, '**/www.ziprecruiter.com/**', html.replace('<button id="apply" type="button">1-Click Apply</button>', '<a href="https://acme.test/apply">Apply on company site</a>'));
    const err = (await adapter.extractForm(job()).catch((e) => e)) as BoardExternalApplyError;
    expect(err).toBeInstanceOf(BoardExternalApplyError);
    expect(err).toBeInstanceOf(BoardWizardError);
    expect(err.externalUrl).toBe('https://acme.test/apply');
    const r = await adapter.fill(page, { ats: 'ziprecruiter', jobUrl: JOB, applyUrl: JOB, source: 'browser', fetchedAt: 'now', fields: [] }, [], { resumePath: 'x' });
    expect(r.blocked).toMatchObject({ kind: 'unsupported' });
    expect(r.blocked!.detail).toMatch(/employer site/);
  });

  it('a bare "Apply" link is never clicked (it could be 1-Click Apply) and is not reported as an external form', async () => {
    await page.unroute('**/www.ziprecruiter.com/**');
    const bare = html.replace(
      '<button id="apply" type="button">1-Click Apply</button>',
      '<a id="apply" href="https://acme.test/apply" onclick="globalThis.clicks=(globalThis.clicks||0)+1">Apply</a>',
    );
    await serve(page, '**/www.ziprecruiter.com/**', bare);
    const err = (await adapter.extractForm(job()).catch((e) => e)) as BoardExternalApplyError;
    expect(err).toBeInstanceOf(BoardExternalApplyError);
    expect(err.externalUrl).toBeNull();
    expect((await clicks()) ?? 0).toBe(0);
  });
});
