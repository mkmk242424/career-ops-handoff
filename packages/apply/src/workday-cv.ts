// Structured work-experience / education from cv.md, for Workday's repeated "My Experience" sections.
// Pure. The adapter uses it to decide how many entries to add and what to probe with; the resolver uses it to give
// every `s<step>:exp<N>.<key>` / `s<step>:edu<N>.<key>` field its value. Nothing is invented: a key the CV does not
// support yields null.

export const WORKDAY_MAX_EXPERIENCE = 5;
export const WORKDAY_MAX_EDUCATION = 2;

export interface CvJob {
  title: string;
  company: string;
  location: string;
  /** [month 1-12, year] */
  from: [number, number] | null;
  to: [number, number] | null;
  current: boolean;
  description: string;
  line: number;
}

export interface CvEducation {
  school: string;
  location: string;
  degree: string;
  field: string;
  fromYear: number | null;
  toYear: number | null;
  line: number;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (s: string): number | null => {
  const i = MONTHS.indexOf(s.slice(0, 3).toLowerCase());
  return i < 0 ? null : i + 1;
};

const RANGE = /^([A-Za-z]+)?\s*(\d{4})\s*[–—-]+\s*(?:(present|current|now)|([A-Za-z]+)?\s*(\d{4}))\s*$/i;

function parseRange(line: string): { from: [number, number] | null; to: [number, number] | null; current: boolean; fromYear: number; toYear: number | null } | null {
  const m = RANGE.exec(line.trim());
  if (!m) return null;
  const fromYear = Number(m[2]);
  const fromMonth = m[1] ? monthOf(m[1]) : null;
  const current = m[3] !== undefined;
  const toYear = m[5] ? Number(m[5]) : null;
  const toMonth = m[4] ? monthOf(m[4]) : null;
  return {
    from: fromMonth ? [fromMonth, fromYear] : null,
    to: !current && toMonth && toYear ? [toMonth, toYear] : null,
    current,
    fromYear,
    toYear,
  };
}

const bold = (s: string): string => s.replace(/^\*\*(.*)\*\*$/, '$1').trim();

interface Section {
  title: string;
  lines: Array<{ text: string; line: number }>;
}

function sections(cv: string): Section[] {
  const out: Section[] = [];
  let cur: Section | null = null;
  cv.replace(/\r\n/g, '\n').split('\n').forEach((text, i) => {
    if (/^##\s+/.test(text) && !/^###/.test(text)) {
      cur = { title: text.replace(/^##\s+/, '').trim(), lines: [] };
      out.push(cur);
    } else if (cur) cur.lines.push({ text, line: i + 1 });
  });
  return out;
}

function entries(sec: Section): Array<{ head: string; line: number; body: Array<{ text: string; line: number }> }> {
  const out: Array<{ head: string; line: number; body: Array<{ text: string; line: number }> }> = [];
  for (const l of sec.lines) {
    const h = /^###\s+(.+)$/.exec(l.text);
    if (h) out.push({ head: h[1]!.trim(), line: l.line, body: [] });
    else if (out.length > 0) out[out.length - 1]!.body.push(l);
  }
  return out;
}

export function parseCvJobs(cv: string): CvJob[] {
  const sec = sections(cv).find((s) => /^(professional\s+|work\s+)*experience/i.test(s.title));
  if (!sec) return [];
  const jobs: CvJob[] = [];
  for (const e of entries(sec)) {
    const [company, location] = e.head.split(/\s+--\s+/).map((x) => x.trim());
    const titleLine = e.body.find((b) => /^\*\*.+\*\*$/.test(b.text.trim()));
    const dateLine = e.body.find((b) => parseRange(b.text) !== null);
    if (!company || !titleLine || !dateLine) continue;
    const r = parseRange(dateLine.text)!;
    const bullets = e.body.filter((b) => /^\s*[-*]\s+/.test(b.text)).map((b) => `- ${b.text.replace(/^\s*[-*]\s+/, '').trim()}`);
    jobs.push({
      title: bold(titleLine.text.trim()),
      company,
      location: location ?? '',
      from: r.from,
      to: r.to,
      current: r.current,
      description: bullets.join('\n').slice(0, 1800),
      line: e.line,
    });
  }
  return jobs;
}

export function parseCvEducation(cv: string): CvEducation[] {
  const sec = sections(cv).find((s) => /^education/i.test(s.title));
  if (!sec) return [];
  const out: CvEducation[] = [];
  for (const e of entries(sec)) {
    const [school, location] = e.head.split(/\s+--\s+/).map((x) => x.trim());
    const titleLine = e.body.find((b) => /^\*\*.+\*\*$/.test(b.text.trim()));
    const dateLine = e.body.find((b) => parseRange(b.text) !== null);
    if (!school || !titleLine) continue;
    const main = bold(titleLine.text.trim()).split('|')[0]!.trim();
    const [degree, ...rest] = main.split(',');
    const r = dateLine ? parseRange(dateLine.text) : null;
    out.push({
      school,
      location: location ?? '',
      degree: (degree ?? main).trim(),
      field: rest.join(',').trim(),
      fromYear: r?.fromYear ?? null,
      toYear: r ? (r.toYear ?? null) : null,
      line: e.line,
    });
  }
  return out;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const my = (d: [number, number] | null): string | null => (d ? `${pad(d[0])}/${d[1]}` : null);

/** `s2:exp1.title` -> { kind:'exp', n:1, key:'title' } (1-based). */
export function parseStructuredId(id: string): { kind: 'exp' | 'edu'; n: number; key: string } | null {
  const m = /^s\d+:(exp|edu)(\d+)\.([a-z]+)$/.exec(id);
  return m ? { kind: m[1] as 'exp' | 'edu', n: Number(m[2]), key: m[3]! } : null;
}

/** Value (and citation) for one structured field id from cv.md; null = the CV does not say. */
export function cvStructuredValue(cv: string, id: string): { value: string; citation: string } | null {
  const p = parseStructuredId(id);
  if (!p) return null;
  if (p.kind === 'exp') {
    const j = parseCvJobs(cv)[p.n - 1];
    if (!j || p.n > WORKDAY_MAX_EXPERIENCE) return null;
    const cite = `cv.md:L${j.line}`;
    const v: Record<string, string | null> = {
      title: j.title,
      company: j.company,
      location: j.location || null,
      current: j.current ? 'true' : 'false',
      from: my(j.from),
      to: j.current ? null : my(j.to),
      desc: j.description || null,
    };
    const value = v[p.key];
    return value ? { value, citation: cite } : null;
  }
  const e = parseCvEducation(cv)[p.n - 1];
  if (!e || p.n > WORKDAY_MAX_EDUCATION) return null;
  const v: Record<string, string | null> = {
    school: e.school,
    degree: e.degree,
    field: e.field || null,
    from: e.fromYear ? String(e.fromYear) : null,
    to: e.toYear ? String(e.toYear) : null,
  };
  const value = v[p.key];
  return value ? { value, citation: `cv.md:L${e.line}` } : null;
}

/** Map a CV degree ("Bachelor of Science") onto a form's degree options. null = no safe match. */
export function degreeOption<T extends { label: string }>(degree: string, options: T[]): T | null {
  const d = degree.toLowerCase();
  const family = /bachelor|b\.?sc|b\.?a\b|undergraduate/.test(d)
    ? /bachelor|undergraduate/
    : /master|m\.?sc|m\.?a\b|mba/.test(d)
      ? /master|mba/
      : /ph\.?d|doctor/.test(d)
        ? /doctor|ph\.?d/
        : /diploma/.test(d)
          ? /diploma/
          : /associate/.test(d)
            ? /associate/
            : null;
  if (!family) return null;
  const hits = options.filter((o) => family.test(o.label.toLowerCase()));
  return hits.length === 1 ? hits[0]! : (hits.find((o) => /^bachelor'?s? degree$|^master'?s? degree$/i.test(o.label.trim())) ?? hits[0] ?? null);
}
