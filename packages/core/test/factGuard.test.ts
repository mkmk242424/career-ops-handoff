import { describe, expect, it } from 'vitest';
import { buildFactCorpus, factGuard, stripCompensation } from '../src/index.ts';

const CV = `# CV -- Jane Doe

**Title:** AI Software Engineer | Full-Stack Developer
**Location:** Markham, ON, Canada

## Professional Summary

AI Software Engineer with 4+ years of experience building production applications powered by LLMs, RAG pipelines, and AI agents. Strong in TypeScript/Node.js and Python.

## Technical Skills

- **AI / LLM:** RAG pipelines, LangChain, PgVector, OpenAI APIs
- **Cloud & DevOps:** Azure (Entra ID, Functions), AWS (Lambda, S3, SQS), Docker, GitHub Actions, CI/CD
- **Databases:** PostgreSQL (PgVector), MongoDB

## Professional Experience

### Northwind Bank -- Toronto, ON
**AI Engineer, Contractor**
June 2022 – Present

- Developed predictive financial models using Python, SQL, Power BI and Azure to forecast migration cost.
- Created executive dashboards using Power BI and SharePoint for technology and finance leadership.

### Contoso Manufacturing -- St Thomas, ON
**Software Developer / Project Lead**
Aug 2025 – March 2026

- Built a production RAG chatbot using React, ASP.NET, TypeScript, Python, and PostgreSQL (PgVector).
- Led delivery of a multimillion-dollar Intelligent Document Processing system on Azure Cloud, rescuing an overbudget project.
- Designed LLM-powered classification features processing over 500 TB of data with a 40% annual reduction in cloud storage costs.

### Fabrikam Doors Inc. -- Vaughan, ON
**Software Developer**
Dec 2024 – Aug 2025

- Integrated LLMs into internal tools to classify customer inquiries, improving response efficiency by 40%.
- Developed a full-stack website using React.js and C#/ASP.NET Core with Stripe API integration, saving 240 hours annually in manual booking.

### Tailspin Startup -- Remote
**Junior Developer**
Jan 2021 – Aug 2022

- Gained foundational experience in deployment, debugging, and Agile delivery.

## Education

### Lakeshore University -- Oshawa, ON
**Bachelor of Science, Computer Science | Minor: Data Science**
Sep 2019 – Aug 2023
`;

const PROFILE = `candidate:
  full_name: "Jane Doe"
  email: "jane@example.com"
compensation:
  target_range: "$180,000-$220,000"
  currency: "CAD"
narrative:
  headline: "AI Software Engineer shipping production LLM systems"
`;

const corpus = buildFactCorpus({ cv: CV, profileYaml: PROFILE, digest: null });
const check = (s: string, opts = {}) => factGuard(s, corpus, opts);
const tokens = (s: string, opts = {}) => check(s, opts).unsupported.map((u) => u.token);

describe('faithful text passes', () => {
  const ok = [
    'Integrated LLMs into internal tools to classify customer inquiries, improving response efficiency by 40%.',
    'Built a production RAG chatbot using React, TypeScript, Python and PostgreSQL (PgVector).',
    'AI Software Engineer with 4+ years of experience building production applications powered by LLMs.',
    'Designed LLM-powered classification features processing over 500 TB of data, cutting cloud storage costs by 40% annually.',
    'Saved 240 hours annually by automating booking, using React.js and C#/ASP.NET Core with the Stripe API.',
    'Led delivery of a multimillion-dollar Intelligent Document Processing system on Azure Cloud.',
    'Experienced with AWS (Lambda, S3, SQS), Azure Functions, Docker and CI/CD pipelines.',
    'Completed a Bachelor of Science in Computer Science at Lakeshore University in 2023.',
    'Worked at Contoso Manufacturing from Aug 2025 to March 2026.',
    'Developed predictive financial models in Python, SQL, Power BI and Azure at Northwind Bank.',
    'Four years of experience'.replace('Four years', '4 years'),
  ];
  it.each(ok)('ok: %s', (s) => {
    const r = check(s);
    expect(r.unsupported).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it('reports checkedAt', () => {
    expect(new Date(check('Python').checkedAt).getTime()).toBeGreaterThan(0);
  });
  it('tolerates punctuation, hyphen, case and plural variants', () => {
    expect(check('Built full stack apps with node.js, nodejs and ci/cd; used LLM pipelines and rag pipeline designs.').ok).toBe(true);
    expect(check('Used PostgreSQL, Postgresql and TYPESCRIPT.').ok).toBe(true);
  });
});

describe('injected fabrications are flagged', () => {
  it('invented percentage', () => {
    expect(tokens('Improved response efficiency by 65%.')).toContain('65%');
    expect(tokens('Cut costs by 40.5%.')).toContain('40.5%');
  });
  it('a real percentage reused for a different claim still passes the number check (entity checks guard the rest)', () => {
    expect(tokens('Improved efficiency by 40%.')).toEqual([]);
  });
  it('invented money and multipliers', () => {
    expect(tokens('Saved the company $2M per year.')).toContain('$2M');
    expect(tokens('Generated $1.5 million in revenue.')).toEqual(expect.arrayContaining(['$1.5 million']));
    expect(tokens('Achieved 3x throughput.')).toContain('3x');
    expect(tokens('Reduced latency 10× overall.')).toContain('10×');
  });
  it('invented employer', () => {
    expect(tokens('Led ML platform work at Google.')).toContain('Google');
    expect(tokens('Previously at Acme Robotics building agents.')).toContain('Acme Robotics');
  });
  it('invented certification', () => {
    expect(check('AWS Certified Solutions Architect with hands-on cloud delivery.').unsupported.some((u) => u.kind === 'credential')).toBe(true);
    expect(tokens('Holds a PMP certification.')).toEqual(expect.arrayContaining(['PMP']));
    expect(check('Holds a Master of Science from MIT.').unsupported.some((u) => u.kind === 'credential')).toBe(true);
    expect(tokens('Earned a PhD in machine learning.')).toContain('PhD');
  });
  it('inflated years of experience', () => {
    expect(tokens('AI engineer with 5+ years of experience.')).toContain('5+ years');
    expect(tokens('Eight years of experience in AI')).toEqual(expect.arrayContaining(['Eight years']));
    expect(tokens('10 years building software.')).toContain('10 years');
  });
  it('plus-years not implied by a plain number', () => {
    const c = buildFactCorpus({ cv: 'I have 4 years of experience.' });
    expect(factGuard('4+ years of experience', c).ok).toBe(false);
    expect(factGuard('4 years of experience', c).ok).toBe(true);
  });
  it('invented tool, product or framework', () => {
    expect(tokens('Deployed workloads on Kubernetes.')).toContain('Kubernetes');
    expect(tokens('Built models in PyTorch and TensorFlow.')).toEqual(expect.arrayContaining(['PyTorch', 'TensorFlow']));
    expect(tokens('Used Google Cloud Platform for training.')).toContain('Google');
  });
  it('invented tool in lowercase', () => {
    expect(tokens('deployed services with kubernetes and terraform')).toEqual(expect.arrayContaining(['kubernetes', 'terraform']));
  });
  it('wrong graduation year', () => {
    expect(tokens('Graduated in 2022 with a Bachelor of Science.')).toContain('2022');
    expect(tokens('Graduated in August 2022 from Lakeshore University.')).toContain('August 2022');
    expect(check('Graduated in 2023 with a Bachelor of Science.').ok).toBe(true);
  });
  it('invented years and dates', () => {
    expect(tokens('Joined Fabrikam Doors Inc. in 2017.')).toContain('2017');
    expect(tokens('Worked at Contoso Manufacturing from Jan 2024.')).toContain('Jan 2024');
  });
  it('invented counts with units', () => {
    expect(tokens('Managed 12 engineers across teams.')).toContain('12 engineers');
    expect(tokens('Served 10,000 users daily.')).toContain('10,000 users');
    expect(tokens('Processed 900 TB of data.')).toContain('900 TB');
    expect(check('Processed 500 TB of data.').ok).toBe(true);
  });
  it('vague scale claims', () => {
    expect(tokens('Doubled revenue and served millions of customers.')).toEqual(expect.arrayContaining(['doubled', 'millions']));
    expect(tokens('Over a decade of AI work.')).toContain('decade');
  });
  it('title inflation', () => {
    expect(tokens('Director of AI at Northwind Bank.').length).toBeGreaterThan(0);
    expect(tokens('Co-founder of an AI startup.')).toContain('Co-founder');
  });
  it('findings carry kind and context', () => {
    const r = check('Cut costs by 65% at Google.');
    const pct = r.unsupported.find((u) => u.token === '65%')!;
    expect(pct.kind).toBe('number');
    expect(pct.context).toContain('Cut costs');
    expect(r.unsupported.find((u) => u.token === 'Google')!.kind).toBe('entity');
    expect(r.ok).toBe(false);
  });
  it('compensation in profile.yml never supports achievement claims', () => {
    expect(tokens('Saved $180,000 annually.')).toContain('$180,000');
    expect(stripCompensation(PROFILE)).not.toContain('target_range');
    expect(stripCompensation(PROFILE)).toContain('narrative');
  });
});

describe('allowlist', () => {
  it('company and job title words are allowed as entities', () => {
    expect(tokens('I want to join Anthropic as a Research Engineer.')).toEqual(expect.arrayContaining(['Anthropic']));
    expect(tokens('I want to join Anthropic as a Research Engineer.', { company: 'Anthropic' })).toEqual([]);
    expect(check('Applying for the Staff Engineer role.', { jobTitle: 'Staff Engineer, Inference' }).ok).toBe(true);
    expect(tokens('Applying for the Staff Engineer role.')).toContain('Staff');
  });
  it('job posting words allow entities but never numbers, credentials or known tech tools', () => {
    const jd = 'Anthropic builds Claude and the Console. Requires 8+ years, a PhD, and Kubernetes.';
    expect(check('I admire how Anthropic builds the Console.', { jdText: jd, company: 'Anthropic' }).ok).toBe(true);
    expect(tokens('I admire how Anthropic builds the Console.', { jdText: jd })).toContain('Anthropic'); // lexicon names need the company option
    expect(tokens('I have 8+ years of experience.', { jdText: jd })).toContain('8+ years');
    expect(tokens('I hold a PhD.', { jdText: jd })).toContain('PhD');
    expect(tokens('I run Kubernetes clusters.', { jdText: jd })).toContain('Kubernetes');
  });
  it('months, weekdays and greetings are generic', () => {
    expect(check('Dear Hiring Manager, I am available Monday or in September. Sincerely, Jane Doe').ok).toBe(true);
  });
  it('explicit allow terms', () => {
    expect(check('Excited by Mythos.', { allow: ['Mythos'] }).ok).toBe(true);
  });
  it('kinds filter restricts what is reported', () => {
    const r = check('Built Kubernetes systems that cut cost 65%.', { kinds: ['number'] });
    expect(r.unsupported.map((u) => u.token)).toEqual(['65%']);
  });
});

describe('corpus', () => {
  it('uses profile + digest as sources too', () => {
    const c = buildFactCorpus({ cv: 'Python dev', profileYaml: 'narrative:\n  headline: Rustacean at Initech', digest: 'Shipped Foobar to 2,000 users.' });
    expect(factGuard('Shipped Foobar to 2,000 users at Initech.', c).ok).toBe(true);
    expect(factGuard('Shipped Foobar to 3,000 users.', c).ok).toBe(false);
  });
  it('contact details do not become supporting numbers', () => {
    const c = buildFactCorpus({ cv: 'Phone +1 (647) 555-0123, https://linkedin.com/in/jane-1234567, jane2020@example.com. Python dev.' });
    expect(factGuard('Improved things by 647%.', c).ok).toBe(false);
    expect(factGuard('Built things since 2020.', c).ok).toBe(false);
  });
});

describe('factGuard: first-person claims cannot borrow the posting', () => {
  const c = buildFactCorpus({ cv: 'Tools: Claude, Codex, Cursor. Built RAG pipelines in Python.' });
  const jdText = 'Acme builds Voice Agents, Dictation and a Speech Gateway. You will own the agent experience.';
  const o = { company: 'Acme', jobTitle: 'Software Engineer', jdText };

  it('flags an experience claim about the employer\'s own products', () => {
    const r = factGuard('I use Cursor daily, integrating Acme Dictation and Voice Agents into my projects.', c, o);
    expect(r.ok).toBe(false);
    expect(r.unsupported.map((f) => f.token).join(' ')).toMatch(/Dictation|Voice/);
  });

  it('still allows naming the employer\'s products when not claiming experience', () => {
    expect(factGuard('The chance to shape Acme Voice Agents and Dictation excites me.', c, o).ok).toBe(true);
  });

  it('allows an experience claim grounded in the CV', () => {
    expect(factGuard('I use Claude, Codex and Cursor daily.', c, o).ok).toBe(true);
  });

  it('the company name is not a free pass inside an experience claim, but is in aspiration', () => {
    expect(factGuard("I use Cursor daily, particularly for integrating Acme's APIs.", c, o).ok).toBe(false);
    expect(factGuard("I'm excited to build agents with Acme and use Acme's APIs.", c, o).ok).toBe(true);
  });
});
