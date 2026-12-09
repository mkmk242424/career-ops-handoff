import { basename } from 'node:path';
import type { FieldClass, FormField, FormSchema, ResolvedField, ValueSource } from '@career-ops/core';
import { classifyField, type Classification } from './classify.ts';
import { cvStructuredValue, degreeOption } from './workday-cv.ts';
import { placeOption, regionOption } from './location.ts';

export interface StandingAnswer {
  answer: string;
  fieldClass: string;
}

export interface ResolveContext {
  profile: Record<string, unknown>;
  cvText: string;
  digestText: string;
  standingAnswers: Map<string, StandingAnswer>;
  resumePath: string | null;
  coverLetterPath?: string | null;
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Normalize a question label to a standing-answer key: lowercase, strip punctuation, collapse spaces. */
export function normalizeKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function norm(s: string): string {
  return normalizeKey(s);
}

/** Value at a dotted path, or null when absent / empty / TBD. */
export function profileString(profile: Record<string, unknown>, path: string): string | null {
  let cur: unknown = profile;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (typeof cur !== 'string' && typeof cur !== 'number') return null;
  const v = String(cur).trim();
  // "none" / "n/a" in profile.yml means "I don't have one" (e.g. github: none): never typed into a form.
  if (isPlaceholder(v) || /^(none|n\/?a)$/i.test(v)) return null;
  return v;
}

const PLACEHOLDERS = new Set(['', 'tbd', 'todo', 'tba', '?', '-', 'xxx', 'placeholder']);

/** True for empty / placeholder values that must never be submitted as an answer. */
export function isPlaceholder(v: string): boolean {
  return PLACEHOLDERS.has(v.trim().toLowerCase());
}

/** Country table for country-scoped legal answers: key suffix -> label pattern. */
const COUNTRIES: Array<[string, RegExp]> = [
  ['us', /(?<![a-z])(?:united states(?: of america)?|u\.s\.a?\.?|usa|(?<!north |south |latin )america(?:n)?)(?![a-z])/],
  ['ca', /(?<![a-z])(?:canada|canadian)(?![a-z])/],
  ['uk', /(?<![a-z])(?:united kingdom|u\.k\.?|uk|great britain|britain|england)(?![a-z])/],
  ['de', /(?<![a-z])(?:germany|german)(?![a-z])/],
  ['eu', /(?<![a-z])(?:european union|e\.u\.|eu|eea|europe(?:an)?)(?![a-z])/],
  ['fr', /(?<![a-z])(?:france|french)(?![a-z])/],
  ['nl', /(?<![a-z])(?:netherlands|dutch)(?![a-z])/],
  ['ie', /(?<![a-z])(?:ireland|irish)(?![a-z])/],
  ['au', /(?<![a-z])(?:australia|australian)(?![a-z])/],
  ['in', /(?<![a-z])(?:india|indian)(?![a-z])/],
  ['mx', /(?<![a-z])(?:mexico|mexican)(?![a-z])/],
];

/** Country suffixes a label names ([] when none). The bare word "us" is deliberately NOT a country. */
export function countriesIn(label: string): string[] {
  const t = label.toLowerCase();
  const found = COUNTRIES.filter(([, re]) => re.test(t)).map(([cc]) => cc);
  // The abbreviation "US": only the upper-case token or "in/within (the) us" -- never "work for us".
  if (!found.includes('us') && (/(?<![A-Za-z.])US(?![A-Za-z])/.test(label) || /\b(?:in|within) (?:the )?us(?![a-z.])/.test(t))) found.unshift('us');
  return found;
}

/**
 * Canonical standing-answer keys for well-known questions (label -> canonical key candidates).
 * Legal answers are country-scoped: when the label names a country ONLY that country's key is
 * eligible; the generic key applies only when no country is named.
 */
export function canonicalKeys(label: string): string[] {
  const t = label.toLowerCase();
  const keys: string[] = [];
  const ccs = countriesIn(label);
  const scoped = (base: string) => (ccs.length > 0 ? ccs.map((cc) => `${base}_${cc}`) : [base]);
  if (/\b(authori[sz]ed|authori[sz]ation|legally|right to work|eligible to work)\b/.test(t)) {
    keys.push(...scoped('work_authorization'));
  }
  if (/\bsponsor\w*|\bvisa\b/.test(t)) keys.push(...scoped('requires_sponsorship'));
  if (/\b(salary|compensation|pay expectation|expected pay)\b/.test(t)) keys.push('salary_expectation');
  if (/\bnotice period\b/.test(t)) keys.push('notice_period');
  if (/\b(start date|earliest.*start|when.*start)\b/.test(t)) keys.push('start_date');
  if (/\brelocat/.test(t)) keys.push('open_to_relocation');
  if (/\b(in[- ]person|on[- ]?site|hybrid)\b/.test(t)) keys.push('open_to_onsite');
  if (/\btravel\b/.test(t)) keys.push('travel_willingness');
  if (/\bnon[- ]?compete\b/.test(t)) keys.push('non_compete');
  if (/\bsecurity clearance|\bclearance\b/.test(t)) keys.push('security_clearance');
  if (/\bai policy\b/.test(t)) keys.push('ai_policy_acknowledgement');
  return keys;
}

function lookupStanding(ctx: ResolveContext, label: string): { key: string; answer: string } | null {
  const ccs = countriesIn(label);
  let canon = canonicalKeys(label);
  if (ccs.length > 1) {
    // Several countries named: a scoped group is usable only if EVERY named country has the same answer.
    const bases = new Set(canon.filter((k) => ccs.some((cc) => k.endsWith(`_${cc}`))).map((k) => k.replace(/_[a-z]{2}$/, '')));
    for (const b of bases) {
      const group = ccs.map((cc) => `${b}_${cc}`);
      const answers = group.map((k) => ctx.standingAnswers.get(k)?.answer.trim().toLowerCase() ?? '');
      const ok = answers.every((a) => !isPlaceholder(a) && a === answers[0]);
      if (!ok) canon = canon.filter((k) => !group.includes(k));
    }
  }
  const cands = [...canon, normalizeKey(label)];
  for (const key of cands) {
    const hit = ctx.standingAnswers.get(key);
    if (hit && !isPlaceholder(hit.answer)) return { key, answer: hit.answer.trim() };
  }
  return null;
}

type Option = { label: string; value: string };

/** Map a free answer ("Yes", "No, I do not") onto one of the options' values. null = no safe match. */
export function mapToOption(answer: string, options: Option[]): Option | null {
  const a = norm(answer);
  if (!a) return null;
  const exact = options.find((o) => norm(o.value) === a || norm(o.label) === a);
  if (exact) return exact;
  const first = a.split(' ')[0];
  if (first === 'yes' || first === 'no') {
    const m = options.filter((o) => norm(o.label).split(' ')[0] === first);
    if (m.length === 1) return m[0]!;
  }
  return null;
}

const DECLINE_OPT = /\b(decline|prefer not|do not wish|don t wish|do not want to|don t want to|choose not|not (wish )?to (answer|disclose|say|identify)|rather not)\b/i;

function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return { first: parts[0]!, last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1]! };
}

// ── resolution ──────────────────────────────────────────────────────────────

function base(field: FormField, c: Classification): ResolvedField {
  return {
    fieldId: field.id,
    fieldClass: c.fieldClass,
    value: null,
    valueSource: null,
    citation: null,
    confidence: 0,
    needsHuman: false,
    suggestion: null,
    reason: c.reason,
  };
}

function human(r: ResolvedField, reason: string, suggestion: string | null = null): ResolvedField {
  return { ...r, value: null, valueSource: null, citation: null, confidence: 0, needsHuman: true, suggestion, reason };
}

function setValue(r: ResolvedField, field: FormField, raw: string, source: ValueSource, citation: string, confidence: number): ResolvedField {
  if (field.type === 'select' || field.type === 'radio') {
    const opt = mapToOption(raw, field.options);
    if (!opt) return human(r, `answer "${raw}" (${citation}) matches none of the options [${field.options.map((o) => o.label).join(' | ')}]`);
    return { ...r, value: opt.value, valueSource: source, citation, confidence, needsHuman: false, reason: r.reason };
  }
  if (field.type === 'checkbox') {
    const yes = /^(yes|true|checked|1)$/i.test(raw.trim());
    return { ...r, value: yes ? 'true' : 'false', valueSource: source, citation, confidence, needsHuman: false };
  }
  return { ...r, value: raw, valueSource: source, citation, confidence, needsHuman: false };
}

function resolveSafe(field: FormField, c: Classification, ctx: ResolveContext, r: ResolvedField): ResolvedField {
  const p = ctx.profile;
  const missing = (path: string): ResolvedField => ({
    ...human(r, `missing in profile.yml (${path})`),
    needsHuman: field.required, // an optional field with no profile value is simply left blank
  });
  /** First non-empty of several profile paths; absent = missing (a human is needed only if the field is required). */
  const optionalGet = (paths: string[], label: string): ResolvedField => {
    for (const path of paths) {
      const v = profileString(p, path);
      if (v !== null) return setValue(r, field, v, 'profile', `profile.yml:${path}`, 1);
    }
    return missing(label);
  };
  const get = (path: string): ResolvedField => {
    const v = profileString(p, path);
    return v === null ? missing(path) : setValue(r, field, v, 'profile', `profile.yml:${path}`, 1);
  };
  switch (c.key) {
    case 'first_name':
    case 'last_name': {
      const full = profileString(p, 'candidate.full_name');
      if (full === null) return missing('candidate.full_name');
      const n = splitName(full);
      const v = c.key === 'first_name' ? n.first : n.last;
      if (!v) return missing('candidate.full_name');
      return setValue(r, field, v, 'profile', 'profile.yml:candidate.full_name', 1);
    }
    case 'full_name': return get('candidate.full_name');
    case 'email': return get('candidate.email');
    case 'phone': return get('candidate.phone');
    case 'linkedin': return get('candidate.linkedin');
    case 'github': return get('candidate.github');
    case 'twitter': return get('candidate.twitter');
    case 'website': {
      const v = profileString(p, 'candidate.portfolio_url');
      return v === null ? missing('candidate.portfolio_url') : setValue(r, field, v, 'profile', 'profile.yml:candidate.portfolio_url', 1);
    }
    case 'city': {
      const v = profileString(p, 'location.city') ?? profileString(p, 'candidate.location');
      return v === null ? missing('location.city') : setValue(r, field, v, 'profile', 'profile.yml:location.city', 1);
    }
    case 'country': return get('location.country');
    case 'province': {
      if (field.type === 'select' || field.type === 'radio') {
        const v = profileString(p, 'candidate.province') ?? profileString(p, 'location.province');
        const o = v === null ? null : regionOption(v, field.options);
        if (o) return { ...r, value: o.value, valueSource: 'profile', citation: 'profile.yml:candidate.province', confidence: 1, needsHuman: false };
      }
      return optionalGet(['candidate.province', 'location.province'], 'candidate.province');
    }
    case 'postal': return optionalGet(['candidate.postal_code', 'location.postal_code'], 'candidate.postal_code');
    case 'address': return optionalGet(['candidate.address', 'location.address'], 'candidate.address');
    case 'address2':
    case 'phone_ext':
      return { ...r, valueSource: 'policy_skip', confidence: 1, needsHuman: false, reason: `${r.reason}: left blank` };
    case 'phone_type': {
      const phone = profileString(p, 'candidate.phone');
      if (phone === null) return missing('candidate.phone');
      const opt = field.options.find((o) => /\b(mobile|cell)\b/i.test(o.label));
      return opt
        ? { ...r, value: opt.value, valueSource: 'profile', citation: 'profile.yml:candidate.phone (device type: mobile)', confidence: 0.9, needsHuman: false }
        : human(r, 'no "Mobile" option for the phone device type');
    }
    case 'phone_country_code': {
      const phone = profileString(p, 'candidate.phone');
      if (phone === null) return missing('candidate.phone');
      const country = (profileString(p, 'location.country') ?? '').toLowerCase();
      const dial = /^\s*\+\s*(\d{1,3})/.exec(phone)?.[1] ?? (/canada|united states|usa/.test(country) ? '1' : null);
      if (dial === null) return human(r, 'cannot tell the phone country code: write the number as +<code> ... in profile.yml');
      const hits = field.options.filter((o) => new RegExp(String.raw`\(\+${dial}\)|\+${dial}(?!\d)`).test(o.label));
      const best = hits.find((o) => country !== '' && o.label.toLowerCase().includes(country)) ?? hits[0];
      return best
        ? { ...r, value: best.value, valueSource: 'profile', citation: 'profile.yml:candidate.phone (+' + dial + ')', confidence: 0.9, needsHuman: false }
        : human(r, `no phone country code option for +${dial}`);
    }
    case 'location': {
      const v = profileString(p, 'candidate.location');
      if (v === null) return missing('candidate.location');
      if (field.type === 'select' || field.type === 'radio') {
        // "Where are you located?" [NYC | SF | Other]: the option naming the place, else the honest "Other".
        const o = placeOption(v, field.options);
        if (o) return { ...r, value: o.value, valueSource: 'profile', citation: 'profile.yml:candidate.location', confidence: 1, needsHuman: false };
      }
      return setValue(r, field, v, 'profile', 'profile.yml:candidate.location', 1);
    }
    default:
      return human(r, `no profile mapping for ${c.key}`);
  }
}

function resolveStanding(field: FormField, c: Classification, ctx: ResolveContext, r: ResolvedField): ResolvedField {
  const hit = lookupStanding(ctx, field.label);
  if (hit) return setValue(r, field, hit.answer, 'standing_answer', `standing_answer:${hit.key}`, 1);

  let suggestion: string | null = null;
  let reason: string;
  if (c.fieldClass === 'LEGAL') {
    reason = `legal/authorization question: needs your explicit answer (no standing answer for "${normalizeKey(field.label)}")`;
  } else {
    reason = `personal decision: needs your answer (no standing answer for "${normalizeKey(field.label)}")`;
    if (canonicalKeys(field.label).includes('salary_expectation')) {
      suggestion = profileString(ctx.profile, 'compensation.target_range');
    } else if (/\b(in[- ]person|on[- ]?site|hybrid|remote)\b/i.test(field.label)) {
      suggestion = profileString(ctx.profile, 'compensation.location_flexibility');
    }
  }
  return human(r, reason, c.fieldClass === 'LEGAL' ? null : suggestion);
}

function resolveDemographic(field: FormField, ctx: ResolveContext, r: ResolvedField): ResolvedField {
  const policy = ctx.standingAnswers.get('demographic_policy')?.answer.trim().toLowerCase();
  if (policy === 'decline') {
    const decline = field.options.find((o) => DECLINE_OPT.test(norm(o.label)));
    if (decline) {
      return { ...r, value: decline.value, valueSource: 'standing_answer', citation: 'standing_answer:demographic_policy', confidence: 1, needsHuman: false };
    }
  }
  if (!field.required) {
    return { ...r, value: null, valueSource: 'policy_skip', citation: null, confidence: 1, needsHuman: false, reason: 'demographic question left blank (optional, no decline policy/option)' };
  }
  return human(r, 'required demographic question and no "decline to self-identify" policy/option: needs you');
}

/** Workday work-experience / education entries: straight from cv.md, or a hand-off when the CV does not say. */
function resolveCvStructured(field: FormField, ctx: ResolveContext, r: ResolvedField): ResolvedField {
  const hit = cvStructuredValue(ctx.cvText, field.id);
  if (!hit) {
    // An optional sub-field the CV is silent on (e.g. end date of a current role, field of study) is simply left blank.
    return field.required ? human(r, 'cv.md does not state this work-experience / education detail') : { ...r, valueSource: 'policy_skip', confidence: 1, needsHuman: false, reason: `${r.reason}: not stated in cv.md, left blank` };
  }
  if (field.type === 'select' || field.type === 'radio') {
    const opt = /degree/i.test(field.label) ? degreeOption(hit.value, field.options) : mapToOption(hit.value, field.options);
    if (!opt) return human(r, `cv.md says "${hit.value}" but it matches none of the options [${field.options.map((o) => o.label).join(' | ')}]`);
    return { ...r, value: opt.value, valueSource: 'cv', citation: hit.citation, confidence: 0.9, needsHuman: false };
  }
  if (field.type === 'checkbox') return { ...r, value: hit.value === 'true' ? 'true' : 'false', valueSource: 'cv', citation: hit.citation, confidence: 1, needsHuman: false };
  return { ...r, value: hit.value, valueSource: 'cv', citation: hit.citation, confidence: 1, needsHuman: false };
}

/** Decide a value (or a human hand-off) for every fillable field. Never invents values. */
export function resolveFields(schema: FormSchema, ctx: ResolveContext): ResolvedField[] {
  const resolved: ResolvedField[] = [];
  for (const field of schema.fields) {
    const c = classifyField(field);
    if (c.skip) continue;
    const r = base(field, c);
    switch (c.fieldClass) {
      case 'SAFE_AUTOFILL':
        resolved.push(resolveSafe(field, c, ctx, r));
        break;
      case 'FILE_UPLOAD': {
        if (c.key === 'resume_alt' || c.key === 'cover_letter_alt') {
          resolved.push({ ...r, valueSource: null, reason: 'text alternate of the file upload: not needed when the file is uploaded', confidence: 1 });
        } else if (c.key === 'resume') {
          resolved.push(
            ctx.resumePath
              ? { ...r, value: ctx.resumePath, valueSource: 'document', citation: `file:${basename(ctx.resumePath)}`, confidence: 1 }
              : human(r, 'no resume PDF available'),
          );
        } else if (c.key === 'cover_letter') {
          if (ctx.coverLetterPath) resolved.push({ ...r, value: ctx.coverLetterPath, valueSource: 'document', citation: `file:${basename(ctx.coverLetterPath)}`, confidence: 1 });
          else if (field.required) resolved.push(human(r, 'cover letter required but none generated yet'));
          else resolved.push({ ...r, valueSource: 'policy_skip', reason: 'optional cover letter: none generated, left empty', confidence: 1 });
        } else resolved.push(human(r, 'unrecognised file upload'));
        break;
      }
      case 'USER_DECISION':
      case 'LEGAL':
        resolved.push(resolveStanding(field, c, ctx, r));
        break;
      case 'DEMOGRAPHIC':
        resolved.push(resolveDemographic(field, ctx, r));
        break;
      case 'PROFILE_DERIVED': {
        const standing = ctx.standingAnswers.get('how_did_you_hear')?.answer.trim() ?? null;
        const v = profileString(ctx.profile, 'application.how_did_you_hear') ?? (standing !== null && !isPlaceholder(standing) ? standing : null);
        if (v) {
          const src = profileString(ctx.profile, 'application.how_did_you_hear') ? 'profile' : 'standing_answer';
          resolved.push(setValue(r, field, v, src, src === 'profile' ? 'profile.yml:application.how_did_you_hear' : 'standing_answer:how_did_you_hear', 1));
        } else {
          resolved.push(human(r, 'no fixed "how did you hear" answer configured (set application.how_did_you_hear in profile.yml)'));
        }
        break;
      }
      case 'CV_DERIVED':
        if (c.key === 'cv_structured') {
          resolved.push(resolveCvStructured(field, ctx, r));
          break;
        }
        resolved.push(human(r, 'open question: no deterministic answer; needs an AI draft or your answer'));
        break;
      case 'OPEN_QUESTION':
        resolved.push(human(r, 'open question: no deterministic answer; needs an AI draft or your answer'));
        break;
      default:
        resolved.push(human(r, 'unknown field: no safe source for a value'));
    }
  }
  return resolved;
}

export type { FieldClass };
