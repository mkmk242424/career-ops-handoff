import { describe, expect, it } from 'vitest';
import { classifyInboxMail, companyKey, extractCompany, inboxBucket, mayBeApplicationMail } from '../src/lib/inboxMail.ts';

const mail = (from: string, subject: string, text = '') => ({ from, subject, text });

describe('inbox sorter', () => {
  it('ignores alerts, outreach, newsletters and security codes', () => {
    expect(mayBeApplicationMail(mail('LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', 'Stripe is hiring a Software Engineer'))).toBe(false);
    expect(mayBeApplicationMail(mail('Greenhouse <no-reply@us.greenhouse-mail.io>', 'Security code for your application to GitLab'))).toBe(false);
    expect(mayBeApplicationMail(mail('Phil @ ZipRecruiter <phil@ziprecruiter.com>', 'Are you still interested in this role?'))).toBe(false);
    expect(mayBeApplicationMail(mail('micro1 <support@micro1.ai>', 'Your Software Developer application is incomplete'))).toBe(false);
    expect(classifyInboxMail(mail('Recruiter <r@staffing.example>', 'Contract Role || AI Engineer || Austin, TX', 'We have an opening with our client.'))).toBeNull();
    expect(classifyInboxMail(mail('GitHub <noreply@github.com>', 'A third-party OAuth application has been added', 'An application was authorized.'))).toBeNull();
  });

  it('sorts receipts, rejections, interviews, assessments and offers', () => {
    expect(classifyInboxMail(mail('Workable <noreply@candidates.workablemail.com>', 'Thanks for applying to Atimi', 'We received your application.'))).toBe('confirmation');
    expect(classifyInboxMail(mail('LinkedIn <jobs-noreply@linkedin.com>', 'Mathew, your application was sent to Guidepoint', 'Your application was sent.'))).toBe('confirmation');
    expect(classifyInboxMail(mail('EvenUp Talent Team <no-reply@ashbyhq.com>', 'Update from EvenUp', 'After careful review we have decided not to move forward with your application.'))).toBe('rejection');
    expect(classifyInboxMail(mail('Paula <talent@benchsci.com>', 'Re: Application: Senior Software Engineer', "Unfortunately, at this time, we don't have any open roles."))).toBe('rejection');
    expect(classifyInboxMail(mail('Slalom Talent Acquisition <noreply@recruiting.slalom.com>', 'Slalom Interview Confirmation', 'We are pleased to confirm your upcoming interview.'))).toBe('interview');
    expect(classifyInboxMail(mail('Desiree <desiree@isolocity.com>', 'Next Steps: Infrastructure Engineer Application', 'We’d like to invite you to complete a video assessment as the next step in our hiring process.'))).toBe('assessment');
    expect(classifyInboxMail(mail('Acme Recruiting <jobs@acme.example>', 'Your application to Acme', 'We are pleased to offer you the position of Engineer.'))).toBe('offer');
  });

  it('keeps a receipt a receipt when its boilerplate mentions later stages or a conditional rejection', () => {
    const receipt = 'You have successfully applied for the position. Our interview process: 1. review 2. interview 3. we extend you an offer. If you are not selected, we will not be moving forward.';
    expect(classifyInboxMail(mail('7shifts Hiring Team <no-reply@ashbyhq.com>', 'Thank you for applying to 7shifts!', receipt))).toBe('confirmation');
    expect(classifyInboxMail(mail('Fable <noreply@candidates.workablemail.com>', 'Senior Software Engineer - Fable', "We appreciate you taking the time to apply for a position at Fable. If you don't hear from us within a few weeks, please consider it a temporary rejection."))).toBe('confirmation');
  });

  it('names the employer from the subject, the sender, the domain or the body', () => {
    expect(extractCompany(mail('LinkedIn <jobs-noreply@linkedin.com>', 'Mathew, your application was sent to Tata Consultancy Services'))).toBe('Tata Consultancy Services');
    expect(extractCompany(mail('LinkedIn <jobs-noreply@linkedin.com>', 'Your application to AI Architect at Tata Consultancy Services'))).toBe('Tata Consultancy Services');
    expect(extractCompany(mail('7shifts Hiring Team <no-reply@ashbyhq.com>', 'Thank you for applying to 7shifts! ☺️'))).toBe('7shifts');
    expect(extractCompany(mail('EvenUp Talent Team <no-reply@ashbyhq.com>', 'Update from EvenUp'))).toBe('EvenUp');
    expect(extractCompany(mail('Slalom Talent Acquisition <noreply@recruiting.slalom.com>', 'Your Application was Submitted - Thank you for Applying!'))).toBe('Slalom');
    expect(extractCompany(mail('Desiree Green <desiree@isolocity.com>', 'Next Steps: Infrastructure Engineer Application'))).toBe('Isolocity');
    expect(extractCompany(mail(' <sender@workflow.email.example.oraclecloud.com>', 'Your recent job application for AI Engineer', 'We received your job application. Sincerely, Trillium Health Partners Recruiting Team'))).toBe('Trillium Health Partners');
    expect(companyKey('Fluent, LLC')).toBe(companyKey('Fluent, Inc'));
  });

  it('buckets an employer: an offer wins, else the latest decisive email, else waiting', () => {
    expect(inboxBucket(['confirmation'])).toBe('waiting');
    expect(inboxBucket([])).toBe('waiting');
    expect(inboxBucket(['confirmation', 'interview'])).toBe('interviewing');
    expect(inboxBucket(['confirmation', 'interview', 'rejection'])).toBe('rejected');
    expect(inboxBucket(['rejection', 'confirmation', 'assessment'])).toBe('interviewing');
    expect(inboxBucket(['interview', 'offer', 'confirmation'])).toBe('got');
  });
});
