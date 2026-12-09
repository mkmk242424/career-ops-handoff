/**
 * SYNTHETIC fixtures: hand-written HTML that imitates the structure our selectors expect. NOT scraped from the real
 * sites. When the first live test shows different markup, fix the selectors in src/boards/<site>.ts and extend these.
 */

export const LINKEDIN_RESULTS = `<html><body><ul class="scaffold-layout__list-container">
<li data-occludable-job-id="3900000001"><div class="job-card-container" data-job-id="urn:li:jobPosting:3900000001">
  <a class="job-card-list__title" href="/jobs/view/3900000001/?trackingId=abc">Senior AI Engineer</a>
  <div class="artdeco-entity-lockup__subtitle">Acme Robotics</div>
  <ul class="job-card-container__metadata-wrapper"><li>Toronto, ON (Hybrid)</li></ul></div></li>
<li data-occludable-job-id="3900000002"><div class="job-card-container">
  <a class="job-card-list__title" href="/jobs/view/3900000002/">ML Platform Engineer</a>
  <div class="artdeco-entity-lockup__subtitle">Globex</div>
  <ul class="job-card-container__metadata-wrapper"><li>Canada (Remote)</li></ul></div></li>
<li data-occludable-job-id="3900000001"><a href="/jobs/view/3900000001/">duplicate</a></li>
</ul></body></html>`;

export const LINKEDIN_DETAIL_EXTERNAL = `<html><body>
<div class="job-details-jobs-unified-top-card__job-title"><h1>Senior AI Engineer</h1></div>
<div class="job-details-jobs-unified-top-card__company-name"><a href="/company/acme">Acme Robotics</a></div>
<div class="job-details-jobs-unified-top-card__primary-description-container">Toronto, Ontario, Canada · 3 days ago · 42 applicants</div>
<div class="job-details-fit-level-preferences"><button>Hybrid</button><button>Full-time</button></div>
<a class="jobs-apply-button" href="https://www.linkedin.com/jobs/view/externalApply/3900000001?url=https%3A%2F%2Fjob-boards.greenhouse.io%2Facme%2Fjobs%2F4001%3Fgh_src%3Dli&urlHash=xyz">Apply</a>
<div id="job-details"><p>Build <b>LLM</b> systems.</p><ul><li>Python</li></ul></div>
</body></html>`;

export const LINKEDIN_DETAIL_EASY = `<html><body>
<div class="job-details-jobs-unified-top-card__job-title"><h1>ML Platform Engineer</h1></div>
<div class="job-details-jobs-unified-top-card__company-name"><a>Globex</a></div>
<div class="job-details-jobs-unified-top-card__primary-description-container">Canada · Reposted 1 week ago · Over 100 applicants</div>
<div class="job-details-fit-level-preferences"><button>Remote</button></div>
<button class="jobs-apply-button" aria-label="Easy Apply to ML Platform Engineer at Globex"><span>Easy Apply</span></button>
<div id="job-details">Own the platform.</div>
</body></html>`;

export const LINKEDIN_DETAIL_BUTTON_ONLY = `<html><body><h1>Staff Engineer</h1>
<div class="job-details-jobs-unified-top-card__company-name"><a>Initech</a></div>
<button class="jobs-apply-button" aria-label="Apply on company website">Apply</button><div id="job-details">x</div></body></html>`;

export const INDEED_RESULTS = `<html><body><div id="mosaic-provider-jobcards"><ul>
<li><div class="cardOutline"><div class="job_seen_beacon"><table><tr><td class="resultContent">
  <h2 class="jobTitle"><a class="jcs-JobTitle" data-jk="aaaa1111bbbb2222" href="/rc/clk?jk=aaaa1111bbbb2222&fccid=1"><span title="AI Engineer">AI Engineer</span></a></h2>
  <span data-testid="company-name">Hooli</span><div data-testid="text-location">Toronto, ON</div>
</td></tr></table></div></div></li>
<li><div class="job_seen_beacon"><h2 class="jobTitle"><a class="jcs-JobTitle" data-jk="cccc3333dddd4444" href="/viewjob?jk=cccc3333dddd4444"><span title="Data Scientist">Data Scientist</span></a></h2>
  <span data-testid="company-name">Pied Piper</span><div data-testid="text-location">Remote</div></div></li>
</ul></div></body></html>`;

export const INDEED_DETAIL_EXTERNAL = `<html><body>
<h1 data-testid="jobsearch-JobInfoHeader-title">AI Engineer</h1>
<div data-testid="inlineHeader-companyName"><a>Hooli</a></div>
<div data-testid="inlineHeader-companyLocation">Toronto, ON</div>
<div id="salaryInfoAndJobType"><span>$120,000 - $150,000 a year</span><span>Full-time</span></div>
<span data-testid="myJobsStateDate">Posted 5 days ago</span>
<div id="applyButtonLinkContainer"><a href="https://ca.indeed.com/applystart?jk=aaaa1111bbbb2222&applyUrl=https%3A%2F%2Fjobs.lever.co%2Fhooli%2F0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11%3Flever-source%3Dindeed">Apply on company site</a></div>
<div id="jobDescriptionText"><p>Ship models.</p></div></body></html>`;

export const INDEED_DETAIL_APPLY = `<html><body>
<h1 class="jobsearch-JobInfoHeader-title">Data Scientist</h1>
<div data-testid="inlineHeader-companyName">Pied Piper</div><div data-testid="inlineHeader-companyLocation">Remote</div>
<div id="applyButtonLinkContainer"><button id="indeedApplyButton" aria-label="Apply now">Apply now</button></div>
<div id="jobDescriptionText">Compress things.</div></body></html>`;

export const ZIP_RESULTS = `<html><body>
<article class="job_result_two_pane" data-job-id="zr-111">
  <a href="https://www.ziprecruiter.com/c/Stark/Job/ML-Engineer/-in-Toronto,ON?lvk=AbCdEf123"><h2 data-testid="job-card-title">ML Engineer</h2></a>
  <a data-testid="job-card-company">Stark Industries</a><p data-testid="job-card-location">Toronto, ON</p></article>
<div data-testid="job-card"><a href="/c/Wayne/Job/Backend-Engineer/-in-Remote?lvk=ZyXw987"><h2>Backend Engineer</h2></a>
  <a data-testid="job-card-company">Wayne Enterprises</a><p data-testid="job-card-location">Remote</p></div>
</body></html>`;

export const ZIP_DETAIL_ONECLICK = `<html><body><h1 data-testid="job-title">ML Engineer</h1>
<a data-testid="company-name">Stark Industries</a><span data-testid="job-location">Toronto, ON</span>
<button data-testid="one-click-apply">1-Click Apply</button>
<div data-testid="job-description"><p>Build suits.</p></div></body></html>`;

export const ZIP_DETAIL_EXTERNAL = `<html><body><h1>Backend Engineer</h1>
<a data-testid="company-name">Wayne Enterprises</a><span class="location">Remote</span>
<a data-testid="apply-button" href="https://www.ziprecruiter.com/ek/redirect?apply_url=https%253A%252F%252Fjobs.ashbyhq.com%252Fwayne%252F0b6f2f4e-1c1d-4a8a-9a52-3a1d2f6a9b11">Apply</a>
<div class="job_description">Secure the cave.</div></body></html>`;

// Challenge pages
export const CH_LINKEDIN_CHECKPOINT = `<html><head><title>Security Verification | LinkedIn</title></head><body><h1>Let's do a quick security check</h1></body></html>`;
export const CH_RECAPTCHA = `<html><body><div class="wrap"><iframe src="https://www.google.com/recaptcha/api2/anchor?k=x"></iframe></div></body></html>`;
export const CH_HCAPTCHA = `<html><body><iframe src="https://newassets.hcaptcha.com/captcha/v1/abc"></iframe></body></html>`;
export const CH_CLOUDFLARE = `<html><head><title>Just a moment...</title></head><body><div id="challenge-form"></div></body></html>`;
export const CH_LOGIN_FORM = `<html><body><form><input name="session_key"><input type="password" name="session_password"></form></body></html>`;
export const CH_UNUSUAL = `<html><head><title>Indeed</title></head><body><h1>We've detected unusual activity from your device</h1><p>Please try again.</p></body></html>`;
/** Must NOT trigger: a long job page whose prose mentions captcha / unusual activity. */
export const NOT_CHALLENGE = `<html><head><title>Senior Engineer</title></head><body><h1>Senior Engineer</h1><div id="job-details">${'We build fraud tooling that flags unusual activity and solves captcha problems. '.repeat(40)}</div></body></html>`;
/** Must NOT trigger: a Greenhouse-style job page with the invisible reCAPTCHA badge on its application form. */
export const NOT_CHALLENGE_RECAPTCHA_BADGE = `<html><head><title>Job Application for Applied AI Engineer at Acme</title></head><body><h1>Applied AI Engineer</h1><div id="job-details">${'Build and deploy production AI systems with enterprise customers. '.repeat(60)}</div><div class="grecaptcha-logo"><iframe title="reCAPTCHA" src="https://www.recaptcha.net/recaptcha/enterprise/anchor?ar=1&k=x&size=invisible&cb=y"></iframe></div></body></html>`;
/** Must trigger: the actual reCAPTCHA challenge frame, even on a page with a long job description. */
export const CH_RECAPTCHA_BFRAME = `<html><head><title>Security check</title></head><body><h1>Applied AI Engineer</h1><div>${'Build and deploy production AI systems with enterprise customers. '.repeat(60)}</div><iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/bframe?k=x"></iframe></body></html>`;
