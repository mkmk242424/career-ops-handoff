// Inbox sorter: decides, from plain rules (no model), whether an email is about a job application the candidate sent,
// what kind it is, and which company it is from. Used by the worker's inbox scan and the dashboard's Email tracker.

export const INBOX_CATEGORIES = ['confirmation', 'rejection', 'interview', 'assessment', 'offer'] as const;
export type InboxCategory = (typeof INBOX_CATEGORIES)[number];

export interface InboxHeader {
  from: string;
  subject: string;
}

/** Applicant-tracking systems and job boards that send application mail on an employer's behalf. */
const ATS_SENDER = /greenhouse|lever\.co|ashbyhq|myworkday|workday\.com|smartrecruiters|icims|phenom|eightfold|successfactors|jobvite|bamboohr|workable|recruitee|teamtailor|breezy|applytojob|clearcompany|brassring|talentnest|dover\.com|gem\.com|hibob|applicantemails|jobs-noreply@linkedin|indeedapply|taleo|rippling|pinpointhq|recruiterbox/i;

/** Job alerts, digests, newsletters and marketing: never about an application that was sent. */
const NOISE_SENDER = /jobalerts?-noreply|jobalert\.|alerts@|phil@ziprecruiter|messages-noreply@linkedin|notifications-noreply@linkedin|messaging-digest|invitations@linkedin|hit-reply@linkedin|newsletter|notifications@us\.greenhouse-jobs|handshake|seekerteam@ziprecruiter/i;
const NOISE_SUBJECT = /\bis hiring\b|are hiring|job is a match|apply now|top applicant|invited to apply|you may be a fit|jobs? for you|new jobs?\b|job alert|still interested|check out this|webinar|salary guide|newsletter|dream job|personal loan/i;

/** One-time codes and account plumbing: human checks, never read. */
const PLUMBING_SUBJECT = /security code|verification code|one-time (?:pass)?code|verify your|sign-in link|account is ready|registration has been confirmed|reset your password|self-identification|application is incomplete|complete your application/i;

const JOB_SUBJECT = /\b(?:appl(?:y|ied|ication|ying)|interview|candidate|candidacy|received your resume|next steps?|recruiting process|update from|thank you for your interest)/i;

/** Sender and subject suggest application mail, so the body is worth downloading. */
export function mayBeApplicationMail(h: InboxHeader): boolean {
  if (PLUMBING_SUBJECT.test(h.subject) || NOISE_SENDER.test(h.from) || NOISE_SUBJECT.test(h.subject)) return false;
  return ATS_SENDER.test(h.from) || JOB_SUBJECT.test(h.subject);
}

const CONFIRM = /thank(?:s| you) for (?:applying|your (?:application|interest in (?:joining|working|the|our|a)))|(?:we(?:'|’)?(?:ve| have)?|has) received your (?:job )?(?:application|resume)|taking the time to apply|you have successfully applied|application (?:has been |was |is )?(?:received|submitted|sent)|your application was sent to|successfully (?:applied|submitted)|thanks for your application|we(?:'|’)ll review your application|application confirmation/i;

const REJECT = /not (?:be )?(?:moving|proceeding|progressing|going|advancing) (?:forward|ahead|further)|(?:decided|chosen|elected) (?:not )?to (?:move forward|proceed|pursue|go|continue|advance) (?:with )?(?:other|another|different|candidates)|(?:mov(?:e|ing)|proceed(?:ing)?|go(?:ing)?) (?:forward|ahead) with (?:other|another|different|candidates)|pursu(?:e|ing) other (?:candidates|applicants)|other (?:candidates|applicants) (?:whose|who|that)|(?:have|has|was|were|been) not (?:been )?(?:selected|successful|shortlisted)|not selected (?:for|to)|unable to (?:offer you|move forward|proceed|progress)|will not be (?:moving|proceeding|advancing|progressing|pursuing|considered)|won(?:'|’)?t be (?:moving|proceeding|advancing|progressing)|not (?:to )?(?:move|proceed|progress) (?:forward )?with your (?:application|candidacy|candidature)|position has (?:now |already )?been filled|no longer (?:under consideration|being considered|considering your)|regret to inform|decided not to (?:move|proceed|progress|advance)|we(?:'|’)?(?:ve| have) decided to (?:close|not)|not a (?:match|fit) (?:for|at) this time|don(?:'|’)?t have any open (?:roles|positions)|no open (?:roles|positions)|unfortunately,? at this time|unfortunately,? (?:we (?:have|will|are unable to (?:offer|move|proceed))|your (?:application|profile|candidacy)|you (?:have|were) not|after)/i;

const OFFER = /pleased to (?:offer|extend)|delighted to (?:offer|extend)|offer letter|offer of employment|(?:extend|extending|make|making) you an offer|formal offer|your offer (?:from|with|of)/i;

const INTERVIEW_SUBJECT = /interview (?:confirmation|reminder|invitation|invite|request|scheduled|details|with)|invit(?:e|ation) to (?:an? )?interview|schedule (?:your|an|a) (?:interview|call|chat)/i;
const INTERVIEW_BODY = /(?:schedule|book|set up|arrange|find) (?:a |an |your |some )?(?:time|call|interview|chat|conversation|meeting) (?:with|to|for|on|that|at)|invite you to (?:a |an |the )?(?:\w+ ){0,2}(?:interview|call|chat|conversation)|your interview (?:is|has been|with|on)|interview (?:is |has been )?(?:scheduled|confirmed)|(?:like|love) to (?:schedule|set up|invite you|speak with you|chat with you|meet with you)|share your availability|your availability (?:for|to|this|next)|phone screen|next (?:step|stage) (?:is|will be|would be) (?:a|an) (?:\w+ ){0,3}(?:interview|call|chat|conversation)/i;

const ASSESSMENT = /(?:complete|take|finish|submit) (?:the |an |a |our |this |your )?(?:online |technical |coding |skills? |short |video |take-?home )*(?:assessment|test|challenge|exercise|assignment)|hackerrank|codility|codesignal|take-?home (?:assignment|test|challenge|exercise|project)|(?:online|technical|coding) assessment/i;

const JOB_CONTEXT = /application|applied|applying|candidacy|candidate|position|\brole\b|recruit|hiring|resume|opportunity|interview|talent acquisition/i;

/** Conditional clauses ("if you are not selected ...") must not read as a decision. */
const stripConditionals = (s: string): string => s.replace(/\b(?:if|should|whether|in case|unless|even if)\b[^.!?\n]{0,220}/gi, ' ');

/**
 * What kind of application email this is, or null when it is not one (alerts, outreach, newsletters, codes).
 * `text` is the plain body; only the first few thousand characters matter.
 */
export function classifyInboxMail(m: InboxHeader & { text: string }): InboxCategory | null {
  if (!mayBeApplicationMail(m)) return null;
  const body = m.text.slice(0, 6000);
  const all = `${m.subject}\n${body}`;
  if (!JOB_CONTEXT.test(all)) return null;
  const decisive = stripConditionals(all);
  if (REJECT.test(decisive)) return 'rejection';
  // A confirmation's boilerplate often describes later stages ("our interview process", "if we make you an offer"), so
  // an email whose subject is a plain receipt stays a receipt.
  const confirmSubject = CONFIRM.test(m.subject) || /application (?:received|submitted)/i.test(m.subject);
  if (!confirmSubject && OFFER.test(decisive)) return 'offer';
  if (INTERVIEW_SUBJECT.test(m.subject)) return 'interview';
  if (!confirmSubject && ASSESSMENT.test(decisive)) return 'assessment';
  if (!confirmSubject && INTERVIEW_BODY.test(decisive)) return 'interview';
  if (confirmSubject || CONFIRM.test(all)) return 'confirmation';
  return null;
}

const decode = (s: string): string =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"');

/** HTML entities decoded (job boards leave "&#8211;" in titles). */
export const decodeEntities = decode;

/** Lower-case company name without legal suffixes and punctuation: the key that groups one employer's mail. */
export function companyKey(name: string): string {
  return decode(name)
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|co|technologies|technology|group|holdings|plc|gmbh|the|canada)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const tidy = (s: string): string =>
  decode(s)
    .replace(/[​-‏‪-‮⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})]+$/gu, '')
    .trim();

/** Names a sender uses that are the mail system, not the employer. */
const GENERIC_SENDER = /^(?:indeed apply|workable|greenhouse|mygreenhouse|lever|ashby|linkedin|indeed|ziprecruiter|workday|no-?reply|noreply|do not reply|donotreply|notifications?|careers?|recruiting|talent|hiring|jobs?|hr|team|support|info)$/i;
const SENDER_SUFFIX = /\s*(?:@ icims|\(via [^)]*\)|'s hiring team|’s hiring team|hiring team|talent acquisition(?: group| team)?|talent team|recruiting team|recruitment team|recruiting|recruitment|careers|workday|team|talent|hr)\s*$/i;

const SUBJECT_COMPANY: readonly RegExp[] = [
  /application was sent to (.+)$/i,
  /application (?:to|for) .+? at (.+)$/i,
  /thank(?:s| you) for (?:applying|your application|your interest) (?:to join|to|at|with|in) (.+)$/i,
  /thank(?:s| you) for your application with (.+)$/i,
  /(?:update on|regarding|about) your application (?:to|at|with) (.+)$/i,
  /your application (?:to|at|with) (.+)$/i,
  /^(.+?) (?:has received your application|application update|interview (?:confirmation|reminder|invitation))/i,
  /^update from ([^/|]+)/i,
  /^(.+?) - (?:thanks for your application|update on your application|thank you for applying)/i,
  /update on your (.+?) application/i,
  /career at (.+?)(?: -|$)/i,
  /your application\s*[–—-]\s*(.+)$/i,
  /application was viewed by (.+)$/i,
];

/** A role title, not an employer ("Thanks for applying to Senior Software Engineer"). */
const LOOKS_LIKE_ROLE = /\b(?:engineer|developer|architect|scientist|analyst|manager|designer|specialist|consultant|intern|lead|director|administrator|programmer)\b/i;

/** The employer an application email is from: the subject first, then the sender's name, then its domain. */
export function extractCompany(h: InboxHeader & { text?: string }): string | null {
  const subject = tidy(h.subject.replace(/^(?:re|fwd?):\s*/i, ''));
  for (const re of SUBJECT_COMPANY) {
    const hit = tidy(
      tidy(re.exec(subject)?.[1] ?? '')
        .replace(/\s+(?:-|–|\|).*$/, '')
        .replace(/^.*\b(?:position|role|job) (?:at|with) /i, '')
        .replace(SENDER_SUFFIX, ''),
    );
    if (hit && hit.length <= 60 && !LOOKS_LIKE_ROLE.test(hit) && !/\b(?:application|applying|thank)/i.test(hit)) return hit;
  }
  let name = tidy(h.from.split('<')[0] ?? '').replace(/^WorkdayDoNotReply\s+/i, '');
  for (let i = 0; i < 3; i++) name = tidy(name.replace(SENDER_SUFFIX, ''));
  const domain = /@([a-z0-9.-]+)/i.exec(h.from)?.[1]?.toLowerCase() ?? '';
  const ownDomain = !!domain && !ATS_SENDER.test(domain) && !/gmail|outlook|yahoo|hotmail|linkedin|indeed|ziprecruiter|oraclecloud|\.email\./.test(domain);
  const parts = domain.split('.');
  const core = ownDomain ? (parts.length >= 2 ? parts[parts.length - 2]! : parts[0]!) : '';
  const usable = !!name && !GENERIC_SENDER.test(name) && !name.includes('@');
  if (usable) {
    // A recruiter writing from the employer's own domain ("Jane Doe <jane@acme.com>"): the domain names the employer.
    const squashed = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const related = !core || squashed.includes(core) || core.includes(squashed) || name.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 4 && core.includes(w));
    if (related) return name;
  }
  const body = (h.text ?? '').slice(0, 3000);
  const fromBody =
    /(?:position|role|opening|opportunity|applying|application|interest in working) (?:at|with) ([A-Z0-9][\w&'’-]*(?:\.\w+)*(?: [A-Z0-9][\w&'’-]*(?:\.\w+)*){0,3})/.exec(body)?.[1] ??
    /([A-Z][\w&'’-]*(?:\.\w+)*(?: [A-Z][\w&'’-]*(?:\.\w+)*){0,3}) (?:Recruiting|Talent Acquisition|Hiring|Talent|Careers) Team/.exec(body)?.[1] ??
    // Workday sends as <tenant@myworkday.com>: the tenant is the employer.
    /<([a-z0-9-]{3,})@(?:otp\.)?myworkday\.com>/i.exec(h.from)?.[1];
  // "at The ..." / "with Global ..." capture a stray leading word, not an employer.
  const bodyName = tidy((fromBody ?? '').replace(/^(?:the|our|this|your|a|an)s+/i, ''));
  if (bodyName.length >= 3 && !LOOKS_LIKE_ROLE.test(bodyName) && !/^(?:the|our|this|your|global|team|company|us|we)$/i.test(bodyName)) return bodyName;
  if (core.length >= 2) return core.charAt(0).toUpperCase() + core.slice(1);
  return usable ? name : null;
}

export type InboxBucket = 'got' | 'interviewing' | 'rejected' | 'waiting';

/**
 * Where one employer stands, from the kinds of mail it sent (oldest first): an offer wins; otherwise the latest
 * decisive email (rejection, interview, assessment) decides; with only confirmations it is still waiting.
 */
export function inboxBucket(categories: readonly string[]): InboxBucket {
  if (categories.includes('offer')) return 'got';
  for (let i = categories.length - 1; i >= 0; i--) {
    const c = categories[i];
    if (c === 'rejection') return 'rejected';
    if (c === 'interview' || c === 'assessment') return 'interviewing';
  }
  return 'waiting';
}
