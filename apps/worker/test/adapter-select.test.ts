import { describe, expect, it } from 'vitest';
import { ashbyAdapter, greenhouseAdapter, indeedApplyAdapter, leverAdapter, linkedinEasyApplyAdapter, workdayAdapter, ziprecruiterApplyAdapter } from '@career-ops/apply';
import { adapterFor, resolveDeps } from '../src/stages/application/shared.ts';

// adapterFor selection table: ATS source kind first; otherwise the URL that will actually be opened; otherwise null.
describe('adapterFor (default adapters: ATS forms + LinkedIn / Indeed / ZipRecruiter in-platform)', () => {
  const deps = resolveDeps();
  const LEVER = 'https://jobs.lever.co/palantir/6ed76ce8-4156-4b60-b120-403538bd66cd/apply';
  const ASHBY = 'https://jobs.ashbyhq.com/vapi/d270d613-30b8-4fdc-96e0-514993ca7a82/application';
  const GH = 'https://job-boards.greenhouse.io/anthropic/jobs/5390799008';

  it('registers every default adapter', () => {
    expect(deps.adapters.map((a) => a.ats)).toEqual(['greenhouse', 'lever', 'ashby', 'workable', 'gem', 'linkedin', 'indeed', 'ziprecruiter', 'workday', 'eightfold', 'phenom', 'email']);
  });

  const table: Array<[string, { url: string; applicationUrl: string | null; sourceId?: string }, unknown]> = [
    ['ATS source kind: greenhouse (company-domain listing URL)', { url: 'https://n26.com/careers/1?gh_jid=1', applicationUrl: 'https://n26.com/careers/1?gh_jid=1', sourceId: 'greenhouse:n26' }, greenhouseAdapter],
    ['ATS source kind: lever', { url: 'https://jobs.lever.co/x/6ed76ce8-4156-4b60-b120-403538bd66cd', applicationUrl: null, sourceId: 'lever:x' }, leverAdapter],
    ['ATS source kind: ashby', { url: 'https://careers.vapi.ai/x', applicationUrl: null, sourceId: 'ashby:vapi' }, ashbyAdapter],
    ['source kind wins over the URL (existing rule)', { url: LEVER, applicationUrl: LEVER, sourceId: 'greenhouse:x' }, greenhouseAdapter],
    ['aggregator source + Lever applicationUrl', { url: 'https://www.google.com/search?q=job', applicationUrl: LEVER, sourceId: 'jsearch:abc' }, leverAdapter],
    ['aggregator source + Greenhouse applicationUrl', { url: 'https://example.com/listing', applicationUrl: GH, sourceId: 'jsearch:abc' }, greenhouseAdapter],
    ['aggregator source + Ashby applicationUrl', { url: 'https://example.com/listing', applicationUrl: ASHBY, sourceId: 'remotive:1' }, ashbyAdapter],
    ['aggregator source, ATS url only in job.url (no applicationUrl)', { url: ASHBY, applicationUrl: null, sourceId: 'hn:2' }, ashbyAdapter],
    ['no sourceId at all: URL decides', { url: LEVER, applicationUrl: null }, leverAdapter],
    ['aggregator source + unknown host', { url: 'https://example.com/a', applicationUrl: 'https://example.com/apply', sourceId: 'jsearch:abc' }, null],
    ['a foreign applicationUrl is not rescued by an ATS job.url', { url: LEVER, applicationUrl: 'https://evil.example/apply', sourceId: 'jsearch:abc' }, null],
    ['linkedin board_easy_apply: the job page is the apply link', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: 'https://www.linkedin.com/jobs/view/3900000001/', sourceId: 'linkedin' }, linkedinEasyApplyAdapter],
    ['linkedin job with no applicationUrl: job.url is the page', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: null, sourceId: 'linkedin:default' }, linkedinEasyApplyAdapter],
    ['linkedin job resolved to a Greenhouse apply link keeps the ATS adapter', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: GH, sourceId: 'linkedin' }, greenhouseAdapter],
    ['linkedin job resolved to a Lever apply link keeps the ATS adapter', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: LEVER, sourceId: 'linkedin' }, leverAdapter],
    ['linkedin job resolved to Ashby keeps the ATS adapter', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: ASHBY, sourceId: 'linkedin' }, ashbyAdapter],
    ['linkedin job with an external (unresolved) company apply link: nothing to automate', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: 'https://careers.example.com/apply/1', sourceId: 'linkedin' }, null],
    ['linkedin safety-redirect apply link is not Easy Apply', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: 'https://www.linkedin.com/safety/go?url=https%3A%2F%2Fx.com', sourceId: 'linkedin' }, null],
    ['indeed board_easy_apply', { url: 'https://www.indeed.com/viewjob?jk=abc123def456', applicationUrl: 'https://www.indeed.com/viewjob?jk=abc123def456', sourceId: 'indeed' }, indeedApplyAdapter],
    ['indeed job resolved to Greenhouse keeps the ATS adapter', { url: 'https://www.indeed.com/viewjob?jk=abc123def456', applicationUrl: GH, sourceId: 'indeed' }, greenhouseAdapter],
    ['pasted ZipRecruiter link: 1-Click Apply in-platform', { url: 'https://www.ziprecruiter.com/c/acme/job/1', applicationUrl: 'https://www.ziprecruiter.com/c/acme/job/1', sourceId: 'manual:links' }, ziprecruiterApplyAdapter],
    ['pasted LinkedIn link: Easy Apply in-platform', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: 'https://www.linkedin.com/jobs/view/3900000001/', sourceId: 'manual:links' }, linkedinEasyApplyAdapter],
    ['pasted Indeed link: Indeed Apply in-platform', { url: 'https://ca.indeed.com/viewjob?jk=abcdef0123456789', applicationUrl: 'https://ca.indeed.com/viewjob?jk=abcdef0123456789', sourceId: 'manual:links' }, indeedApplyAdapter],
    ['pasted LinkedIn link whose Apply goes to Greenhouse: the ATS adapter', { url: 'https://www.linkedin.com/jobs/view/3900000001/', applicationUrl: GH, sourceId: 'manual:links' }, greenhouseAdapter],
    ['workday job (aggregator source, tenant apply URL)', { url: 'https://www.google.com/x', applicationUrl: 'https://rbc.wd3.myworkdayjobs.com/en-US/RBCGLOBAL1/job/Toronto/Dev_R-1', sourceId: 'jsearch:abc' }, workdayAdapter],
    ['ATS we have no adapter for (smartrecruiters): null', { url: 'https://jobs.smartrecruiters.com/x/1', applicationUrl: null, sourceId: 'smartrecruiters:x' }, null],
  ];
  for (const [name, job, expected] of table) {
    it(name, () => {
      expect(adapterFor(deps, job)).toBe(expected);
    });
  }
});
