import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { classifyField } from '../src/classify.ts';
import { fillContexts, guardSubmit, SubmitGuardError } from '../src/greenhouse.ts';
import { BoardBudgetError, BoardChallengeError, BoardExternalApplyError, BoardValidationError, BoardWizardError, boardRuntime, configureBoardApply, memoryBoardStore } from '../src/board-apply.ts';
import { LINKEDIN_APPLY_SELECTORS, linkedinEasyApplyAdapter as adapter } from '../src/linkedin-easy.ts';
import { configureForTests, DAY, fixtureHtml, NIGHT, serve, tempResume, valuesFor } from './board-helpers.ts';

const JOB = 'https://www.linkedin.com/jobs/view/3900000001/';
const job = (url = JOB) => ({ url, applicationUrl: url, sourceConfig: {}, sourceJobId: '3900000001' });
const html = fixtureHtml('linkedin-easy-apply.html');

const ANSWERS: Array<[RegExp, string]> = [
  [/email/i, 'candidate@example.com'],
  [/phone/i, '4165550100'],
  [/city/i, 'Toronto'],
  [/years of experience/i, '7'],
  [/authorized/i, 'Yes'],
  [/notice/i, '2 weeks'],
];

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
  context = await browser.newContext();
  page = await context.newPage();
  await serve(page, 'https://www.linkedin.com/**', html);
  await serve(page, 'https://evil.example/**', html);
  configureForTests(page);
});
afterEach(async () => {
  await context.close();
});

const flag = (name: string) => page.evaluate((n) => (globalThis as any)[n] as number, name);

describe('linkedin easy apply: inspect', () => {
  it('walks every step without submitting, stable ids, then discards the draft', async () => {
    const schema = await adapter.extractForm(job());
    expect(schema.ats).toBe('linkedin');
    expect(schema.source).toBe('browser');
    expect(schema.applyUrl).toBe(JOB);
    const by = (re: RegExp) => schema.fields.find((f) => re.test(f.label))!;

    expect(schema.fields.map((f) => f.label)).toEqual([
      'Email address',
      'Mobile phone number',
      'City',
      'Upload resume',
      'How many years of experience do you have with Python?',
      'Are you legally authorized to work in Canada?',
      'Notice period',
      'Why are you interested in this role?',
    ]);
    expect(by(/email/i)).toMatchObject({ type: 'select', required: true });
    expect(by(/email/i).options.map((o) => o.label)).toEqual(['candidate@example.com', 'other@example.com']);
    expect(by(/phone/i)).toMatchObject({ type: 'text', required: true });
    expect(by(/city/i)).toMatchObject({ type: 'text', required: false });
    expect(by(/resume/i)).toMatchObject({ id: 'resume', type: 'file', required: true });
    expect(by(/years/i)).toMatchObject({ type: 'number', required: true });
    expect(by(/authorized/i)).toMatchObject({ type: 'radio', required: true });
    expect(by(/authorized/i).options.map((o) => o.label)).toEqual(['Yes', 'No']);
    expect(by(/notice/i)).toMatchObject({ type: 'select', required: false });
    expect(by(/why/i)).toMatchObject({ type: 'textarea' });
    // the pre-checked "follow company" box is never a question
    expect(schema.fields.some((f) => /follow/i.test(f.label))).toBe(false);
    // classification feeds the existing resolver
    expect(classifyField(by(/email/i)).key).toBe('email');
    expect(classifyField(by(/authorized/i)).fieldClass).toBe('LEGAL');
    expect(classifyField(by(/resume/i)).key).toBe('resume');
    // ids are step-scoped and unique
    expect(by(/phone/i).id).toMatch(/^s1:mobile-phone-number-[0-9a-f]{6}$/);
    expect(by(/years/i).id).toMatch(/^s3:/);
    expect(new Set(schema.fields.map((f) => f.id)).size).toBe(schema.fields.length);

    // nothing was submitted, the draft was discarded (not saved), the modal is gone
    expect((await flag('__submitted')) ?? 0).toBe(0);
    expect(await flag('__discarded')).toBe(1);
    expect(await flag('__saved')).toBe(0);
    expect(await page.locator('#modal').isVisible()).toBe(false);

    // same ids on the next run (fill/submit rebuild the schema from the stored ids)
    const again = await adapter.extractForm(job());
    expect(again.fields.map((f) => f.id)).toEqual(schema.fields.map((f) => f.id));
  });

  it('finds the 2026-10 redesigned modal (native <dialog aria-labelledby="dialog-header">, generated class names)', async () => {
    const redesigned = html.replace(
      /<div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">([\s\S]*?)<\/div>\n<\/div>/,
      '<dialog open class="gflx1 gflx2 hidden" aria-labelledby="dialog-header" id="modal"><h2 id="dialog-header">Apply to Acme Corp</h2>$1</div>\n</dialog>',
    );
    expect(redesigned).toContain('<dialog open');
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', redesigned);
    const schema = await adapter.extractForm(job());
    expect(schema.fields.map((f) => f.label)).toContain('Email address');
    expect(schema.fields.length).toBe(8);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('counts the job view and every step against the platform envelope', async () => {
    await adapter.extractForm(job());
    const { config } = await boardRuntime().store.read('linkedin', {});
    const guard = config.guard as { day: string; views: number; loads: number };
    expect(guard.day).toBe(DAY);
    expect(guard.views).toBe(1);
    expect(guard.loads).toBeGreaterThanOrEqual(4); // job page + 3 Next/Review clicks (+ the probe retry)
  });

  it('refuses a non-LinkedIn apply URL and does not touch the browser', async () => {
    await expect(adapter.extractForm(job('https://evil.example/jobs/view/1/'))).rejects.toThrow(/not on/);
    expect(page.url()).toBe('about:blank');
  });

  it('defers (BoardBudgetError) outside the 08:00-22:00 window without loading anything', async () => {
    configureForTests(page, NIGHT);
    await expect(adapter.extractForm(job())).rejects.toBeInstanceOf(BoardBudgetError);
    expect(page.url()).toBe('about:blank');
  });

  it('defers when the daily detail-view cap is spent', async () => {
    await boardRuntime().store.bump('linkedin', { day: DAY, views: 60 });
    await expect(adapter.extractForm(job())).rejects.toThrow(/detail-view cap/);
  });

  it('a CAPTCHA mid-wizard stops the walk, pauses the platform, and later calls defer', async () => {
    await expect(adapter.extractForm(job(`${JOB}?captcha=3`))).rejects.toBeInstanceOf(BoardChallengeError);
    expect((await flag('__submitted')) ?? 0).toBe(0);
    // page left as is for the human: the modal was NOT dismissed
    expect(await page.locator('#modal').isVisible()).toBe(true);
    const st = await boardRuntime().store.read('linkedin', {});
    expect(st.blockedUntil).not.toBeNull();
    await expect(adapter.extractForm(job())).rejects.toBeInstanceOf(BoardBudgetError);
  });

  it('a posting with no Easy Apply form reports the employer site (never loops on "no button")', async () => {
    const external = 'https://job-boards.greenhouse.io/acme/jobs/123456';
    const noForm = html.replace(
      /<button class="jobs-apply-button"[^>]*>Easy Apply<\/button>/,
      `<a href="${external}">Apply on company site</a>`,
    );
    expect(noForm).not.toContain('Easy Apply</button>');
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', noForm);

    const err = (await adapter.extractForm(job()).catch((e) => e)) as BoardExternalApplyError;
    expect(err).toBeInstanceOf(BoardExternalApplyError);
    expect(err).toBeInstanceOf(BoardWizardError); // existing callers still see a wizard error
    expect(err.externalUrl).toBe(external);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('waits for a single-page modal whose Submit button renders late (Synthires)', async () => {
    const delayed = `<!doctype html><html><body>
      <button class="jobs-apply-button" id="easy-apply" aria-label="Easy Apply">Easy Apply</button>
      <div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">
        <button aria-label="Dismiss" id="dismiss">X</button>
        <div id="body"></div>
      </div>
      <script>
        document.getElementById('easy-apply').addEventListener('click', () => {
          document.getElementById('modal').classList.remove('hidden');
          setTimeout(() => {
            document.getElementById('body').innerHTML =
              '<div class="fb-dash-form-element"><label for="email">Email address</label><input id="email" required></div>' +
              '<button id="submit">Submit application</button>';
          }, 350);
        });
        document.getElementById('dismiss').addEventListener('click', () => document.getElementById('modal').classList.add('hidden'));
        document.getElementById('submit').addEventListener('click', () => { window.__submitted = (window.__submitted || 0) + 1; });
      </script>
    </body></html>`;
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', delayed);

    const schema = await adapter.extractForm(job());
    expect(schema.fields.map((f) => f.label)).toEqual(['Email address']);

    const resume = tempResume();
    const out = await adapter.fill(page, schema, valuesFor(schema, [[/email/i, 'candidate@example.com']], resume), { resumePath: resume });
    expect(out.blocked).toBeNull();
    expect(out.results[0]).toMatchObject({ filled: true, readBack: 'candidate@example.com' });
    // The single page is its own final step: filled, but Submit was never clicked.
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('fills "How many years" text inputs with a numeric probe so step 3 advances (Infotek)', async () => {
    const questions = [
      'How many years of work experience do you have with Python (Programming Language)?',
      'How many years of hands-on experience do you have using PySpark for large-scale data processing',
      'How many years of hands-on experience do you have using Pandas and NumPy for data manipulation and numerical analysis?',
      'How many years of hands-on experience do you have working with Databricks',
      'How many years of hands-on experience do you have developing Power BI dashboards and reports',
      'How many years of experience do you have in an enterprise financial services environment',
    ];
    const wizard = `<!doctype html><html><body>
      <button class="jobs-apply-button" id="easy-apply" aria-label="Easy Apply">Easy Apply</button>
      <div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">
        <button aria-label="Dismiss" id="dismiss">X</button>
        <div id="s1" class="fb-dash-form-element"><label for="email">Email address</label><input id="email" type="email" required></div>
        <div id="s2" class="fb-dash-form-element" hidden><label for="phone">Mobile phone number</label><input id="phone" type="tel" required></div>
        <div id="s3" hidden>${questions.map((q, i) => `<div class="fb-dash-form-element"><label for="q${i}">${q}*</label><input id="q${i}" required></div>`).join('')}<p id="err"></p></div>
        <div id="s4" hidden><h2>Review your application</h2><button id="submit">Submit application</button></div>
        <div><button id="next1">Next</button><button id="next2" hidden>Next</button><button id="review" hidden>Review</button></div>
      </div>
      <script>
        const show = (n) => {
          for (const id of ['s1','s2','s3','s4']) document.getElementById(id).hidden = id !== 's' + n;
          document.getElementById('next1').hidden = n !== 1;
          document.getElementById('next2').hidden = n !== 2;
          document.getElementById('review').hidden = n !== 3;
        };
        document.getElementById('easy-apply').addEventListener('click', () => document.getElementById('modal').classList.remove('hidden'));
        document.getElementById('dismiss').addEventListener('click', () => document.getElementById('modal').classList.add('hidden'));
        document.getElementById('next1').addEventListener('click', () => show(2));
        document.getElementById('next2').addEventListener('click', () => show(3));
        document.getElementById('review').addEventListener('click', () => {
          const bad = [...document.querySelectorAll('#s3 input')].some((i) => !/^\\d+$/.test(i.value.trim()));
          if (bad) { document.getElementById('err').textContent = 'Invalid input'; return; }
          show(4);
        });
        document.getElementById('submit').addEventListener('click', () => { window.__submitted = (window.__submitted || 0) + 1; });
      </script>
    </body></html>`;
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', wizard);

    const schema = await adapter.extractForm(job());
    expect(schema.fields.map((f) => f.label)).toEqual(['Email address', 'Mobile phone number', ...questions]);
    expect(schema.fields.filter((f) => /how many years/i.test(f.label)).every((f) => f.required)).toBe(true);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('surfaces a classless "Invalid input" validation message instead of "no change after Next"', async () => {
    const wizard = `<!doctype html><html><body>
      <button class="jobs-apply-button" id="easy-apply" aria-label="Easy Apply">Easy Apply</button>
      <div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">
        <button aria-label="Dismiss" id="dismiss">X</button>
        <div class="fb-dash-form-element"><label for="employee">Employee ID*</label><input id="employee" required></div>
        <p id="err"></p>
        <button id="next">Next</button>
      </div>
      <script>
        document.getElementById('easy-apply').addEventListener('click', () => document.getElementById('modal').classList.remove('hidden'));
        document.getElementById('dismiss').addEventListener('click', () => document.getElementById('modal').classList.add('hidden'));
        document.getElementById('next').addEventListener('click', () => {
          if (document.getElementById('employee').value.trim() !== '12345') document.getElementById('err').textContent = 'Invalid input';
        });
      </script>
    </body></html>`;
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', wizard);
    await expect(adapter.extractForm(job())).rejects.toThrow(/step 1 did not advance: Invalid input/);
  });
});

describe('linkedin easy apply: fill + submit', () => {
  async function walkAndFill(url = JOB) {
    const schema = await adapter.extractForm(job(url));
    const resume = tempResume();
    const values = valuesFor(schema, ANSWERS, resume);
    const out = await adapter.fill(page, schema, values, { resumePath: resume });
    return { schema, values, resume, ...out };
  }

  it('fills every step, reads each value back, stops on Review with the follow box unchecked', async () => {
    const { schema, resume, results, blocked } = await walkAndFill();
    expect(blocked).toBeNull();
    const rb = (re: RegExp) => results.find((r) => r.fieldId === schema.fields.find((f) => re.test(f.label))!.id)!;
    expect(rb(/email/i)).toMatchObject({ filled: true, readBack: 'candidate@example.com', error: null });
    expect(rb(/phone/i)).toMatchObject({ filled: true, readBack: '4165550100' });
    expect(rb(/city/i)).toMatchObject({ filled: true, readBack: 'Toronto' });
    expect(rb(/years/i)).toMatchObject({ filled: true, readBack: '7' });
    expect(rb(/authorized/i)).toMatchObject({ filled: true, readBack: 'Yes' });
    expect(rb(/notice/i)).toMatchObject({ filled: true, readBack: '2 weeks' });
    expect(rb(/resume/i)).toMatchObject({ filled: true, readBack: 'resume.pdf' });
    expect(rb(/why/i)).toMatchObject({ filled: false, error: null }); // no approved value: left empty
    expect(results.map((r) => r.fieldId)).toEqual(schema.fields.map((f) => f.id)); // schema order
    expect(resume).toContain('resume.pdf');

    // left on the Review step, nothing sent, "follow company" unchecked
    expect(await page.getByRole('heading', { name: /review your application/i }).isVisible()).toBe(true);
    expect((await flag('__submitted')) ?? 0).toBe(0);
    expect(await page.locator('#follow').isChecked()).toBe(false);
    expect(await guardSubmit(page)).toBeNull();
  });

  it('a site validation error on our own answer throws BoardValidationError (retryable), not "unsupported form"', async () => {
    const wizard = `<!doctype html><html><body>
      <button class="jobs-apply-button" id="easy-apply" aria-label="Easy Apply">Easy Apply</button>
      <div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">
        <button aria-label="Dismiss" id="dismiss">X</button>
        <div id="body"></div>
      </div>
      <script>
        window.__submitted = 0;
        const body = document.getElementById('body');
        let step = 0;
        const STEPS = [
          () => \`
            <h3>Additional questions</h3>
            <div class="fb-dash-form-element">
              <label for="years">How many years of experience do you have with Python?</label>
              <input id="years" type="text" required>
            </div>
            <button aria-label="Continue to next step" id="next">Next</button>\`,
          () => \`
            <h3>Review your application</h3>
            <button aria-label="Submit application" id="submit">Submit application</button>\`,
        ];
        function render() {
          body.innerHTML = STEPS[step]();
          const next = document.getElementById('next');
          if (next) next.onclick = () => {
            const v = document.getElementById('years').value.trim();
            document.getElementById('err')?.remove();
            if (!/^\\d+$/.test(v)) {
              const p = document.createElement('p');
              p.id = 'err';
              p.textContent = 'Invalid input';
              body.appendChild(p);
              return;
            }
            step++;
            render();
          };
          const submit = document.getElementById('submit');
          if (submit) submit.onclick = () => { window.__submitted++; };
        }
        document.getElementById('easy-apply').onclick = () => { step = 0; document.getElementById('modal').classList.remove('hidden'); render(); };
        document.getElementById('dismiss').onclick = () => { document.getElementById('modal').classList.add('hidden'); };
      </script>
    </body></html>`;
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', wizard);

    // The walk reaches Review by probing "1"; the fill then supplies a sentence the number-only field rejects.
    const schema = await adapter.extractForm(job());
    const resume = tempResume();
    const values = valuesFor(schema, ANSWERS, resume).map((v) => {
      const label = schema.fields.find((f) => f.id === v.fieldId)?.label ?? '';
      return /years/i.test(label) ? { ...v, value: 'I have 3 years of experience' } : v;
    });
    const err = await adapter.fill(page, schema, values, { resumePath: resume }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BoardValidationError);
    expect(err).toBeInstanceOf(BoardWizardError); // the runner's existing wizard handling still applies
    expect((err as Error).message).toMatch(/step 1 rejected the filled answers: Invalid input/);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('submit clicks the one Submit button; detectOutcome reads the "application sent" dialog', async () => {
    await walkAndFill();
    expect(await adapter.detectOutcome(page)).toBeNull(); // still on Review: not a confirmation
    await adapter.submit(page);
    expect(await flag('__submitted')).toBe(1);
    const ev = await adapter.detectOutcome(page);
    expect(ev).not.toBeNull();
    expect(ev!.confirmationText).toMatch(/application sent/i);
    expect(ev!.finalUrl).toBe(JOB);
    const { config } = await boardRuntime().store.read('linkedin', {});
    expect(config.applyCounter).toEqual({ day: DAY, count: 1 });
  });

  it('refuses two Submit buttons', async () => {
    await walkAndFill(`${JOB}?two=1`);
    expect(await guardSubmit(page)).toMatch(/exactly one Submit application button.*found 2/);
    await expect(adapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('refuses an unexpected filled field on the page', async () => {
    await walkAndFill();
    await page.evaluate(() => {
      const d = (globalThis as any).document;
      const i = d.createElement('input');
      i.type = 'text';
      i.id = 'surprise';
      i.value = 'something the human never approved';
      d.getElementById('body').appendChild(i);
    });
    expect(await guardSubmit(page)).toMatch(/unexpected pre-filled field.*surprise/);
    await expect(adapter.submit(page)).rejects.toThrow(/unexpected pre-filled/);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('refuses a wrong host', async () => {
    await walkAndFill();
    const ctx = fillContexts.get(page)!;
    ctx.hosts = ['jobs.lever.co'];
    ctx.applyUrl = 'https://jobs.lever.co/acme/1/apply';
    expect(await guardSubmit(page)).toMatch(/unexpected page host/);
    await expect(adapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('refuses a page this adapter did not fill', async () => {
    await page.goto(JOB);
    expect(await guardSubmit(page)).toMatch(/not filled by this adapter/);
  });

  it('refuses when the wizard is not on the Review step', async () => {
    await walkAndFill();
    await page.evaluate(() => {
      const d = (globalThis as any).document;
      const b = d.createElement('button');
      b.textContent = 'Next';
      d.getElementById('body').appendChild(b);
    });
    expect(await guardSubmit(page)).toMatch(/not on its final Review step/);
  });

  it('a site-remembered answer the package does not own aborts the submit', async () => {
    const schema = await adapter.extractForm(job());
    const resume = tempResume();
    // LinkedIn pre-selects "1 month" for the notice period from an earlier application; the approved package has no notice answer.
    await page.route('https://www.linkedin.com/**', (route) => route.fulfill({ contentType: 'text/html', body: html.replace('<option>1 month</option>', '<option selected>1 month</option>') }));
    const values = valuesFor(schema, ANSWERS.filter(([re]) => !/notice/.test(re.source)), resume);
    const out = await adapter.fill(page, schema, values, { resumePath: resume });
    expect(out.blocked).toBeNull();
    expect(await guardSubmit(page)).toMatch(/unexpected pre-filled field.*s3:notice-period/);
    await expect(adapter.submit(page)).rejects.toBeInstanceOf(SubmitGuardError);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('a CAPTCHA mid-fill returns blocked=captcha and clicks nothing', async () => {
    const schema = await adapter.extractForm(job());
    const resume = tempResume();
    const out = await adapter.fill(page, { ...schema, applyUrl: `${JOB}?captcha=3` }, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    expect(out.blocked?.kind).toBe('captcha');
    expect(out.results.map((r) => r.fieldId)).toEqual(schema.fields.map((f) => f.id));
    expect((await flag('__submitted')) ?? 0).toBe(0);
    expect(fillContexts.get(page)).toBeUndefined();
    const st = await boardRuntime().store.read('linkedin', {});
    expect(st.blockedUntil).not.toBeNull();
  });

  it('a login wall (authwall redirect) returns blocked=auth', async () => {
    const schema = await adapter.extractForm(job());
    await page.route('https://www.linkedin.com/authwall**', (route) => route.fulfill({ contentType: 'text/html', body: '<html><body><h1>Join LinkedIn</h1></body></html>' }));
    await page.route('https://www.linkedin.com/jobs/view/3900000001/?wall=1', (route) => route.fulfill({ status: 302, headers: { location: 'https://www.linkedin.com/authwall?trk=x' } }));
    const resume = tempResume();
    const out = await adapter.fill(page, { ...schema, applyUrl: `${JOB}?wall=1` }, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    expect(out.blocked?.kind).toBe('auth');
  });

  /** LinkedIn's resume step: a radio group of stored filenames, no input[type=file] until "Upload resume" is pressed. */
  const pickerHtml = (options: Array<{ name: string; checked?: boolean }>): string => `<!doctype html><html><body>
    <button class="jobs-apply-button" id="easy-apply" aria-label="Easy Apply">Easy Apply</button>
    <div class="jobs-easy-apply-modal hidden" role="dialog" aria-labelledby="easy-apply-header" id="modal">
      <button aria-label="Dismiss" id="dismiss">X</button>
      <div id="body">
        <div class="fb-dash-form-element">
          <span class="label">Resume</span>
          <div id="resumes">
            ${options.map((o) => `<label><input type="radio" name="resume" value="${o.name}"${o.checked ? ' checked' : ''}> ${o.name}</label>`).join('\n')}
          </div>
          <button type="button" id="upload">Upload resume</button>
        </div>
        <button id="submit">Submit application</button>
      </div>
    </div>
    <script>
      document.getElementById('easy-apply').addEventListener('click', () => document.getElementById('modal').classList.remove('hidden'));
      document.getElementById('dismiss').addEventListener('click', () => document.getElementById('modal').classList.add('hidden'));
      document.getElementById('submit').addEventListener('click', () => { window.__submitted = (window.__submitted || 0) + 1; });
      document.getElementById('upload').addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.style.display = 'none';
        input.addEventListener('change', () => {
          const name = input.files[0].name;
          const label = document.createElement('label');
          const radio = document.createElement('input');
          radio.type = 'radio'; radio.name = 'resume'; radio.value = name;
          label.appendChild(radio);
          label.appendChild(document.createTextNode(' ' + name));
          document.getElementById('resumes').appendChild(label);
        });
        document.body.appendChild(input);
        input.click();
      });
    </script>
  </body></html>`;

  it('reads the filename radio group as the resume file, selects the tailored PDF when it is offered', async () => {
    const resume = tempResume();
    const offered = pickerHtml([
      { name: 'Mathew_Kasbarian_AI_Engineer_2026.pdf', checked: true },
      { name: 'resume.pdf' },
    ]);
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', offered);

    const schema = await adapter.extractForm(job());
    const field = schema.fields.find((f) => f.id === 'resume')!;
    expect(field).toMatchObject({ type: 'file', label: 'Resume', required: true });
    expect(field.options.map((o) => o.label)).toEqual(['Mathew_Kasbarian_AI_Engineer_2026.pdf', 'resume.pdf']);

    const out = await adapter.fill(page, schema, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    expect(out.blocked).toBeNull();
    expect(out.results.find((r) => r.fieldId === 'resume')).toMatchObject({ filled: true, readBack: 'resume.pdf', error: null });
    expect(await page.locator('input[name="resume"][value="resume.pdf"]').isChecked()).toBe(true);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('uploads the tailored PDF through "Upload resume" when the picker does not offer it', async () => {
    const resume = tempResume();
    const offered = pickerHtml([{ name: 'Mathew_Kasbarian_AI_Engineer_2026.pdf', checked: true }]);
    await page.unroute('https://www.linkedin.com/**');
    await serve(page, 'https://www.linkedin.com/**', offered);

    const schema = await adapter.extractForm(job());
    const out = await adapter.fill(page, schema, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
    expect(out.blocked).toBeNull();
    expect(out.results.find((r) => r.fieldId === 'resume')).toMatchObject({ filled: true, readBack: 'resume.pdf', error: null });
    expect(await page.locator('input[name="resume"][value="resume.pdf"]').isChecked()).toBe(true);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });
});

describe('linkedin easy apply: daily in-platform cap', () => {
  async function filled() {
    const schema = await adapter.extractForm(job());
    const resume = tempResume();
    await adapter.fill(page, schema, valuesFor(schema, ANSWERS, resume), { resumePath: resume });
  }

  it('default 5 per day: the 6th submit is refused before the click', async () => {
    await filled();
    await boardRuntime().store.bump('linkedin', { day: DAY, applies: 5 });
    await expect(adapter.submit(page)).rejects.toThrow(/daily in-platform apply cap reached for linkedin \(5\/5\)/);
    expect((await flag('__submitted')) ?? 0).toBe(0);
  });

  it('reads config.limits.applyPerDay', async () => {
    await filled();
    configureBoardApply({ store: { ...memoryBoardStore, read: async () => ({ config: { limits: { applyPerDay: 1 }, applyCounter: { day: DAY, count: 1 } }, blockedUntil: null }) } });
    await expect(adapter.submit(page)).rejects.toThrow(/\(1\/1\)/);
  });

  it('yesterday\'s count does not carry over', async () => {
    await filled();
    await boardRuntime().store.bump('linkedin', { day: '2026-10-06', applies: 5 });
    await adapter.submit(page);
    expect(await flag('__submitted')).toBe(1);
  });
});

describe('linkedin easy apply: wiring', () => {
  it('matches only LinkedIn job pages', () => {
    expect(adapter.ats).toBe('linkedin');
    expect(adapter.matches(JOB)).toBe(true);
    expect(adapter.matches('https://www.linkedin.com/safety/go?url=x')).toBe(false);
    expect(adapter.matches('https://jobs.lever.co/a/b')).toBe(false);
    expect(LINKEDIN_APPLY_SELECTORS.submitName.test('Submit application')).toBe(true);
  });
});
