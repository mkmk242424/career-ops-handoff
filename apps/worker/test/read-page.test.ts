import { describe, expect, it } from 'vitest';
import { directDetail } from '../src/links/read-page.ts';

const GREENHOUSE = `<html><head><title>Job Application for Applied AI Engineer, Enterprise at Anthropic</title></head><body>
  <div class="logo"><img alt="Anthropic Logo" src="x"></div>
  <h1>Applied AI Engineer, Enterprise</h1>
  <div class="job__location">Paris, France</div>
  <div class="job__description"><p>Build AI systems with enterprise customers.</p></div>
  <form><label>First Name*</label><input name="first_name"></form>
</body></html>`;

const JSON_LD = `<html><head><title>ML Engineer | Acme</title>
<script type="application/ld+json">{"@type":"JobPosting","title":"Machine Learning Engineer","hiringOrganization":{"name":"Acme"},"jobLocation":{"address":{"addressLocality":"Toronto","addressRegion":"ON","addressCountry":"CA"}},"description":"<p>Train and ship models.</p>"}</script>
</head><body><h1>Wrong heading</h1><div class="job-description">Wrong container</div></body></html>`;

describe('direct employer pages', () => {
  it('reads the posting container and the company/location, not the application form', () => {
    const d = directDetail(GREENHOUSE, 'https://job-boards.greenhouse.io/anthropic/jobs/1');
    expect(d.title).toBe('Applied AI Engineer, Enterprise');
    expect(d.company).toBe('Anthropic');
    expect(d.location).toBe('Paris, France');
    expect(d.descriptionText).toBe('Build AI systems with enterprise customers.');
    expect(d.descriptionText).not.toContain('First Name');
  });

  it('prefers JSON-LD when the page publishes it', () => {
    const d = directDetail(JSON_LD, 'https://example.com/jobs/1');
    expect(d.title).toBe('Machine Learning Engineer');
    expect(d.company).toBe('Acme');
    expect(d.location).toBe('Toronto, ON, CA');
    expect(d.descriptionText).toBe('Train and ship models.');
  });
});
