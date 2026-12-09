// Deterministic answers for application questions, driven by config/application-answers.yml (user layer).
// Pure: no I/O besides loadAnswers(). Never invents facts: experience/skill facts come only from cv.md,
// everything else from the user's own answers file. Returns null when it has no grounded answer, so the
// caller can fall back to the LLM "decide" prompt.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { FormField } from '@career-ops/core';
import { answerExperienceQuestion, type Fact } from '@career-ops/core';
import { countriesIn, mapToOption, normalizeKey } from './resolve.ts';
import { locationParts, placeOption } from './location.ts';
import type { Classification } from './classify.ts';

const Str = (d: string) => z.string().default(d);

export const AnswersFile = z
  .object({
    work_authorization: z
      .object({
        canada_authorized: Str('Yes'),
        canada_requires_sponsorship: Str('No'),
        us_authorized: Str('No'),
        us_requires_sponsorship: Str('Yes'),
        other_countries_authorized: Str('No'),
      })
      .prefault({}),
    location: z
      .object({
        current_location: Str(''),
        willing_to_relocate: Str('No'),
        gta_cities: z.array(z.string()).default([]),
        in_office_gta: Str('Yes'),
        in_office_elsewhere_canada: Str('Yes'),
        in_office_us: Str('Yes'),
        remote_preference: Str(''),
      })
      .prefault({}),
    availability: z
      .object({ start_date: Str('Two weeks after an offer is accepted'), notice_period: Str('2 weeks'), timeline_or_deadlines: Str('No hard deadlines') })
      .prefault({}),
    compensation: z
      .object({ currency: Str('CAD'), expected_range: Str(''), expected_single_number: z.number().nullable().default(null), minimum: z.number().nullable().default(null) })
      .prefault({}),
    history: z
      .object({
        previously_applied_or_interviewed_here: Str('No'),
        previously_employed_here: Str('No'),
        related_to_employee: Str('No'),
        referred_by_employee: Str('No'),
      })
      .prefault({}),
    legal: z
      .object({
        accept_required_acknowledgements: Str('Yes'),
        criminal_conviction: Str('No'),
        non_compete_or_restrictive_agreement: Str('No'),
        over_18: Str('Yes'),
        security_clearance: Str('No'),
      })
      .prefault({}),
    demographics: z.object({ answer: Str('Decline to self-identify') }).prefault({}),
    skills_policy: z.object({ missing_skill_answer: Str('No') }).prefault({}),
    free_text: z.object({ tone: Str('') }).prefault({}),
    /** The user's own answers to specific questions: `match` is a case-insensitive regex on the question label. Checked first. */
    custom: z.array(z.object({ match: z.string().min(1), answer: z.string().min(1) })).default([]),
  })
  .loose();
export type AnswersFile = z.infer<typeof AnswersFile>;

export function parseAnswers(yamlText: string): AnswersFile {
  return AnswersFile.parse(parseYaml(yamlText) ?? {});
}

/** null when the file does not exist; throws when it exists but is invalid. */
export function loadAnswers(rootDir: string): AnswersFile | null {
  const p = join(rootDir, 'config', 'application-answers.yml');
  return existsSync(p) ? parseAnswers(readFileSync(p, 'utf-8')) : null;
}

export interface JobContext {
  country: string | null; // ISO-2, e.g. 'CA' / 'US'
  locations: string[];
  remotePolicy: string; // remote | hybrid | onsite | unknown
  /** job.sourceId prefix, e.g. 'greenhouse', 'jsearch', 'linkedin'. */
  sourceKind: string | null;
  company: string;
  title: string;
}

export interface AnswerContext {
  answers: AnswersFile;
  job: JobContext;
  cvText?: string;
  /** Confirmed gap-interview facts (data/facts.yml): a confirmed skill counts toward its employer's months. */
  facts?: readonly Fact[];
  /** Injected for tests. */
  today?: Date;
}

export interface AnswerDecision {
  /** Final value for the field (option value for selects, 'true'/'false' for checkboxes). null + policy_skip = leave empty. */
  value: string | null;
  source: 'answers_file' | 'cv' | 'policy_skip';
  citation: string;
  reason: string;
}

// ── helpers ─────────────────────────────────────────────────────────────────

type Option = { label: string; value: string };

const strip = (s: string): string => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const nk = normalizeKey;
const isYes = (s: string): boolean => /^\s*(yes|true|y)\b/i.test(s);
const isNo = (s: string): boolean => /^\s*(no|false|n)\b/i.test(s);

/** Map an answer onto options, with Yes/No tolerance for sentence-style options ("I am authorized"). */
export function pickOption(answer: string, options: Option[]): Option | null {
  const m = mapToOption(answer, options);
  if (m) return m;
  const yes = isYes(answer);
  const no = isNo(answer);
  if (!yes && !no) return null;
  const cands = options.filter((o) => {
    const l = nk(o.label);
    if (yes) return /^(yes|i (am|will|can|have|agree|consent|acknowledge|accept|confirm|understand|do)|agree|accept|acknowledge|consent|confirmed?)\b/.test(l) && !/\b(not|don t|cannot|never)\b/.test(l);
    return /^(no|i (am not|do not|don t|will not|cannot|have not|am unable))\b/.test(l);
  });
  return cands[0] ?? null;
}

const DECLINE_OPT = /\b(decline|prefer not|do not wish|don t wish|do not want to|don t want to|choose not|not (wish )?to (answer|disclose|say|identify)|rather not|no answer)\b/;
const NEUTRAL_OPT = /\b(other|not applicable|n a|none|unknown|don t know|not sure|no preference)\b/;

function finish(field: FormField, raw: string, source: AnswerDecision['source'], citation: string, reason: string): AnswerDecision | null {
  if (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect') {
    const opt = pickOption(raw, field.options);
    return opt ? { value: opt.value, source, citation, reason } : null;
  }
  if (field.type === 'checkbox') return { value: isYes(raw) ? 'true' : 'false', source, citation, reason };
  return { value: raw, source, citation, reason };
}

const skip = (citation: string, reason: string): AnswerDecision => ({ value: null, source: 'policy_skip', citation, reason });

// ── places ──────────────────────────────────────────────────────────────────

const CANADA_PLACES = /\b(canada|canadian|ontario|toronto|vancouver|montreal|montr[ée]al|calgary|ottawa|edmonton|winnipeg|quebec|qu[ée]bec|british columbia|alberta|waterloo|kitchener|halifax)\b|,\s*(on|bc|ab|qc|mb|ns|nb|sk)\b/i;
const US_PLACES =
  /\b(united states|usa|u\.s\.a?\.?|new york|nyc|san francisco|sf bay|bay area|seattle|austin|boston|chicago|los angeles|denver|atlanta|washington,? d\.?c|san jose|palo alto|mountain view|menlo park|brooklyn|miami|dallas|houston|portland|san diego|california|texas|massachusetts)\b|,\s*(ca|ny|wa|tx|ma|il|co|ga|fl|dc|va|nj|or|az|nc|pa)\b/i;

function inGta(text: string, gta: string[]): boolean {
  const t = text.toLowerCase();
  return gta.some((c) => new RegExp(`\\b${c.toLowerCase()}\\b`).test(t));
}

function placeCountry(text: string, gta: string[]): 'CA' | 'US' | null {
  if (inGta(text, gta) || CANADA_PLACES.test(text)) return 'CA';
  if (US_PLACES.test(text) || /(?<![A-Za-z.])US(?![A-Za-z])/.test(text)) return 'US';
  return null;
}

function jobPlace(job: JobContext, gta: string[]): { country: 'CA' | 'US' | 'OTHER' | null; gta: boolean } {
  const joined = job.locations.join(' | ');
  if (inGta(joined, gta)) return { country: 'CA', gta: true };
  const c = (job.country ?? '').toUpperCase();
  if (c === 'CA') return { country: 'CA', gta: false };
  if (c === 'US') return { country: 'US', gta: false };
  const fromText = placeCountry(joined, gta);
  if (fromText) return { country: fromText, gta: false };
  return { country: c ? 'OTHER' : null, gta: false };
}

// ── CV helpers ──────────────────────────────────────────────────────────────

/** Most recent employer + title from the first "###" entry under the experience heading. */
export function currentEmployerFromCv(cv: string): { company: string; title: string | null; line: number } | null {
  const lines = cv.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^##\s+(professional\s+)?(work\s+)?experience/i.test(l));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]!)) return null;
    const m = /^###\s+(.+)$/.exec(lines[i]!);
    if (!m) continue;
    const company = m[1]!.split(/\s+--\s+/)[0]!.trim();
    const t = /^\*\*(.+?)\*\*/.exec(lines[i + 1] ?? '');
    const title = t ? t[1]!.split(/,\s*(contractor|contract)\b/i)[0]!.trim() : null;
    return company ? { company, title, line: i + 1 } : null;
  }
  return null;
}

const SPOKEN = ['English', 'French', 'Spanish', 'German', 'Italian', 'Portuguese', 'Mandarin', 'Cantonese', 'Chinese', 'Japanese', 'Korean', 'Arabic', 'Armenian', 'Hindi', 'Russian', 'Dutch', 'Polish', 'Turkish', 'Persian', 'Farsi', 'Urdu', 'Punjabi', 'Tagalog', 'Vietnamese'];

/** Spoken languages the CV explicitly states (fluent/native/bilingual/... on the same line). */
/** First entry of cv.md's Education section: "### School -- City" then "**Degree, Discipline | ...**". */
export function educationFromCv(cv: string): { school: string; degree: string; line: number } | null {
  const lines = cv.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+education\b/i.test(l.trim()));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]!); i++) {
    const h = /^###\s+(.+?)(?:\s+(?:--|—|–|\|)\s+.*)?$/.exec(lines[i]!.trim());
    if (!h) continue;
    const next = lines.slice(i + 1, i + 4).find((l) => l.trim() !== '') ?? '';
    const degree = next.replace(/\*+/g, '').split(/[|,]/)[0]!.trim();
    return { school: h[1]!.trim(), degree, line: i + 1 };
  }
  return null;
}

export function cvSpokenLanguages(cv: string): string[] {
  const out = new Set<string>();
  for (const line of cv.split('\n')) {
    if (!/\b(fluent|native|bilingual|spoken|conversational|professional proficiency)\b/i.test(line)) continue;
    for (const l of SPOKEN) if (new RegExp(`\\b${l}\\b`, 'i').test(line)) out.add(l);
  }
  return [...out];
}

// ── salary option bands ─────────────────────────────────────────────────────

function bandOf(label: string): { lo: number; hi: number } | null {
  const nums = [...label.matchAll(/(\d[\d,.]*)\s*(k)?/gi)]
    .map((m) => Number(m[1]!.replace(/,/g, '')) * (m[2] ? 1000 : 1))
    .filter((n) => Number.isFinite(n) && n >= 1000);
  if (nums.length >= 2) return { lo: Math.min(nums[0]!, nums[1]!), hi: Math.max(nums[0]!, nums[1]!) };
  if (nums.length === 1) {
    if (/(\+|and (up|above)|or (more|above)|over|plus)/i.test(label)) return { lo: nums[0]!, hi: Infinity };
    if (/(under|below|less than|up to)/i.test(label)) return { lo: 0, hi: nums[0]! };
    return { lo: nums[0]!, hi: nums[0]! };
  }
  return null;
}

function pickSalaryOption(options: Option[], target: number): Option | null {
  let best: { o: Option; d: number } | null = null;
  for (const o of options) {
    const b = bandOf(o.label);
    if (!b) continue;
    const d = target >= b.lo && target <= b.hi ? 0 : Math.min(Math.abs(target - b.lo), Math.abs(target - (Number.isFinite(b.hi) ? b.hi : b.lo)));
    if (!best || d < best.d) best = { o, d };
  }
  return best?.o ?? null;
}

/** Candidate "how did you hear" answers for a job's source, best first. */
export function howHeardCandidates(kind: string | null): string[] {
  switch ((kind ?? '').toLowerCase()) {
    case 'linkedin': return ['LinkedIn'];
    case 'indeed': return ['Indeed'];
    case 'ziprecruiter': return ['ZipRecruiter'];
    case 'google': return ['Google Jobs', 'Google', 'Job board'];
    default: return ['Company website', 'Careers page', 'Company careers page', 'Website'];
  }
}

// ── main ────────────────────────────────────────────────────────────────────

const RE = {
  criminal: /\b(convicted|conviction|criminal|felony|misdemeanou?r|pleaded guilty)\b/,
  // "Are you subject to any employment agreements and/or post-employment restrictions?" is a fact question (No),
  // not an acknowledgement to accept.
  nonCompete: /\b(non[- ]?compete|non[- ]?solicit\w*|restrictive (covenant|agreement)s?|bound by (any|an) (agreement|obligation)s?|post[- ]?employment (restriction|obligation|covenant)s?|subject to (any|an) (employment )?(agreement|restriction|obligation|covenant)s?)\b/,
  over18: /\b(18 years|eighteen|legal age|at least 18|over (the age of )?18|age of majority|18 or older|18\+)\b/,
  clearance: /\bclearance\b/,
  sponsor: /\b(sponsor\w*|visa|work permit|h-?1b|tn status)\b/,
  auth: /\b(authori[sz]ed|authori[sz]ation|legally (entitled|eligible|able|permitted|allowed)|legal(ly)? right|right to work|eligible to work|work eligibility|permitted to work|entitled to work)\b/,
  citizen: /\bcitizen(ship)?\b/,
  relocate: /\brelocat\w*|\bmove to\b/,
  office: /\b(in[- ]person|on[- ]?site|in[- ]office|office|hybrid|commut\w*|work(?:ing)? (?:from|in|out of) (?:the |a |our |an )?(?!home)[a-z])/,
  remote: /\b(remote(ly)?|work(ing)? from home|distributed)\b/,
  hear: /\b(how did you (hear|find|learn)|where did you (hear|find|learn|see)|how you heard|source of (application|referral)|referral source|how were you referred)\b/,
  everHere: /\b(ever|previously|before|prior|past|formerly)\b/,
  appliedHere: /\b(appl(y|ied|ication)|interview(ed|s)?)\b/,
  employedHere: /\b(employ(ed|ee)|work(ed|ing)? (at|for)|former employee|currently work)\b/,
  related: /\b(related to|relative|family member|spouse)\b/,
  referred: /\b(referred by|referral|employee referral|know anyone|do you know (any|someone))\b/,
  deadlines: /\b(deadlines?|timeline considerations?|time[- ]?sensitive|competing offers?|other offers?|interviewing elsewhere)\b/,
  notice: /\bnotice\b/,
  start: /\b(start date|earliest\b.*\b(start|join|begin)|when\b.*\b(start|join|begin)|available to start|date available|availability|available from|how soon|start working|able to start)\b/,
  salary: /\b(salary|salaries|compensation|remuneration|pay expectations?|expected pay|desired pay|ctc|expected (base|total)|base (pay|salary))\b/,
  ack: /\b(arbitrat\w*|agree(ment)?s?|acknowledg\w*|i consent|consent to|consent for|do you consent|privacy (policy|notice|statement)|terms (of|and)|ai policy|policy for application|ai use|use of ai|certify|attest|notetaker|note[- ]?taking|recording|recorded|read and (understand|agree|acknowledge)|true and (accurate|correct)|background check|gdpr|i confirm|i understand|i declare|declaration|consent)\b/,
  curCompany: /^(current|present|most recent|latest) (company|employer|organi[sz]ation)\b|^(company|employer) name$/,
  curTitle: /^(current|present|most recent|latest) (job )?(title|role|position)\b/,
  language: /\b(fluent|fluency|speak|spoken|languages?)\b/,
  whereQ: /\b((current|your|primary|preferred|main|home) (main |work |primary )?(location|city|residence)|location (of|for) your (contract|employment|work)|where (are|do) you (currently )?(located|based|live|reside)|where (will|would) you (be )?(work|located|based)\w*|in which (city|country|province|state) (are|do) you)\b/,
  optionalFree:/\b(anything else|additional (information|comments?|details)|personal preferences?|other comments?|comments?|is there anything|tell us anything)\b/,
};

export function answerFromFile(field: FormField, cls: Classification, ctx: AnswerContext): AnswerDecision | null {
  const A = ctx.answers;
  const label = strip(field.label ?? '');
  const desc = strip(field.description ?? '');
  const lab = label.toLowerCase();
  const text = `${lab} ${desc.toLowerCase()}`;
  const gta = A.location.gta_cities;
  const cite = (k: string) => `application-answers.yml:${k}`;
  const ans = (raw: string, key: string, reason: string) => finish(field, raw, 'answers_file', cite(key), reason);
  const wc = lab.split(/\s+/).filter(Boolean).length;
  const isQuestion = /\?|^(are|do|will|would|can|could|have|is|did)\b/.test(lab);
  // A rule triggered only by the DESCRIPTION needs a yes/no-shaped label: "What would be your preferred location?" is never a Yes.
  const descQ = /^(are|do|does|will|would you be|can|could|have|has|is|did|should)\b/.test(lab);

  // 0. the user's own answers to specific questions win over every rule below
  for (const [i, c] of A.custom.entries()) {
    let re: RegExp;
    try { re = new RegExp(c.match, 'i'); } catch { continue; }
    if (re.test(label)) {
      const d = ans(c.answer.trim(), `custom[${i}]`, `your saved answer for questions matching /${c.match}/`);
      if (d) return d;
    }
  }

  // 0b. "How many years of experience ..." is arithmetic over cv.md's role dates, never a model's guess:
  //     months of the roles that mention the skill (or its domain), rounded down; 0 when no role supports it.
  if (ctx.cvText) {
    const e = answerExperienceQuestion(field, ctx.cvText, ctx.facts ?? [], { today: ctx.today });
    if (e) {
      const d = finish(field, e.value, 'cv', e.citation, e.reason);
      if (d) return d;
    }
  }

  // 1. demographics: always decline
  if (cls.fieldClass === 'DEMOGRAPHIC') {
    const decline = field.options.find((o) => DECLINE_OPT.test(nk(o.label)));
    if (decline) return { value: decline.value, source: 'answers_file', citation: cite('demographics.answer'), reason: 'voluntary self-identification: declined' };
    if (field.type === 'text' || field.type === 'textarea') return { value: A.demographics.answer, source: 'answers_file', citation: cite('demographics.answer'), reason: 'voluntary self-identification: declined' };
    if (!field.required || field.type === 'checkbox') return skip(cite('demographics.answer'), 'voluntary self-identification question with no decline option: left blank');
    // Only a genuinely neutral option (Other / N/A / Unknown ...): never the last listed identity ("X/Additional option not listed").
    const neutral = field.options.find((o) => NEUTRAL_OPT.test(nk(o.label)) && !/\bnot listed\b/.test(nk(o.label)));
    if (!neutral) return null;
    return { value: neutral.value, source: 'answers_file', citation: cite('demographics.answer'), reason: `required self-identification question with no decline option: picked the most neutral option "${neutral.label}"` };
  }

  // 1b. where the candidate is (a fact, never yes/no): text gets the city-level location; a choice gets the
  // option naming the city / region / country, else an explicit "Other" / "None of the above".
  const here = A.location.current_location;
  if (here && wc <= 16 && RE.whereQ.test(lab) && !RE.relocate.test(lab) && !RE.office.test(lab)) {
    if (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect') {
      const o = placeOption(here, field.options);
      if (o) return { value: o.value, source: 'answers_file', citation: cite('location.current_location'), reason: `current location "${here}": picked "${o.label}"` };
    } else if (field.type === 'text' || field.type === 'textarea') {
      return ans(here, 'location.current_location', 'current location (city level; no street address is given out)');
    }
  }

  // 1c. "Are you located in the New York City Area?" / "Do you live in Toronto?": Yes only when the named place is
  // where the candidate is (their city, the GTA, their province or Canada as a whole); a different place is No.
  const inQ = /^(are|do) you (currently )?(located|based|living|live|reside|residing) (in|within|near) (the )?(.+?)\??$/.exec(lab.trim());
  if (here && inQ && (field.type === 'select' || field.type === 'radio' || field.type === 'checkbox') && !/commut|relocat|willing/.test(lab)) {
    const place = inQ[6]!.replace(/\b(area|region|metro(politan)?( area)?)\b/g, ' ').trim();
    const mine = locationParts(here);
    const homeHit =
      inGta(place, gta) ||
      /\b(gta|greater toronto)\b/.test(place) ||
      mine.some((p) => p && new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(place));
    const country = placeCountry(place, gta);
    const yes = homeHit || (country === 'CA' && /^(canada|canadian)$/.test(place));
    if (homeHit || country !== null || place.length > 0) {
      return ans(yes ? 'Yes' : 'No', 'location.current_location', `asks whether the candidate is in "${place}"; candidate is in ${here}`);
    }
  }

  // 2. specific legal declarations
  if (RE.criminal.test(text) && !RE.ack.test(lab)) return ans(A.legal.criminal_conviction, 'legal.criminal_conviction', 'criminal conviction question');
  if (RE.nonCompete.test(text) && isQuestion) return ans(A.legal.non_compete_or_restrictive_agreement, 'legal.non_compete_or_restrictive_agreement', 'non-compete / restrictive agreement question');
  if (RE.over18.test(text)) return ans(A.legal.over_18, 'legal.over_18', 'age question');
  if (RE.clearance.test(lab)) return ans(A.legal.security_clearance, 'legal.security_clearance', 'security clearance question');

  // 3. work authorization / sponsorship / citizenship
  const sponsor = RE.sponsor.test(lab) || (RE.sponsor.test(text) && descQ);
  const auth = RE.auth.test(lab) || (RE.auth.test(text) && descQ && !RE.ack.test(lab));
  if (sponsor || auth) {
    const named = countriesIn(label).length ? countriesIn(label) : countriesIn(desc);
    const jp = jobPlace(ctx.job, gta);
    let ccs: string[] = named.filter((c) => c === "us" || c === "ca");
    if (named.length > 0 && ccs.length === 0) ccs = ['other'];
    if (ccs.length === 0) ccs = [jp.country === 'US' ? 'us' : jp.country === 'OTHER' ? 'other' : 'ca'];
    // "authorized to work in the US or Canada?" for a job the candidate can do from Canada: answered for Canada,
    // where they would work. Only a US-only job keeps the US half in play.
    const usOnly = jp.country === 'US' && !CANADA_PLACES.test(ctx.job.locations.join(' '));
    if (ccs.includes('us') && ccs.includes('ca') && !usOnly) ccs = ['ca'];
    const W = A.work_authorization;
    const authOf = (c: string) => (c === 'us' ? W.us_authorized : c === 'ca' ? W.canada_authorized : W.other_countries_authorized);
    const spOf = (c: string) => (c === 'us' ? W.us_requires_sponsorship : c === 'ca' ? W.canada_requires_sponsorship : 'Yes');
    const allAuth = ccs.every((c) => isYes(authOf(c)));
    const anySponsor = ccs.some((c) => isYes(spOf(c)));
    const key = ccs.map((c) => (c === 'us' ? 'work_authorization.us_*' : c === 'ca' ? 'work_authorization.canada_*' : 'work_authorization.other_countries_authorized')).join('+');
    const yn = (b: boolean) => (b ? 'Yes' : 'No');
    const where = ccs.join('/').toUpperCase();
    // Options that each name a country ("Yes, I require visa sponsorship to work in the United States" / "No, I do not
    // require work permit sponsorship to work in Canada"): answer for the ONE country the candidate would be based in —
    // Canada unless the job is US-only.
    const choice = field.type === 'select' || field.type === 'radio';
    if (choice && field.options.filter((o) => countriesIn(o.label).length > 0).length >= 2) {
      const base = jp.country === 'US' && !CANADA_PLACES.test(ctx.job.locations.join(' ')) ? 'us' : 'ca';
      const want = sponsor ? isYes(spOf(base)) : isYes(authOf(base));
      const forBase = field.options.filter((o) => countriesIn(o.label).includes(base));
      const o = pickOption(yn(want), forBase);
      if (o) return { value: o.value, source: 'answers_file', citation: cite(base === 'us' ? 'work_authorization.us_*' : 'work_authorization.canada_*'), reason: `${sponsor ? 'sponsorship' : 'authorization'} options per country: answered for ${base.toUpperCase()}, where the candidate would be based` };
    }
    if (sponsor && auth && /\b(without|not (require|need)|no (need|requirement))\b/.test(lab)) {
      return ans(yn(allAuth && !anySponsor), key, `authorized to work in ${where} without sponsorship?`);
    }
    if (sponsor) return ans(yn(anySponsor), key, `sponsorship question for ${where}`);
    return ans(yn(allAuth), key, `work authorization question for ${where}`);
  }
  if (RE.citizen.test(lab) && isQuestion) {
    const named = countriesIn(label);
    if (named.length > 0) return ans(named.includes('ca') ? 'Yes' : 'No', 'work_authorization', 'citizenship question (Canadian citizen only)');
  }

  // 4./5. relocation, in-office, remote
  const wantsOffice = !/experience/.test(lab) && (RE.office.test(lab) || (RE.office.test(text) && descQ));
  if (RE.relocate.test(lab) && !wantsOffice) return ans(A.location.willing_to_relocate, 'location.willing_to_relocate', 'relocation question');
  if (wantsOffice) {
    const namedCountry = placeCountry(`${label} ${desc}`.replace(/\b(our|an?|the|one of)\b/gi, ' '), gta);
    const jp = jobPlace(ctx.job, gta);
    const named = namedCountry !== null || inGta(text, gta);
    const isGta = inGta(text, gta) || (!named && jp.gta);
    const country = namedCountry ?? jp.country;
    // Options that name offices ("Yes, in the San Francisco office" / "Yes, in the Toronto office"): a Yes goes to the
    // GTA office, else another Canadian one; never the first Yes by position.
    if ((field.type === 'select' || field.type === 'radio') && field.options.some((o) => placeCountry(o.label, gta) !== null)) {
      const yesOpts = field.options.filter((o) => pickOption('Yes', [o]) !== null);
      const pick = yesOpts.find((o) => inGta(o.label, gta) || /\b(gta|greater toronto)\b/i.test(o.label)) ?? yesOpts.find((o) => placeCountry(o.label, gta) === 'CA');
      if (pick && isYes(A.location.in_office_gta)) return { value: pick.value, source: 'answers_file', citation: cite('location.in_office_gta'), reason: `office options: picked "${pick.label}" (candidate is in the GTA)` };
      if (!pick && yesOpts.every((o) => placeCountry(o.label, gta) === 'US')) {
        const no = pickOption('No', field.options);
        if (no && !isYes(A.location.in_office_us)) return { value: no.value, source: 'answers_file', citation: cite('location.in_office_us'), reason: 'only US offices offered' };
      }
    }
    if (isGta) return ans(A.location.in_office_gta, 'location.in_office_gta', 'office is in the Greater Toronto Area');
    if (country === 'US') return ans(A.location.in_office_us, 'location.in_office_us', 'office is in the US: willing; US work authorization stays No / sponsorship Yes');
    return ans(A.location.in_office_elsewhere_canada, 'location.in_office_elsewhere_canada', 'office is outside the GTA');
  }
  if (RE.relocate.test(lab)) return ans(A.location.willing_to_relocate, 'location.willing_to_relocate', 'relocation question');
  if (RE.remote.test(lab) && isQuestion) return ans('Yes', 'location.remote_preference', 'remote work question');

  // 6. how did you hear
  if (RE.hear.test(text)) {
    const cands = howHeardCandidates(ctx.job.sourceKind);
    if (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect') {
      for (const c of cands) {
        const o = field.options.find((x) => nk(x.label) === nk(c)) ?? field.options.find((x) => nk(x.label).includes(nk(c)));
        if (o) return { value: o.value, source: 'answers_file', citation: cite('history.how_did_you_hear'), reason: `job came from ${ctx.job.sourceKind ?? 'an unknown source'}` };
      }
      const other = field.options.find((x) => /\b(other|job board|internet|online|website|search)\b/i.test(x.label));
      return other ? { value: other.value, source: 'answers_file', citation: cite('history.how_did_you_hear'), reason: 'no matching source option: picked a generic one' } : null;
    }
    return { value: cands[0]!, source: 'answers_file', citation: cite('history.how_did_you_hear'), reason: `job came from ${ctx.job.sourceKind ?? 'an unknown source'}` };
  }

  // 7. history with this company
  const textual = field.type === 'text' || field.type === 'textarea';
  if (RE.related.test(lab) && /employee|work|company|staff/.test(text)) return ans(A.history.related_to_employee, 'history.related_to_employee', 'related to an employee?');
  if (RE.referred.test(lab)) {
    if (textual) return field.required ? { value: 'None', source: 'answers_file', citation: cite('history.referred_by_employee'), reason: 'no referral' } : skip(cite('history.referred_by_employee'), 'no referrer: left blank');
    return ans(A.history.referred_by_employee, 'history.referred_by_employee', 'referral question');
  }
  if (RE.everHere.test(lab) && RE.appliedHere.test(lab)) return ans(A.history.previously_applied_or_interviewed_here, 'history.previously_applied_or_interviewed_here', 'applied/interviewed here before?');
  if ((RE.everHere.test(lab) || /\bcurrently\b/.test(lab)) && RE.employedHere.test(lab)) return ans(A.history.previously_employed_here, 'history.previously_employed_here', 'employed here before?');

  // 8. availability
  if (RE.deadlines.test(lab)) {
    if (!textual) return ans('No', 'availability.timeline_or_deadlines', 'no deadlines');
    return ans(A.availability.timeline_or_deadlines, 'availability.timeline_or_deadlines', 'timeline / deadlines question');
  }
  if (RE.notice.test(lab) || RE.start.test(lab)) {
    if (field.type === 'date') {
      const d = new Date(ctx.today ?? new Date());
      d.setDate(d.getDate() + 14);
      return { value: d.toISOString().slice(0, 10), source: 'answers_file', citation: cite('availability.start_date'), reason: 'two weeks from today (date field)' };
    }
    const isNotice = RE.notice.test(lab);
    const raw = isNotice ? A.availability.notice_period : A.availability.start_date;
    const key = isNotice ? 'availability.notice_period' : 'availability.start_date';
    if (field.type === 'select' || field.type === 'radio') {
      const o = field.options.find((x) => /\b(2|two) weeks?\b|\b(14|15) days\b/i.test(x.label));
      return o ? { value: o.value, source: 'answers_file', citation: cite(key), reason: 'option matching two weeks' } : null;
    }
    return ans(raw, key, 'availability question');
  }

  // 9. salary
  if (RE.salary.test(lab) && !/\b(hourly|per hour)\b/.test(lab)) {
    const C = A.compensation;
    if (/\b(current|present|previous|last)\b/.test(lab)) {
      return textual ? { value: `Prefer not to disclose; my expectation is ${C.expected_range}`, source: 'answers_file', citation: cite('compensation.expected_range'), reason: 'current compensation not disclosed' } : null;
    }
    if (field.type === 'select' || field.type === 'radio') {
      if (C.expected_single_number === null) return null;
      const o = pickSalaryOption(field.options, C.expected_single_number);
      return o ? { value: o.value, source: 'answers_file', citation: cite('compensation.expected_single_number'), reason: `band containing/nearest ${C.expected_single_number}` } : null;
    }
    const wantsNumber = field.type === 'number' || /\b(number|numeric|digits only|numbers only)\b/.test(text);
    if (wantsNumber && C.expected_single_number !== null) return { value: String(C.expected_single_number), source: 'answers_file', citation: cite('compensation.expected_single_number'), reason: `single number (${C.currency})` };
    if (C.expected_range) return { value: C.expected_range, source: 'answers_file', citation: cite('compensation.expected_range'), reason: 'expected salary range' };
    return null;
  }

  // 10. current employer / title (cv.md)
  if ((RE.curCompany.test(lab.replace(/[*:?]/g, '').trim()) || RE.curTitle.test(lab.replace(/[*:?]/g, '').trim())) && ctx.cvText) {
    const cur = currentEmployerFromCv(ctx.cvText);
    if (cur) {
      const v = RE.curTitle.test(lab.replace(/[*:?]/g, '').trim()) ? cur.title : cur.company;
      if (v) return { value: v, source: 'cv', citation: `cv.md:L${cur.line}`, reason: 'most recent employer in cv.md' };
    }
  }

  // 10b. education (cv.md): the hosted Greenhouse form's School / Degree boxes
  if (ctx.cvText && (/^school--\d+$/.test(field.id) || /^degree--\d+$/.test(field.id))) {
    const edu = educationFromCv(ctx.cvText);
    if (edu) {
      const citation = `cv.md:L${edu.line}`;
      if (field.id.startsWith('school')) return { value: edu.school, source: 'cv', citation, reason: 'school in cv.md' };
      const level = /\bbachelor|\bb\.?\s?(sc|a|eng)\b/i.test(edu.degree) ? "Bachelor's Degree" : /\bmaster|\bm\.?\s?(sc|a|eng)\b/i.test(edu.degree) ? "Master's Degree" : /\b(ph\.?d|doctor)/i.test(edu.degree) ? 'Doctor of Philosophy (Ph.D.)' : null;
      const o = level ? field.options.find((x) => x.label === level) : null;
      if (o) return { value: o.value, source: 'cv', citation, reason: `degree in cv.md: ${edu.degree}` };
    }
  }

  // 11. location text fields
  const loc = A.location.current_location;
  const plain = lab.replace(/[*:?]/g, '').trim();
  if (loc && wc <= 14 && (field.type === 'text' || field.type === 'textarea') && /\b(address|(current|your|primary) (location|residence)|where (will|do|are|would) you.*(work|located|based|live|reside)|where.*(plan on working|work from))\b/.test(lab)) {
    return ans(loc, 'location.current_location', 'current location (city level; no street address is given out)');
  }
  if (loc && /^(city|town)$/.test(plain)) return ans(loc.split(',')[0]!.trim(), 'location.current_location', 'city');
  if (loc && /^(state|province|region|state\/province|province\/state)$/.test(plain) && loc.split(',').length >= 2) return ans(loc.split(',')[1]!.trim(), 'location.current_location', 'province');

  // 12. spoken languages (cv.md only)
  if (RE.language.test(lab) && !/\b(programming|coding|code)\b/.test(text) && ctx.cvText !== undefined && /\b(fluent|fluency|speak|spoken|languages)\b/.test(lab)) {
    const spoken = cvSpokenLanguages(ctx.cvText);
    const csrc = 'cv.md (spoken languages)';
    if (field.options.length > 0) {
      const hits = field.options.filter((o) => spoken.some((l) => nk(o.label).includes(nk(l))));
      if (hits.length > 0) return { value: hits[0]!.value, source: 'cv', citation: csrc, reason: `CV states: ${spoken.join(', ')}` };
      const none = field.options.find((o) => /^(none|no|n a|not applicable|none of the above)\b/.test(nk(o.label)));
      if (none) return { value: none.value, source: 'cv', citation: csrc, reason: 'no listed language is stated in the CV' };
      return field.required ? null : skip(csrc, 'no listed language is stated in the CV: left blank');
    }
    const named = SPOKEN.filter((l) => new RegExp(`\\b${l}\\b`, 'i').test(label));
    if (named.length > 0 && (field.type === 'checkbox' || isQuestion)) {
      const ok = named.every((l) => spoken.includes(l));
      return { value: field.type === 'checkbox' ? String(ok) : ok ? 'Yes' : 'No', source: 'cv', citation: csrc, reason: ok ? 'stated in the CV' : 'not stated in the CV: answered conservatively' };
    }
  }

  // 13. acknowledgements and consents
  const ackish = RE.ack.test(lab) || (field.type === 'checkbox' && RE.ack.test(text)) || (RE.ack.test(text) && field.required && !isQuestion);
  if (ackish) {
    const r = A.legal.accept_required_acknowledgements;
    const k = cite('legal.accept_required_acknowledgements');
    if (field.type === 'select' || field.type === 'radio' || field.type === 'multiselect') {
      const o = field.options.find((x) => /\b(agree|acknowledge|accept|consent|confirm|understand|yes)\b/i.test(x.label) && !/\b(do not|don t|not agree|disagree|decline|no)\b/.test(nk(x.label)));
      return o ? { value: o.value, source: 'answers_file', citation: k, reason: 'acknowledgement accepted' } : null;
    }
    if (field.type === 'checkbox') return { value: 'true', source: 'answers_file', citation: k, reason: 'acknowledgement accepted' };
    return { value: isYes(r) ? 'I agree' : r, source: 'answers_file', citation: k, reason: 'acknowledgement accepted' };
  }

  // 14. optional catch-all free text: leave empty
  if (!field.required && textual && RE.optionalFree.test(lab)) return skip('policy', 'optional catch-all free-text question: left blank');
  return null;
}
