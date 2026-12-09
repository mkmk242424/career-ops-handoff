// Parse cv.md into sections and bullets with stable ids, so a tailoring plan can reference
// bullets by id (code verifies the ids) instead of re-typing CV text.
//
// Ids: summary -> 'summary'; roles -> 'exp.{roleIdx}.{bulletIdx}'; projects -> 'proj.{i}.{j}';
// highlights -> 'hl.{i}'; certifications -> 'cert.{i}'. Indices are zero-based.

export interface CvBullet {
  id: string;
  text: string;
  /** 1-based line number in cv.md. */
  line: number;
}

export interface CvRole {
  index: number;
  org: string;
  location: string;
  title: string;
  dates: string;
  bullets: CvBullet[];
}

export interface CvSkillRow {
  label: string;
  items: string[];
  line: number;
}

export interface ParsedCv {
  name: string;
  headline: string;
  location: string;
  phone: string;
  email: string;
  linkedin: string;
  summary: { text: string; line: number };
  skills: CvSkillRow[];
  roles: CvRole[];
  projects: CvRole[];
  education: Array<{ school: string; location: string; degree: string; dates: string; line: number }>;
  certifications: CvBullet[];
  highlights: CvBullet[];
}

const bold = (s: string): string => s.replace(/^\*\*(.*)\*\*$/, '$1').trim();

/** Split on commas that are not inside parentheses. */
export function splitSkillItems(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function headerField(lines: string[], key: string): string {
  const re = new RegExp(`^\\*\\*${key}:\\*\\*\\s*(.*)$`, 'i');
  for (const l of lines) {
    const m = re.exec(l.trim());
    if (m) return m[1]!.trim();
  }
  return '';
}

export function parseCv(cvText: string): ParsedCv {
  const lines = cvText.replace(/\r\n/g, '\n').split('\n');
  const first = lines.findIndex((l) => l.startsWith('# '));
  const nameLine = first >= 0 ? lines[first]!.replace(/^#\s*/, '') : '';
  const name = nameLine.replace(/^CV\s*(--|-|–|—)\s*/i, '').trim();

  const sections: Array<{ title: string; start: number; end: number }> = [];
  lines.forEach((l, i) => {
    if (/^##\s+/.test(l)) {
      if (sections.length) sections[sections.length - 1]!.end = i;
      sections.push({ title: l.replace(/^##\s+/, '').trim(), start: i + 1, end: lines.length });
    }
  });
  const headerEnd = sections[0]?.start ?? lines.length;
  const header = lines.slice(0, headerEnd);

  const parsed: ParsedCv = {
    name,
    headline: headerField(header, 'Title'),
    location: headerField(header, 'Location'),
    phone: headerField(header, 'Phone'),
    email: headerField(header, 'Email'),
    linkedin: headerField(header, 'LinkedIn'),
    summary: { text: '', line: 0 },
    skills: [],
    roles: [],
    projects: [],
    education: [],
    certifications: [],
    highlights: [],
  };

  const parseRoles = (from: number, to: number, prefix: string): CvRole[] => {
    const roles: CvRole[] = [];
    let cur: CvRole | null = null;
    let stage: 'title' | 'dates' | 'bullets' = 'title';
    for (let i = from; i < to; i++) {
      const raw = lines[i]!;
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith('### ')) {
        const h = l.replace(/^###\s+/, '');
        const [org, ...rest] = h.split(/\s+--\s+/);
        cur = { index: roles.length, org: (org ?? h).trim(), location: rest.join(' -- ').trim(), title: '', dates: '', bullets: [] };
        roles.push(cur);
        stage = 'title';
        continue;
      }
      if (!cur) continue;
      if (/^[-*]\s+/.test(l)) {
        stage = 'bullets';
        cur.bullets.push({ id: `${prefix}.${cur.index}.${cur.bullets.length}`, text: l.replace(/^[-*]\s+/, '').trim(), line: i + 1 });
      } else if (stage === 'title' && /^\*\*.*\*\*$/.test(l)) {
        cur.title = bold(l);
        stage = 'dates';
      } else if (stage === 'dates' || stage === 'title') {
        cur.dates = l;
        stage = 'bullets';
      } else if (cur.bullets.length) {
        // wrapped continuation of the previous bullet
        const b = cur.bullets[cur.bullets.length - 1]!;
        b.text = `${b.text} ${l}`;
      }
    }
    return roles;
  };

  for (const s of sections) {
    const title = s.title.toLowerCase();
    if (/summary|profile/.test(title)) {
      const body = lines.slice(s.start, s.end).map((l) => l.trim()).filter(Boolean);
      const idx = lines.slice(s.start, s.end).findIndex((l) => l.trim());
      parsed.summary = { text: body.join(' '), line: idx >= 0 ? s.start + idx + 1 : 0 };
    } else if (/skill/.test(title)) {
      for (let i = s.start; i < s.end; i++) {
        const m = /^[-*]\s+\*\*(.+?):?\*\*:?\s*(.*)$/.exec(lines[i]!.trim());
        if (m) parsed.skills.push({ label: m[1]!.replace(/:$/, '').trim(), items: splitSkillItems(m[2]!), line: i + 1 });
      }
    } else if (/experience|employment|work history/.test(title)) {
      parsed.roles = parseRoles(s.start, s.end, 'exp');
    } else if (/project/.test(title)) {
      parsed.projects = parseRoles(s.start, s.end, 'proj');
    } else if (/education/.test(title)) {
      const edu = parseRoles(s.start, s.end, 'edu');
      for (const e of edu) parsed.education.push({ school: e.org, location: e.location, degree: e.title, dates: e.dates, line: 0 });
    } else if (/certif/.test(title)) {
      for (let i = s.start; i < s.end; i++) {
        const m = /^[-*]\s+(.*)$/.exec(lines[i]!.trim());
        if (m) parsed.certifications.push({ id: `cert.${parsed.certifications.length}`, text: m[1]!.trim(), line: i + 1 });
      }
    } else if (/highlight/.test(title)) {
      for (let i = s.start; i < s.end; i++) {
        const m = /^[-*]\s+(.*)$/.exec(lines[i]!.trim());
        if (m) parsed.highlights.push({ id: `hl.${parsed.highlights.length}`, text: m[1]!.trim(), line: i + 1 });
      }
    }
  }
  return parsed;
}

/** Every bullet in the CV keyed by id. */
export function bulletIndex(cv: ParsedCv): Map<string, CvBullet> {
  const m = new Map<string, CvBullet>();
  for (const r of [...cv.roles, ...cv.projects]) for (const b of r.bullets) m.set(b.id, b);
  for (const b of [...cv.highlights, ...cv.certifications]) m.set(b.id, b);
  return m;
}

/** Plain-text rendering with ids, used inside the tailoring prompt (byte-stable for a given cv.md). */
export function renderCvWithIds(cv: ParsedCv): string {
  const out: string[] = [];
  out.push(`NAME: ${cv.name}`, `HEADLINE: ${cv.headline}`, '', 'SUMMARY (current text):', cv.summary.text, '', 'SKILLS (category: items):');
  for (const s of cv.skills) out.push(`- ${s.label}: ${s.items.join('; ')}`);
  out.push('', 'EXPERIENCE (roles are newest first; keep this order):');
  for (const r of cv.roles) {
    out.push(`## ${r.org} | ${r.title} | ${r.dates}`);
    for (const b of r.bullets) out.push(`[${b.id}] ${b.text}`);
  }
  if (cv.projects.length) {
    out.push('', 'PROJECTS:');
    for (const r of cv.projects) {
      out.push(`## ${r.org} | ${r.title} | ${r.dates}`);
      for (const b of r.bullets) out.push(`[${b.id}] ${b.text}`);
    }
  }
  if (cv.highlights.length) {
    out.push('', 'HIGHLIGHTS (optional section):');
    for (const b of cv.highlights) out.push(`[${b.id}] ${b.text}`);
  }
  if (cv.certifications.length) {
    out.push('', 'CERTIFICATIONS:');
    for (const b of cv.certifications) out.push(`[${b.id}] ${b.text}`);
  }
  out.push('', 'EDUCATION:');
  for (const e of cv.education) out.push(`${e.school} | ${e.degree} | ${e.dates}`);
  return out.join('\n');
}
