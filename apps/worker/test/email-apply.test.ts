import { describe, expect, it } from 'vitest';
import { configureEmailApply, emailAdapter, emailBody, findApplyEmail, mailtoUrl, type OutgoingMail } from '../src/email-apply.ts';

describe('findApplyEmail', () => {
  it('finds the address next to apply wording', () => {
    expect(findApplyEmail('Opaxa | AI Engineer | Toronto | Send your resume to jobs@opaxa.ai with "HN" in the subject')).toBe('jobs@opaxa.ai');
  });
  it('reads obfuscated addresses', () => {
    expect(findApplyEmail('Interested? Email hiring [at] gcai [dot] com with your CV')).toBe('hiring@gcai.com');
  });
  it('prefers a jobs@ address over a founder address and skips privacy / no-reply', () => {
    const t = 'Questions: privacy@acme.io. To apply email jane@acme.io or careers@acme.io with your resume. no-reply@acme.io';
    expect(findApplyEmail(t)).toBe('careers@acme.io');
  });
  it('ignores addresses with no apply context', () => {
    expect(findApplyEmail('We are a team of 10. Our office manager is bob@acme.io.')).toBeNull();
    expect(findApplyEmail('Apply on our careers page.')).toBeNull();
  });
});

describe('emailAdapter', () => {
  const job = { company: 'Opaxa', title: 'AI Engineer', url: 'https://news.ycombinator.com/item?id=1' };
  const url = mailtoUrl('jobs@opaxa.ai', job);

  it('matches mailto links only', () => {
    expect(emailAdapter.matches(url)).toBe(true);
    expect(emailAdapter.matches('https://jobs.lever.co/x/1')).toBe(false);
    expect(emailAdapter.matches('mailto:not-an-address')).toBe(false);
  });

  it('fills from the resolved values, refuses without a sender, then sends ONE email with both PDFs', async () => {
    const schema = await emailAdapter.extractForm({ url: job.url, applicationUrl: url, sourceConfig: {}, sourceJobId: '1' });
    expect(schema.fields.map((f) => f.id)).toEqual(['full_name', 'email', 'phone', 'linkedin', 'resume', 'cover_letter']);
    const values = [
      ['full_name', 'Test Person'], ['email', 'test@example.net'], ['phone', '+1 416 555 0100'], ['linkedin', 'https://linkedin.com/in/test'],
      ['resume', 'output/cv-test.pdf'], ['cover_letter', 'output/cover-test.pdf'],
    ].map(([fieldId, value]) => ({ fieldId, value, needsHuman: false })) as never;
    const page = {};
    const fill = await emailAdapter.fill(page, schema, values, { resumePath: 'output/cv-test.pdf', coverLetterPath: 'output/cover-test.pdf' });
    expect(fill.blocked).toBeNull();
    expect(fill.results.find((r) => r.fieldId === 'resume')?.readBack).toBe('cv-test.pdf');

    configureEmailApply({ send: null });
    const prevUser = process.env.GMAIL_IMAP_USER;
    delete process.env.GMAIL_IMAP_USER;
    expect(await emailAdapter.guard!(page)).toMatch(/not configured/);
    if (prevUser !== undefined) process.env.GMAIL_IMAP_USER = prevUser;

    const sent: OutgoingMail[] = [];
    configureEmailApply({ send: async (m) => (sent.push(m), { messageId: '<abc@mail>' }) });
    expect(await emailAdapter.guard!(page)).toBeNull();
    expect(await emailAdapter.detectOutcome(page)).toBeNull();
    await emailAdapter.submit(page);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('jobs@opaxa.ai');
    expect(sent[0]!.subject).toBe('Application: AI Engineer — Test Person');
    expect(sent[0]!.replyTo).toBe('test@example.net');
    expect(sent[0]!.attachments.map((a) => a.filename)).toEqual(['cv-test.pdf', 'cover-test.pdf']);
    expect(sent[0]!.text).toContain('Hello Opaxa team');
    const ev = await emailAdapter.detectOutcome(page);
    expect(ev?.confirmationText).toBe('Email sent to jobs@opaxa.ai');
    expect(ev?.referenceNumber).toBe('<abc@mail>');
  });

  it('the body states only facts it was given', () => {
    const b = emailBody({ company: 'Acme', title: 'ML Engineer', jobUrl: '', name: 'A B', email: 'a@b.c', phone: null, linkedin: 'none' });
    expect(b).toBe("Hello Acme team,\n\nI'd like to apply for the ML Engineer role. My résumé and a cover letter are attached.\n\nThank you for your time,\nA B\na@b.c");
  });
});

describe('findApplyEmail: free webmail is never an apply address', () => {
  it('skips gmail / outlook inboxes', () => {
    expect(findApplyEmail('Interested? Email someone123@gmail.com with your resume')).toBeNull();
    expect(findApplyEmail('Send your CV to recruiter@outlook.com or jobs@realco.com')).toBe('jobs@realco.com');
  });
});
