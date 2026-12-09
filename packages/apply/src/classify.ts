import type { FieldClass, FormField } from '@career-ops/core';

// Deterministic field classifier (application/field-policy.md). Rules are ORDERED:
// DEMOGRAPHIC and LEGAL are checked before USER_DECISION, which is checked before the
// address/contact rules. This fixes the legacy scripts/apply-fill.mjs ordering bugs
// ("Ethnicity" -> city, "Tell us" -> phone, "United States" -> state).

export interface Classification {
  fieldClass: FieldClass;
  reason: string;
  /** Sub-kind used by the resolver, e.g. 'email', 'first_name', 'resume', 'resume_alt'. */
  key: string | null;
  /** Hidden fields are not part of the fill. */
  skip: boolean;
}

const out = (fieldClass: FieldClass, key: string | null, reason: string, skip = false): Classification => ({ fieldClass, key, reason, skip });

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

const DEMOGRAPHIC = /\b(gender|genders|sex|race|racial|ethnic|ethnicity|hispanic|latino|latina|latinx|veteran|military status|disability|disabled|pronouns?|sexual orientation|transgender|lgbtq?\w*|self[- ]identify|self[- ]identification|eeo|eeoc)\b/i;

const LEGAL =
  /\b(authori[sz]ed|authori[sz]ation|sponsor\w*|visa|citizen\w*|clearance|non[- ]?compete|legally|legal right|right to work|eligible to work|work permit|immigration|criminal|convicted|felony|background checks?|certify|certification|acknowledg\w*|consent|privacy (policy|notice)|terms (of|and)|ai policy|policy for application|i agree|agree to|attest|declare|declaration)\b/i;

const USER_DECISION =
  /\b(salary|salaries|compensation|remuneration|pay expectations?|expected pay|desired pay|rate expectations?|hourly rate|ctc|notice period|start date|earliest\b.*\bstart|when\b.*\b(start|join|begin)|available to start|availability|available from|relocat\w*|travel|willing(ness)? to|open to (working|relocat\w*|in[- ]person|hybrid|travel)|on[- ]?site|in[- ]person|hybrid|work arrangement|deadlines?|timeline considerations|competing offers)\b/i;

const OPEN =
  /\b(years? of (professional |relevant |work )?experience|how many years|experience (with|in|using|working)|do you have (any |previous |prior |hands[- ]on )?(experience|expertise)|expertise|proficien\w*|familiar(ity)? with|why|tell us|describe|explain|what (interests|excites|motivates)|additional information|anything else|comments?|cover letter|about yourself|how would you|what is your experience|share (an|a|your) example)\b/i;

const HEAR = /\b(how did you (hear|find|learn)|where did you (hear|find|learn)|how you heard|source of (application|referral)|referred by|referral source)\b/i;

/** Classify one form field. Pure and deterministic. */
export function classifyField(field: FormField): Classification {
  const label = (field.label ?? '').replace(/\s+/g, ' ').trim();
  const id = field.id ?? '';
  const text = `${label} ${field.description ?? ''}`.toLowerCase();
  const labelLc = label.toLowerCase();

  if (field.type === 'hidden') return out('UNKNOWN', null, 'hidden field, not part of the fill', true);

  // ── files ────────────────────────────────────────────────────────────────
  if (field.type === 'file') {
    if (/cover[ _-]?letter/i.test(labelLc) || /^cover_letter$/i.test(id)) return out('FILE_UPLOAD', 'cover_letter', 'cover letter file upload');
    if (/\b(resume|cv|curriculum)\b/i.test(labelLc) || /^resume$/i.test(id)) return out('FILE_UPLOAD', 'resume', 'resume file upload');
    return out('UNKNOWN', null, 'unrecognised file upload');
  }
  // resume_text / cover_letter_text: pasted-text alternate to the file upload
  if (/^(resume|cover_letter)_text$/i.test(id)) {
    return out('FILE_UPLOAD', id.toLowerCase().startsWith('resume') ? 'resume_alt' : 'cover_letter_alt', 'text alternate to the file upload');
  }

  // Workday repeated "My Experience" sections: the adapter gives them structural ids (s2:exp1.title, s2:edu1.school).
  if (/^s\d+:(exp|edu)\d+\.[a-z]+$/.test(id)) return out('CV_DERIVED', 'cv_structured', 'work-experience / education entry: taken from cv.md');

  // ── DEMOGRAPHIC then LEGAL then USER_DECISION: before any address/contact rule ──
  if (DEMOGRAPHIC.test(text)) return out('DEMOGRAPHIC', 'demographic', 'demographic / self-identification question');
  if (LEGAL.test(text)) return out('LEGAL', 'legal', 'legal / authorization / declaration question');
  if (USER_DECISION.test(text)) return out('USER_DECISION', 'user_decision', 'personal decision (compensation, availability, relocation, travel)');

  // ── Workday phone sub-controls: before the generic phone / country rules ──
  if (/\bphone (device )?type\b|\bdevice type\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'phone_type', 'phone device type (mobile)');
  if (/\b(country (phone )?code|phone (country )?code|country calling code|dial(l?ing)? code)\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'phone_country_code', 'phone country code, from the profile phone number');
  if (/\b(phone )?extension\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'phone_ext', 'phone extension (left blank)');
  if (/\baddress (line )?(2|two)\b|\b(apartment|apt)\b.*\bsuite\b/.test(labelLc) && wordCount(label) <= 6) return out('SAFE_AUTOFILL', 'address2', 'second address line (left blank)');

  // ── identity / contact (id is trusted for Greenhouse's standard names) ────
  if (id === 'first_name' || /\b(first|given|preferred) name\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'first_name', 'first name');
  if (id === 'last_name' || /\b(last|family) name\b|\bsurname\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'last_name', 'last name');
  if (/^(full |legal |your )?name$/.test(labelLc.replace(/[*:?]/g, '').trim()) || /\bfull (legal )?name\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'full_name', 'full name');
  if (id === 'email' || /\be-?mail\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'email', 'email address');
  if (id === 'phone' || /\b(phone|mobile|cell|cellphone|telephone)\b|\btel\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'phone', 'phone number');
  if (/\blinked-?in\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'linkedin', 'LinkedIn profile');
  if (/\bgit-?hub\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'github', 'GitHub profile');
  if (/\btwitter\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'twitter', 'Twitter/X profile');
  if (/\b(portfolio|personal (web)?site|personal url|website|web site|homepage)\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'website', 'website / portfolio link');

  // Location-style rules only for short labels so "describe your experience with city planning" is not a city.
  // Yes/no questions ("Are you located in the New York City Area?") are never a place field.
  if (wordCount(label) <= 9 && !/^(are|do|does|is|will|would|can|have|did)\b/.test(labelLc.trim())) {
    if (/\b(postal code|zip( code)?|postcode)\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'postal', 'postal code');
    if (/\b(state|province|region)\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'province', 'state / province');
    if (/\bcountry\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'country', 'country');
    if (/\b(city|town)\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'city', 'city');
    if (/\bwhere (are|do) you (currently )?(located|live|based)\b|\b(current|your) (location|residence)\b|^location\b|\bwhere are you based\b/.test(labelLc))
      return out('SAFE_AUTOFILL', 'location', 'current location');
    if (/\b(street )?address\b/.test(labelLc)) return out('SAFE_AUTOFILL', 'address', 'street address');
  }

  if (HEAR.test(text)) return out('PROFILE_DERIVED', 'how_did_you_hear', 'referral source: fixed honest answer from profile, if configured');
  if (OPEN.test(text)) return out('OPEN_QUESTION', 'open', 'free-text / experience question (draft from evidence, human reviews)');
  if (field.type === 'textarea') return out('OPEN_QUESTION', 'open', 'free-text question (draft from evidence, human reviews)');

  return out('UNKNOWN', null, 'no classification rule matched; a human must decide');
}
