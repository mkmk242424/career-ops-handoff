// Deterministic years-of-experience arithmetic from cv.md role dates.
//
// A model must never answer "How many years of experience do you have with X?" (or a numeric "how many"
// variant). The only honest source is the candidate's own role dates: sum the months of the roles whose text
// mentions the skill (or its domain, e.g. a bank for "financial services"), count each calendar month once,
// and round DOWN. A skill that appears nowhere in cv.md or in the confirmed facts is zero years.
//
// The same arithmetic lets the fact guard reject "N years" / "N+ years" claims larger than the dates support.

import type { FormField } from '../apply.ts';
import type { Fact } from './facts.ts';

export interface CvExperienceRole {
  company: string;
  title: string;
  /** Absolute month index: year * 12 + (month - 1). */
  startMonth: number;
  /** Inclusive. */
  endMonth: number;
  /** Company + title + date line + bullets, lowercased for matching. */
  text: string;
  line: number;
}

export interface CvExperience {
  roles: CvExperienceRole[];
  /** Every calendar month covered by any role (a month shared by two roles counts once). */
  months: Set<number>;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const absMonth = (year: number, month: number): number => year * 12 + (month - 1);

const todayAbsMonth = (today: Date): number => absMonth(today.getUTCFullYear(), today.getUTCMonth() + 1);

/** One side of a date range: "June 2026", "2026-06", "06/2026", "2026", "Present". */
function parseDatePoint(raw: string, side: 'start' | 'end', today: Date): number | null {
  const t = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!t) return null;
  if (/^(present|current|currently|now|today|ongoing)$/.test(t)) return side === 'end' ? todayAbsMonth(today) : null;

  let m = /^([a-z]{3,9})\.?\s+((?:19|20)\d{2})$/.exec(t);
  if (m) {
    const mo = MONTHS[m[1]!];
    return mo ? absMonth(Number(m[2]), mo) : null;
  }
  m = /^((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])$/.exec(t);
  if (m) return absMonth(Number(m[1]), Number(m[2]));
  m = /^(0?[1-9]|1[0-2])[-/]((?:19|20)\d{2})$/.exec(t);
  if (m) return absMonth(Number(m[2]), Number(m[1]));
  m = /^((?:19|20)\d{2})$/.exec(t);
  if (m) return side === 'start' ? absMonth(Number(m[1]), 1) : absMonth(Number(m[1]), 12);
  return null;
}

const DATE_TOKEN = '(?:[A-Za-z]{3,9}\\.?\\s+(?:19|20)\\d{2}|(?:19|20)\\d{2}[-/](?:0?[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])[-/](?:19|20)\\d{2}|(?:19|20)\\d{2})';
const RANGE_RE = new RegExp(`(${DATE_TOKEN})\\s*(?:–|—|−|-|to)\\s*(${DATE_TOKEN}|present|current|currently|now|today|ongoing)`, 'i');

/** Parse cv.md's Professional Experience section into roles with absolute month ranges. */
export function parseCvExperience(cv: string, opts: { today?: Date } = {}): CvExperience {
  const today = opts.today ?? new Date();
  const lines = cv.replace(/\r\n/g, '\n').split('\n');
  const roles: CvExperienceRole[] = [];
  let inExperience = false;
  let current: CvExperienceRole | null = null;
  let seenDate = false;
  const body: string[] = [];

  const flush = (): void => {
    if (!current) return;
    current.text = [current.company, current.title, ...body].join(' ').toLowerCase().replace(/\s+/g, ' ');
    if (Number.isFinite(current.startMonth) && Number.isFinite(current.endMonth) && current.endMonth >= current.startMonth) roles.push(current);
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = raw.trim();
    if (/^##\s+/.test(line)) {
      flush();
      inExperience = /^##\s+.*\b(experience|employment|work history)\b/i.test(line);
      seenDate = false;
      continue;
    }
    if (!inExperience) continue;
    if (/^###\s+/.test(line)) {
      flush();
      const heading = line.replace(/^###\s+/, '');
      const company = heading.split(/\s+--\s+/)[0]!.trim();
      current = { company, title: '', startMonth: Number.NaN, endMonth: Number.NaN, text: '', line: i + 1 };
      seenDate = false;
      body.length = 0;
      continue;
    }
    if (!current) continue;
    if (!seenDate) {
      const range = RANGE_RE.exec(line);
      if (range) {
        const start = parseDatePoint(range[1]!, 'start', today);
        const end = parseDatePoint(range[2]!, 'end', today);
        if (start !== null && end !== null) {
          current.startMonth = start;
          current.endMonth = end;
          seenDate = true;
          continue;
        }
      }
      if (!current.title && /^\*\*.+\*\*$/.test(line)) {
        current.title = line.replace(/^\*\*(.*)\*\*$/, '$1').trim();
        continue;
      }
    }
    body.push(line);
  }
  flush();

  const months = new Set<number>();
  for (const r of roles) for (let m = r.startMonth; m <= r.endMonth; m++) months.add(m);
  return { roles, months };
}

// ── subject matching ─────────────────────────────────────────────────────────

/** Words that describe the question, not the skill, and must never match a role. */
const GENERIC = new Set(
  `
  a an the any some your our this that these those of in with using use used on as for to do does did you your have has possess been being
  work working works worked experience experiences expertise proficiency professional relevant industry hands hand on end to end
  developing develop development building build creating create designing design managing manage leading lead writing write deploying deploy
  implementing implement maintaining maintain supporting support delivering deliver architecting architect
  total overall combined direct directly related required preferred minimum least plus strong advanced demonstrated knowledge ability skills skill
  technologies technology tools tool environment environments role roles position positions field fields setting context space area domain background
  enterprise large scale data processing manipulation numerical analysis analytics software applications application production systems system products product solutions solution projects project teams team company organizations organization
  years year yrs months month mos how many much number count and or plus etc
  `
    .split(/\s+/)
    .filter(Boolean),
);

/** Domains where a role's employer/industry counts as experience in the subject. */
/** Industry domains are judged by the employer and title only: a "payment" bullet at a gym is not finance experience. */
const DOMAINS: Array<[RegExp, RegExp]> = [
  [
    /\b(financial services|financial|finance|banking|bank|capital markets|investment banking|investment|fintech|insurance|payments?|wealth|credit|trading|lending)\b/i,
    /\b(bank|banking|financial|finance|capital markets|investment|fintech|insurance|payment|wealth|credit|trading|lending)\b/i,
  ],
  [
    /\b(ai|artificial intelligence|machine learning|ml|llms?|genai|generative ai|rag|deep learning|nlp)\b/i,
    /\b(ai|artificial intelligence|machine learning|ml|llms?|genai|generative ai|rag|deep learning|nlp)\b/i,
  ],
  [/\b(cloud|cloud computing)\b/i, /\b(cloud|aws|azure|gcp|google cloud)\b/i],
  [/\b(web|frontend|front-end|front end)\b/i, /\b(react|angular|vue|html|css|frontend|front-end|front end)\b/i],
  [/\b(backend|back-end|back end)\b/i, /\b(backend|back-end|back end|api|server|fastapi|django|node)\b/i],
  [/\b(healthcare|health care)\b/i, /\b(healthcare|health care|hospital|clinic|medical)\b/i],
  [/\b(retail|e-commerce|ecommerce)\b/i, /\b(retail|e-commerce|ecommerce|shopify)\b/i],
];

/** DOMAINS entries that are industries (finance, healthcare, retail). */
const INDUSTRY_INDEXES = new Set([0, 5, 6]);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text: string, word: string): boolean => new RegExp(`(^|[^a-z0-9+#])${escapeRe(word)}([^a-z0-9+#]|$)`, 'i').test(text);

/** Significant lowercase words of a subject (drops generic filler and numbers). */
export function subjectWords(subject: string): string[] {
  return subject
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .split(/[^a-z0-9+#.]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ''))
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !GENERIC.has(w));
}

/** Does a role's own text (employer, title, bullets) support the subject? */
export function roleMatchesSubject(role: CvExperienceRole, subject: string): boolean {
  const s = subject.toLowerCase().trim();
  // The whole phrase first ("power bi"): a partial word match ("power") would credit the wrong roles.
  if (s.length >= 2 && role.text.includes(s)) return true;
  // A domain question ("financial services environment") is decided by the domain alone: a filler word such as
  // "services" in an unrelated role's bullet must never credit that role.
  const domains = DOMAINS.map((d, i) => [...d, i] as const).filter(([inSubject]) => inSubject.test(s));
  if (domains.length) {
    const employer = `${role.company} ${role.title}`;
    return domains.some(([, inRole, i]) => inRole.test(INDUSTRY_INDEXES.has(i) ? employer : role.text));
  }
  return subjectWords(subject).some((w) => hasWord(role.text, w));
}

/** Does a confirmed fact's skill name the subject? ("Power BI" in "Power BI dashboards"). */
function factMatchesSubject(subject: string, skill: string): boolean {
  const words = subjectWords(skill);
  return words.length > 0 && words.every((w) => hasWord(subject, w));
}

function unionMonths(roles: readonly CvExperienceRole[]): number {
  const months = new Set<number>();
  for (const r of roles) for (let m = r.startMonth; m <= r.endMonth; m++) months.add(m);
  return months.size;
}

/**
 * Months of experience for a subject, from role dates. Confirmed facts add the role they name (`where`), so a
 * skill the candidate confirmed in a gap interview but the CV bullets do not spell out still counts.
 * A subject that no role (and no fact) supports is 0 months.
 */
export function monthsForSubject(exp: CvExperience, subject: string, facts: readonly Fact[] = []): number {
  const matched = new Set<CvExperienceRole>();
  for (const r of exp.roles) if (roleMatchesSubject(r, subject)) matched.add(r);
  for (const f of facts) {
    if (!f.has || !factMatchesSubject(subject, f.skill)) continue;
    const where = f.where.trim().toLowerCase();
    if (!where || where === 'general') continue;
    for (const r of exp.roles) if (r.company.toLowerCase().includes(where) || where.includes(r.company.toLowerCase())) matched.add(r);
  }
  let months = unionMonths([...matched]);
  // A confirmed fact with stated years: the candidate's own number wins when the CV dates show less.
  for (const f of facts) if (f.has && f.years != null && factMatchesSubject(subject, f.skill)) months = Math.max(months, Math.round(f.years * 12));
  return months;
}

/** Years, rounded DOWN, for a subject; null subject = all professional experience. */
export function yearsForSubject(exp: CvExperience, subject: string | null, facts: readonly Fact[] = []): number {
  const months = subject ? monthsForSubject(exp, subject, facts) : exp.months.size;
  return Math.floor(months / 12);
}

// ── question parsing ────────────────────────────────────────────────────────

export interface ExperienceQuestion {
  /** count: "how many years" -> a number. boolean: "do you have 5+ years" -> Yes/No. */
  kind: 'count' | 'boolean';
  /** The skill / domain asked about; null = overall professional experience. */
  subject: string | null;
  /** For boolean questions: the number of years the question asks about. */
  atLeastYears: number | null;
}

const GERUND = '(?:developing|building|creating|designing|managing|leading|writing|deploying|implementing|maintaining|supporting|delivering|architecting|programming|coding)';

/**
 * The skill / domain after "experience in/with ...", "years of ... with ...", or "have developing ...".
 * The connector may sit a few words after "experience" ("experience do you have working with Databricks").
 */
export function experienceSubject(label: string): string | null {
  const l = label.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const patterns = [
    new RegExp(`\\b(?:experience|expertise|proficiency)\\b[^.;!?]{0,60}?\\b(?:with|in|using|on|as|for)\\s+(.+?)(?:[.;!?]|$)`, 'i'),
    new RegExp(`\\b(?:have|has|possess)\\s+(?:been\\s+)?${GERUND}\\s+(.+?)(?:[.;!?]|$)`, 'i'),
    new RegExp(`\\b(?:years?|yrs?)\\s+(?:of|with|in|using|on)\\s+(?!experience\\b)(.+?)(?:[.;!?]|$)`, 'i'),
  ];
  const filler = /^(?:hands?[- ]on\s+|work(?:ing)?\s+|professional\s+|relevant\s+|industry\s+|direct\s+|related\s+)*(?:experience|experiences|exp)\b\s*/i;
  for (const re of patterns) {
    const m = re.exec(l);
    if (!m) continue;
    let s = m[1]!
      .trim()
      .replace(filler, '')
      .replace(/^(?:an?|the|any|some|your|our)\s+/i, '')
      .replace(/\s+(?:for|to|in order to|so that|that)\s+.*$/i, '')
      .replace(/\b(?:environment|role|position|field|industry|setting|context|space|capacity|area|domain|background)\s*$/i, '')
      .trim();
    if (s.length >= 2) return s;
  }
  return null;
}

/** Parse a years-of-experience question. null = not such a question. */
export function parseExperienceQuestion(label: string): ExperienceQuestion | null {
  const l = label.replace(/\s+/g, ' ').trim();
  const lc = l.toLowerCase();
  if (!/\b(?:years?|yrs?)\b/i.test(lc)) return null;
  const subject = experienceSubject(l);
  // Only an experience question: "how many years have you been with your current employer" is tenure, not a skill,
  // and must not be answered from the skill roles.
  const experienceWord = /\b(?:experience|experiences|expertise|proficiency|proficient)\b/i.test(lc);
  const howMany = /\bhow many\s+(?:years?|yrs?)\b/i.test(lc) || /\bnumber of years\b/i.test(lc);
  // "N years of X" is only an experience question when the label also says experience: "Are you at least 18 years of
  // age?" is a yes/no age question, not "18 years of age" as a skill.
  if (!experienceWord && !(howMany && subject)) return null;
  const boolean = /^(do|does|have|has|are|is|did|will|would|can|could|should)\b/i.test(lc) && /\d/.test(lc);
  if (boolean) {
    const m = /(\d+(?:\.\d+)?)\s*\+?\s*(years?|yrs?|months?|mos?)\b/i.exec(l);
    if (!m) return null;
    const years = Number(m[1]) * (/^m/i.test(m[2]!) ? 1 / 12 : 1);
    return { kind: 'boolean', subject, atLeastYears: years };
  }
  return { kind: 'count', subject, atLeastYears: null };
}

// ── answer ──────────────────────────────────────────────────────────────────

export interface ExperienceAnswer {
  /** Raw value: a bare integer for counts, "Yes"/"No" for boolean questions, an option label for banded selects. */
  value: string;
  years: number;
  months: number;
  subject: string | null;
  citation: string;
  reason: string;
}

function yearBand(label: string): { lo: number; hi: number } | null {
  const t = label.toLowerCase();
  if (/\b(no|zero|none|less than (a|1) year)\b/.test(t)) return { lo: 0, hi: 0 };
  const nums = [...t.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  if (nums.length >= 2) return { lo: Math.min(nums[0]!, nums[1]!), hi: Math.max(nums[0]!, nums[1]!) };
  if (nums.length === 1) {
    const n = nums[0]!;
    if (/(\+|or (more|above)|and (up|above)|over|plus|more than)/.test(t)) return { lo: n, hi: Infinity };
    if (/(under|below|less than|up to|at most)/.test(t)) return { lo: 0, hi: n };
    return { lo: n, hi: n };
  }
  return null;
}

/** The band option that contains `years`; never one that claims more than the dates support. */
export function pickYearsOption(options: ReadonlyArray<{ label: string; value: string }>, years: number): { label: string; value: string } | null {
  let best: { o: { label: string; value: string }; lo: number } | null = null;
  let lowest: { o: { label: string; value: string }; lo: number } | null = null;
  for (const o of options) {
    const b = yearBand(o.label);
    if (!b) continue;
    if (!lowest || b.lo < lowest.lo) lowest = { o, lo: b.lo };
    // The highest band whose floor the candidate reaches: an open-ended "5+ years" when they have 5, a lower band
    // rather than a higher one when the options do not line up (understating is honest, overstating is not).
    if (years >= b.lo && (!best || b.lo > best.lo)) best = { o, lo: b.lo };
  }
  return (best ?? lowest)?.o ?? null;
}

/**
 * Deterministic answer for a years-of-experience field. Never calls a model. Numeric / "how many" fields get a
 * bare integer; Yes/No fields get the truthful comparison; banded selects get the band containing the years.
 */
export function answerExperienceQuestion(
  field: Pick<FormField, 'label' | 'type' | 'options'>,
  cv: string,
  facts: readonly Fact[] = [],
  opts: { today?: Date } = {},
): ExperienceAnswer | null {
  const q = parseExperienceQuestion(field.label ?? '');
  if (!q) return null;
  const exp = parseCvExperience(cv, opts);
  const months = q.subject ? monthsForSubject(exp, q.subject, facts) : exp.months.size;
  const years = Math.floor(months / 12);
  const citation = q.subject ? `cv.md role dates (${q.subject})` : 'cv.md role dates (all roles)';
  const why = q.subject
    ? `${q.subject}: ${months} month(s) across the cv.md roles that mention it -> ${years} year(s), rounded down`
    : `${months} month(s) across all cv.md roles -> ${years} year(s), rounded down`;

  if (q.kind === 'boolean') {
    const ok = years >= (q.atLeastYears ?? 0);
    const raw = field.type === 'checkbox' ? (ok ? 'true' : 'false') : ok ? 'Yes' : 'No';
    return { value: raw, years, months, subject: q.subject, citation, reason: `asked for ${q.atLeastYears} year(s); ${why}` };
  }

  if ((field.type === 'select' || field.type === 'radio') && field.options.length > 0) {
    const o = pickYearsOption(field.options, years);
    if (o) return { value: o.label, years, months, subject: q.subject, citation, reason: `band containing ${years} year(s); ${why}` };
    return null;
  }
  return { value: String(years), years, months, subject: q.subject, citation, reason: why };
}

// ── fact guard support ──────────────────────────────────────────────────────

/** The sentence around a claim, used to find the skill / domain a "N years" claim is about. */
function sentenceAround(text: string, index: number): string {
  let start = Math.max(0, index);
  while (start > 0 && !/[.!?\n]/.test(text[start - 1]!)) start--;
  let end = Math.max(0, index);
  while (end < text.length && !/[.!?\n]/.test(text[end]!)) end++;
  return text.slice(start, end);
}

/** The subject of a "N years" claim in generated text, or null when it is about overall experience. */
export function claimSubject(text: string, index: number): string | null {
  return experienceSubject(sentenceAround(text, index));
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};

/** Months a "N years" claim asserts, or null when the token is not a year duration. */
export function claimedYears(token: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)$/i.exec(token.trim());
  if (m) return Number(m[1]);
  const w = /^([a-z]+)\+?[- ](?:years?|yrs?)$/i.exec(token.trim());
  const n = w ? WORD_NUMBERS[w[1]!.toLowerCase()] : undefined;
  return n ?? null;
}
