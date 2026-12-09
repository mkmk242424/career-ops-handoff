// Recruiter replies: the fixed, factual text the agent sends (or drafts) back to a recruiter. No model text goes into a
// reply: every line is a template filled from config/profile.yml and config/application-answers.yml. The role and
// company named in the greeting are echoed only when they appear verbatim in the recruiter's own email.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { loadProfile } from '@career-ops/core';

/** What a recruiter can ask for. The first group is routine (answered from config files without asking the user). */
export const ASKS = ['resume', 'phone', 'email', 'current_location', 'work_authorization', 'linkedin', 'availability', 'salary', 'rate', 'interview_time', 'references', 'right_to_represent', 'other'] as const;
export type Ask = (typeof ASKS)[number];
export const ROUTINE_ASKS: ReadonlySet<Ask> = new Set<Ask>(['resume', 'phone', 'email', 'current_location', 'work_authorization', 'linkedin']);

const NON_ROUTINE_LABEL: Record<Exclude<Ask, 'resume' | 'phone' | 'email' | 'current_location' | 'work_authorization' | 'linkedin'>, string> = {
  availability: 'availability / start date',
  salary: 'salary expectations',
  rate: 'hourly rate expectations',
  interview_time: 'times you are free for a call',
  references: 'references',
  right_to_represent: 'right-to-represent confirmation',
  other: 'their other question',
};

export interface RecruiterFacts {
  name: string;
  email: string | null;
  phone: string | null;
  linkedin: string | null;
  location: string | null;
  /** e.g. "Canadian Citizen" (profile.yml location.visa_status). */
  citizenship: string | null;
  canadaNeedsSponsorship: boolean;
  usNeedsSponsorship: boolean;
}

const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && !/^(tbd|none|n\/a)$/i.test(s) ? s : null;
};
const get = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((cur, k) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined), o);

/** Contact and work-authorization facts from config/profile.yml + config/application-answers.yml. */
export function loadRecruiterFacts(rootDir: string): RecruiterFacts {
  const profile = loadProfile(rootDir);
  const answersPath = join(rootDir, 'config', 'application-answers.yml');
  const answers: unknown = existsSync(answersPath) ? parseYaml(readFileSync(answersPath, 'utf-8')) : {};
  const name = str(get(profile, 'candidate', 'full_name'));
  if (!name) throw new Error('config/profile.yml has no candidate.full_name');
  return {
    name,
    email: str(get(profile, 'candidate', 'email')),
    phone: str(get(profile, 'candidate', 'phone')),
    linkedin: str(get(profile, 'candidate', 'linkedin')),
    location: str(get(answers, 'location', 'current_location')) ?? str(get(profile, 'candidate', 'location')),
    citizenship: str(get(profile, 'location', 'visa_status')),
    canadaNeedsSponsorship: /^yes/i.test(String(get(answers, 'work_authorization', 'canada_requires_sponsorship') ?? '')),
    usNeedsSponsorship: !/^no/i.test(String(get(answers, 'work_authorization', 'us_requires_sponsorship') ?? 'yes')),
  };
}

/** The work-authorization sentence for a role in `country` (US gets the US answer; anything else the Canadian one). */
export function workAuthLine(f: RecruiterFacts, country: string): string {
  const who = f.citizenship ? `${f.citizenship}; ` : '';
  if (country === 'US') return `${who}${f.usNeedsSponsorship ? 'I would need visa sponsorship to work in the US' : 'authorized to work in the US'}`;
  return `${who}authorized to work in Canada${f.canadaNeedsSponsorship ? ' (sponsorship required)' : ' without sponsorship'}`;
}

const squash = (s: string): string => s.toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9&+#]+/g, ' ').trim();

/**
 * `value` (from the model) when it appears word for word in `haystack` (the recruiter's own email) and is short and
 * plain; otherwise null. Keeps model output (and anything an email tried to inject) out of the reply.
 */
export function echoIfPresent(value: string | null | undefined, haystack: string, max = 90): string | null {
  const v = (value ?? '').replace(/\s+/g, ' ').trim();
  if (v.length < 2 || v.length > max || /[<>\[\]{}\\]|https?:/i.test(v)) return null;
  const sv = squash(v);
  return sv.length >= 2 && ` ${squash(haystack)} `.includes(` ${sv} `) ? v : null;
}

/** First name from a display name ("Ranveer Kumar (#TSI3019)" -> "Ranveer"), or null. */
export function firstName(display: string | null | undefined): string | null {
  const w = (display ?? '').replace(/\(.*?\)|<.*?>|"/g, ' ').trim().split(/\s+/)[0] ?? '';
  return /^[A-Za-z][A-Za-z'-]{1,30}$/.test(w) && !/^(the|team|hr|jobs?|careers?|recruit\w*|talent|info|hello|no-?reply)$/i.test(w) ? w[0]!.toUpperCase() + w.slice(1) : null;
}

export interface ReplyInput {
  facts: RecruiterFacts;
  greetName: string | null;
  role: string | null;
  company: string | null;
  /** 'US' | 'CA' | 'other' | 'unknown' — the role's country (picks the work-authorization answer). */
  country: string;
  asks: readonly Ask[];
  /** Questions the files cannot answer; each becomes a line the candidate fills in before sending a draft. */
  openQuestions: readonly string[];
  /** false when no resume is attached (the line about it is left out). */
  resumeAttached: boolean;
}

/** The reply body. With non-routine asks / open questions it carries "[[...]]" lines: a draft only, never sent. */
export function buildReply(r: ReplyInput): string {
  const f = r.facts;
  const about = r.role ? `the ${r.role} role${r.company ? ` with ${r.company}` : ''}` : r.company ? `the opportunity with ${r.company}` : 'this opportunity';
  const lines = [`Hi ${r.greetName ?? 'there'},`, '', `Thank you for reaching out about ${about}. I'm interested and would be glad to learn more.${r.resumeAttached ? ' My resume is attached.' : ''}`];

  const details: string[] = [];
  const asked = new Set(r.asks);
  if (asked.has('current_location') && f.location) details.push(`Current location: ${f.location}`);
  if (asked.has('work_authorization')) details.push(`Work authorization: ${workAuthLine(f, r.country)}`);
  if (asked.has('linkedin') && f.linkedin) details.push(`LinkedIn: ${f.linkedin}`);
  if (asked.has('phone') && f.phone) details.push(`Phone: ${f.phone}`);
  if (asked.has('email') && f.email) details.push(`Email: ${f.email}`);
  for (const a of r.asks) if (!ROUTINE_ASKS.has(a) && a !== 'other') details.push(`[[ANSWER BEFORE SENDING: ${NON_ROUTINE_LABEL[a as keyof typeof NON_ROUTINE_LABEL]}]]`);
  for (const q of r.openQuestions) details.push(`[[ANSWER BEFORE SENDING: ${q.replace(/\s+/g, ' ').slice(0, 200)}]]`);
  if (details.length) lines.push('', 'Here are the details you asked for:', ...details.map((d) => `- ${d}`));

  lines.push('', 'Best regards,', f.name, ...[f.phone, f.email, f.linkedin].filter((x): x is string => !!x));
  return lines.join('\n');
}

/** True when the reply can go out without the candidate: only routine asks, no open questions. */
export function isRoutine(asks: readonly Ask[], openQuestions: readonly string[]): boolean {
  return openQuestions.length === 0 && asks.every((a) => ROUTINE_ASKS.has(a));
}

/** "Re: Re: FW: Python Developer || Mississauga" -> "python developer mississauga". */
export function baseSubject(subject: string): string {
  return subject
    .replace(/^(\s*(re|fw|fwd|aw|tr)\s*(\[\d+\])?\s*:\s*)+/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The e-mail address in a From / Reply-To value, lower-cased, or null. */
export function addressOf(from: string): string | null {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(from) ?? /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24})/.exec(from);
  const a = m?.[1]?.toLowerCase() ?? null;
  return a && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/.test(a) ? a : null;
}

/** Display name in a From value ("Ranveer Kumar (#TSI3019) <ranveer@x.com>" -> "Ranveer Kumar (#TSI3019)"). */
export function displayName(from: string): string | null {
  const n = from.replace(/<[^>]*>/, '').replace(/"/g, '').trim();
  return n && !n.includes('@') ? n : null;
}

/** One conversation: the recruiter's address + the subject without Re:/Fwd: (a re-sent blast joins the same thread). */
export function threadKey(fromAddr: string, subject: string): string {
  return `${fromAddr}|${baseSubject(subject)}`;
}

/** The newest general (not company-tailored) resume PDF in output/, or null. Made by scripts/general-resume.ts. */
export function latestGeneralResume(rootDir: string): string | null {
  const dir = join(rootDir, 'output');
  if (!existsSync(dir)) return null;
  const pdfs = readdirSync(dir)
    .filter((n) => /^cv-.*-general-.*\.pdf$/i.test(n))
    .map((n) => ({ path: join(dir, n), at: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  return pdfs[0]?.path ?? null;
}
