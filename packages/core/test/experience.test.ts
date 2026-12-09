// Years-of-experience questions are answered by arithmetic over cv.md's role dates, never by a model, and the fact
// guard rejects a "N years" claim the dates cannot support. These fixtures use the real role dates and the Infotek
// labels that exposed the fabrication.
import { describe, expect, it } from 'vitest';
import {
  answerExperienceQuestion,
  buildFactCorpus,
  claimedYears,
  factGuard,
  monthsForSubject,
  parseCvExperience,
  parseExperienceQuestion,
  yearsForSubject,
  type Fact,
  type FormField,
} from '../src/index.ts';

const TODAY = new Date('2026-11-15T00:00:00Z');

const CV = `# CV -- Test Person

## Professional Summary

AI Software Engineer with 4+ years of experience building production applications powered by LLMs, RAG pipelines, and AI agents.

## Professional Experience

### Canadian Imperial Bank of Commerce – CIBC -- Toronto, ON
**AI Engineer, Contractor**
June 2026 – November 2026

- Developed predictive financial models using Python, SQL, Power BI and Azure for technology and finance leadership.
- Designed asset criticality scoring models across enterprise banking environments.

### Infin8 IT -- Remote
**Full Stack Software Engineer, AI Focused**
April 2026 – June 2026

- Developed a FastAPI backend with PostgreSQL, deployed serverlessly using AWS Lambda.

### Magna International – Formet Industries -- St Thomas, ON
**Software Developer / Project Lead (AI & Full-Stack)**
Aug 2025 – March 2026

- Built a production RAG AI chatbot using React, TypeScript, Python and PostgreSQL (PgVector).
- Designed and integrated LLM-powered classification features processing over 500 TB of data.

### Toronto Automatic Doors Inc. -- Vaughan, ON
**Software Developer (AI & Full-Stack)**
Dec 2024 – Aug 2025

- Integrated LLMs into internal tools to classify customer inquiries.
- Built Python-based microservices to replace legacy manual processes.

### RBC – Capital Markets -- Toronto, ON
**Data Analyst / ML Engineer, Contractor**
May 2023 – Nov 2024

- Built ETL pipelines and transformed large-scale financial data using Python and SQL.
- Automated model evaluation and reporting workflows using Python, R, and Power BI.

### All-In Athletics -- North York, ON
**Junior Full-Stack Developer**
Jan 2021 – Aug 2022

- Developed a full-stack website using React.js, HTML, CSS, C#/ASP.NET Core with Stripe API integration.
`;

const exp = parseCvExperience(CV, { today: TODAY });

const field = (label: string, type: FormField['type'] = 'text', options: Array<{ label: string; value: string }> = []): FormField => ({
  id: 'q',
  label,
  description: null,
  type,
  required: true,
  options,
  group: null,
});
const answer = (label: string, type: FormField['type'] = 'text', options: Array<{ label: string; value: string }> = [], facts: Fact[] = []) =>
  answerExperienceQuestion(field(label, type, options), CV, facts, { today: TODAY });

describe('parseCvExperience', () => {
  it('reads every role and its date range from cv.md', () => {
    expect(exp.roles.map((r) => r.company)).toEqual([
      'Canadian Imperial Bank of Commerce – CIBC',
      'Infin8 IT',
      'Magna International – Formet Industries',
      'Toronto Automatic Doors Inc.',
      'RBC – Capital Markets',
      'All-In Athletics',
    ]);
    expect(exp.roles[0]).toMatchObject({ title: 'AI Engineer, Contractor', startMonth: 2026 * 12 + 5, endMonth: 2026 * 12 + 10 });
    // a month shared by two roles counts once: 2021-01..2022-08 + 2023-05..2026-11 = 63
    expect(exp.months.size).toBe(63);
  });

  it('ignores roles without a parseable range and stops at the next section', () => {
    const e = parseCvExperience(`## Professional Experience\n\n### Acme -- Remote\n**Dev**\nSometime\n\n### Beta -- Remote\n**Dev**\nJan 2020 – Dec 2021\n\n## Education\n\n### School\n**BSc**\nSep 2015 – Jun 2019\n`, { today: TODAY });
    expect(e.roles.map((r) => r.company)).toEqual(['Beta']);
    expect(e.months.size).toBe(24);
  });
});

describe('years by subject (rounded down, from role dates only)', () => {
  it('counts the months of the roles that mention the skill', () => {
    // CIBC 6 + Magna 8 + Toronto Automatic Doors 9 + RBC 19, minus the Aug 2025 Magna/Toronto share: 41.
    expect(monthsForSubject(exp, 'Python')).toBe(41);
    expect(yearsForSubject(exp, 'Python')).toBe(3);
    expect(yearsForSubject(exp, 'Power BI')).toBe(2);
    expect(yearsForSubject(exp, null)).toBe(5); // all roles, each month once
  });

  it('counts a domain (a bank is financial-services experience)', () => {
    expect(monthsForSubject(exp, 'financial services')).toBe(25); // CIBC + RBC
    expect(yearsForSubject(exp, 'an enterprise financial services environment')).toBe(2);
  });

  it('is zero for a skill no role and no confirmed fact supports', () => {
    expect(yearsForSubject(exp, 'Pandas')).toBe(0);
    expect(yearsForSubject(exp, 'PySpark')).toBe(0);
    expect(yearsForSubject(exp, 'Databricks')).toBe(0);
  });

  it('a confirmed fact adds the employer it names', () => {
    const facts: Fact[] = [{ id: 'rust', skill: 'Rust', has: true, where: 'RBC', detail: '', confirmed: '' }];
    expect(yearsForSubject(exp, 'Rust', facts)).toBe(1); // RBC only: 19 months
    const denied: Fact[] = [{ id: 'rust', skill: 'Rust', has: false, where: 'RBC', detail: '', confirmed: '' }];
    expect(yearsForSubject(exp, 'Rust', denied)).toBe(0);
  });
});

describe('answerExperienceQuestion: the Infotek labels', () => {
  const labels: Array<[string, string]> = [
    ['How many years of work experience do you have with Python (Programming Language)?', '3'],
    ['How many years of hands-on experience do you have using PySpark for large-scale data processing', '0'],
    ['How many years of hands-on experience do you have using Pandas and NumPy for data manipulation and numerical analysis?', '0'],
    ['How many years of hands-on experience do you have working with Databricks', '0'],
    ['How many years of hands-on experience do you have developing Power BI dashboards and reports', '2'],
    ['How many years of experience do you have in an enterprise financial services environment', '2'],
  ];
  it.each(labels)('%s -> %s', (label, want) => {
    const a = answer(label);
    expect(a?.value).toBe(want);
    expect(a!.value).toMatch(/^\d+$/); // a numeric field gets a bare integer, never a sentence
    expect(a!.reason).toContain('rounded down');
  });

  it('answers a number input and a "how many" text input the same way', () => {
    const label = 'How many years of experience do you have with Python?';
    expect(answer(label, 'number')?.value).toBe('3');
    expect(answer(label, 'text')?.value).toBe('3');
  });

  it('answers a yes/no "N+ years" question truthfully', () => {
    expect(answer('Do you have 5+ years of experience with Python?', 'radio', [{ label: 'Yes', value: 'y' }, { label: 'No', value: 'n' }])?.value).toBe('No');
    expect(answer('Do you have 3+ years of experience with Python?', 'radio', [{ label: 'Yes', value: 'y' }, { label: 'No', value: 'n' }])?.value).toBe('Yes');
  });

  it('picks the band containing the years, never a higher one', () => {
    const options = [
      { label: '0-1 years', value: 'a' },
      { label: '2-3 years', value: 'b' },
      { label: '4+ years', value: 'c' },
    ];
    expect(answer('How many years of experience do you have in financial services?', 'select', options)?.value).toBe('2-3 years');
    expect(answer('How many years of experience do you have with Python?', 'select', options)?.value).toBe('2-3 years');
    expect(answer('How many years of experience do you have with Databricks?', 'select', options)?.value).toBe('0-1 years');
  });

  it('leaves tenure and non-experience questions alone', () => {
    expect(parseExperienceQuestion('How many years have you been with your current employer?')).toBeNull();
    expect(parseExperienceQuestion('How many years until you can start?')).toBeNull();
    // "years of age" is not a skill
    expect(parseExperienceQuestion('Are you at least 18 years of age?')).toBeNull();
    expect(answer('Are you at least 18 years of age?', 'select', [{ label: 'Yes', value: '1' }, { label: 'No', value: '0' }])).toBeNull();
    expect(answer('How many years have you been with your current employer?')).toBeNull();
    expect(answer('Why do you want this role?')).toBeNull();
  });
});

describe('fact guard: a year claim may not exceed the role dates', () => {
  const corpus = buildFactCorpus({
    cv: CV,
    digest: 'Draft lines used before: 1 year of experience with Databricks. 2+ years of experience in financial services. 3+ years of experience with Python. 4+ years of experience with Python.',
    facts: [],
  });
  const bad = (s: string) => factGuard(s, corpus).unsupported.map((f) => f.token);

  it('rejects the invented financial-services claim the model wrote (2 years of dates)', () => {
    expect(bad('I have 4+ years of experience in an enterprise financial services environment')).toContain('4+ years');
  });

  it('rejects an inflated Python claim (3 years of dates)', () => {
    expect(bad('I have 4 years of experience with Python')).toContain('4 years');
    expect(bad('I have 4+ years of experience with Python')).toContain('4+ years');
  });

  it('accepts a claim the dates support, including an overall one', () => {
    expect(factGuard('I have 2+ years of experience in financial services.', corpus).ok).toBe(true);
    expect(factGuard('I have 3 years of experience with Python.', corpus).ok).toBe(true);
    expect(factGuard('I have 4+ years of experience building production applications.', corpus).ok).toBe(true);
    expect(factGuard('AI engineer with 5+ years of experience.', corpus).ok).toBe(false); // 5+ is not in the corpus
  });

  it('a skill no role supports cannot be claimed at all', () => {
    expect(bad('I have 1 year of experience with Databricks')).toContain('1 year');
  });

  it('keeps the old check for corpora without role dates (a single bullet)', () => {
    const c = buildFactCorpus({ cv: 'I have 4 years of experience.' });
    expect(factGuard('4+ years of experience', c).ok).toBe(false);
    expect(factGuard('4 years of experience', c).ok).toBe(true);
  });

  it('reads the years a claim asserts', () => {
    expect(claimedYears('4+ years')).toBe(4);
    expect(claimedYears('3 year')).toBe(3);
    expect(claimedYears('Eight years')).toBe(8);
    expect(claimedYears('18 months')).toBeNull();
  });
});

describe('experience: a domain question is decided by the domain only', () => {
  it('a filler word ("services") or a payment bullet in an unrelated role does not count it', async () => {
    const { parseCvExperience, monthsForSubject } = await import('../src/lib/experience.ts');
    const cv = [
      '## Professional Experience',
      '### Big Bank -- Toronto, ON', '**Analyst**', 'Jan 2024 – Dec 2024', '- Built banking reports.',
      '### Gym Co -- Toronto, ON', '**Developer**', 'Jan 2021 – Dec 2022', '- Built member services portal with Stripe payment processing.',
    ].join('\n');
    expect(monthsForSubject(parseCvExperience(cv), 'enterprise financial services environment')).toBe(12);
  });
});

describe('monthsForSubject: stated years on a confirmed fact', () => {
  it('uses the fact years when the CV dates show less, never for a skill the fact does not name', async () => {
    const { parseCvExperience, yearsForSubject } = await import('../src/lib/experience.ts');
    const cv = '## Experience\n\n### Data Analyst — Big Bank\n**January 2024 – December 2024**\n- Built Python reports\n';
    const exp = parseCvExperience(cv, { today: new Date('2026-01-01') });
    const facts = [{ id: 'databricks', skill: 'Databricks', has: true, where: 'general', detail: '', confirmed: '', years: 4 }];
    expect(yearsForSubject(exp, 'Databricks / PySpark', facts)).toBe(4);
    expect(yearsForSubject(exp, 'Kubernetes', facts)).toBe(0);
    expect(yearsForSubject(exp, 'Databricks', [{ ...facts[0]!, has: false }])).toBe(0);
  });
});
