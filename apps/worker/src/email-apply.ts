// Email applications: postings whose only way to apply is "email your résumé to jobs@company.com" (Hacker News
// "Who is hiring", small startups). The planner points such a job at `mailto:<address>`; this adapter then runs
// through the normal pipeline (tailored résumé + cover letter, auto-approve rules, daily caps, approval hash) and
// at submit sends ONE email from the candidate's Gmail with both PDFs attached. The body is a fixed, factual note
// (name, role, contact details): no AI text goes into it. An interrupted send is never retried (UNCONFIRMED).
import { basename } from 'node:path';
import nodemailer from 'nodemailer';
import type { AtsAdapter, Evidence, FormSchema, ResolvedField } from '@career-ops/core';

// ── finding the address in a posting ───────────────────────────────────────────────────────────────────────────

const SKIP_LOCAL = /^(no-?reply|do-?not-?reply|privacy|legal|security|abuse|dpo|gdpr|accommodations?|accessibility|support|help|press|media|sales|billing|unsubscribe|webmaster|postmaster)$/i;
const APPLY_CONTEXT = /\b(apply|applying|application|résumé|resume|cv|send|email|e-mail|reach out|get in touch|contact|interested|hiring|join us)\b/i;
// Free webmail: a company posting that asks for résumés at a personal inbox is a common harvesting pattern. Never sent.
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|aol|icloud|me|mac|proton|protonmail|pm|gmx|mail|yandex|zoho|qq|163|126)\.[a-z.]+$/i;
const PREFERRED_LOCAL = /^(jobs?|careers?|hiring|recruit\w*|talent|apply|applications?|hr|people|work)$/i;

/** "name [at] company [dot] com" / "name (at) company.com" -> name@company.com. */
function deobfuscate(text: string): string {
  return text
    .replace(/\s*[[(<{]\s*at\s*[\])>}]\s*/gi, '@')
    .replace(/\s*[[(<{]\s*dot\s*[\])>}]\s*/gi, '.');
}

/** The address a posting asks applicants to email, or null. Only addresses next to apply/résumé wording count. */
export function findApplyEmail(text: string): string | null {
  const t = deobfuscate(text.replace(/&#x2F;/g, '/').replace(/&#64;|&commat;/g, '@'));
  const found: Array<{ addr: string; score: number }> = [];
  for (const m of t.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g)) {
    const addr = m[0].replace(/\.+$/, '').toLowerCase();
    const [local, domain] = addr.split('@') as [string, string];
    if (SKIP_LOCAL.test(local) || FREE_MAIL.test(domain) || /\.(png|jpe?g|gif|svg|webp)$/i.test(domain) || /example\.(com|org)$/.test(domain)) continue;
    const around = t.slice(Math.max(0, m.index! - 120), m.index! + m[0].length + 60);
    if (!APPLY_CONTEXT.test(around)) continue;
    found.push({ addr, score: (PREFERRED_LOCAL.test(local) ? 2 : 0) + (/\b(apply|resume|résumé|cv)\b/i.test(around) ? 1 : 0) });
  }
  found.sort((a, b) => b.score - a.score);
  return found[0]?.addr ?? null;
}

/** mailto link carrying the job details shown in the email (it is part of the approved package, so they are too). */
export function mailtoUrl(addr: string, job?: { company: string; title: string; url: string }): string {
  if (!job) return `mailto:${addr}`;
  const q = new URLSearchParams({ subject: `Application: ${job.title}`, company: job.company, title: job.title, job: job.url });
  return `mailto:${addr}?${q.toString()}`;
}

function jobOf(url: string): { company: string; title: string; jobUrl: string } {
  const q = new URLSearchParams(url.split('?')[1] ?? '');
  return { company: q.get('company') ?? '', title: q.get('title') ?? '', jobUrl: q.get('job') ?? '' };
}

function addressOf(url: string): string | null {
  const m = /^mailto:([^?]+)/i.exec(url.trim());
  const a = m ? decodeURIComponent(m[1]!).trim().toLowerCase() : '';
  return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/.test(a) ? a : null;
}

// ── sending ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  replyTo: string | null;
  attachments: Array<{ path: string; filename: string }>;
  /** Message-ID of the mail this answers (threads the reply in the recipient's and the candidate's inbox). */
  inReplyTo?: string;
  references?: string;
}
export type MailSender = (mail: OutgoingMail) => Promise<{ messageId: string }>;

/** The mail as a complete RFC 822 message (for saving a draft), From = `from`. */
export async function composeRaw(from: string, m: OutgoingMail): Promise<Buffer> {
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer/index.js');
  return new MailComposer({ from, to: m.to, subject: m.subject, text: m.text, replyTo: m.replyTo ?? undefined, inReplyTo: m.inReplyTo, references: m.references, attachments: m.attachments }).compile().build();
}

/** Gmail SMTP with the same app password the mail reader uses. null when GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD are unset. */
export function loadGmailSender(env: NodeJS.ProcessEnv = process.env): MailSender | null {
  const user = env.GMAIL_IMAP_USER?.trim();
  const pass = env.GMAIL_IMAP_APP_PASSWORD?.replace(/\s+/g, '');
  if (!user || !pass) return null;
  const transport = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } });
  return async (m) => {
    const info = await transport.sendMail({ from: user, to: m.to, subject: m.subject, text: m.text, replyTo: m.replyTo ?? undefined, inReplyTo: m.inReplyTo, references: m.references, attachments: m.attachments });
    return { messageId: String(info.messageId ?? '') };
  };
}

interface EmailRuntime {
  send: MailSender | null;
}
const rt: EmailRuntime = { send: null };
const sender = (): MailSender | null => rt.send ?? (rt.send = loadGmailSender());
export function configureEmailApply(patch: Partial<EmailRuntime>): void {
  Object.assign(rt, patch);
}

// ── adapter ──────────────────────────────────────────────────────────────────────────────────────────────────

interface Pending {
  to: string;
  job: { company: string; title: string; jobUrl: string };
  values: Map<string, string>;
  files: { resumePath: string; coverLetterPath?: string };
  sent?: { messageId: string; at: string };
}
const pending = new WeakMap<object, Pending>();

const FIELDS: FormSchema['fields'] = [
  { id: 'full_name', label: 'Full Name', description: null, type: 'text', required: true, options: [], group: null },
  { id: 'email', label: 'Email', description: null, type: 'email', required: true, options: [], group: null },
  { id: 'phone', label: 'Phone', description: null, type: 'tel', required: false, options: [], group: null },
  { id: 'linkedin', label: 'LinkedIn Profile', description: null, type: 'url', required: false, options: [], group: null },
  { id: 'resume', label: 'Resume', description: null, type: 'file', required: true, options: [], group: null },
  { id: 'cover_letter', label: 'Cover Letter', description: null, type: 'file', required: true, options: [], group: null },
];

/** The fixed email body: who, which role, where it was seen, contact details. Facts only. */
export function emailBody(p: { company: string; title: string; jobUrl: string; name: string; email: string | null; phone: string | null; linkedin: string | null }): string {
  const lines = [
    `Hello ${p.company} team,`,
    '',
    `I'd like to apply for the ${p.title} role${p.jobUrl ? ` (${p.jobUrl})` : ''}. My résumé and a cover letter are attached.`,
    '',
    'Thank you for your time,',
    p.name,
    ...[p.email, p.phone, p.linkedin].filter((x): x is string => !!x && x !== 'none'),
  ];
  return lines.join('\n');
}

export const emailAdapter: AtsAdapter = {
  ats: 'email',

  matches(url: string): boolean {
    return addressOf(url) !== null;
  },

  async extractForm(job): Promise<FormSchema> {
    const to = addressOf(job.applicationUrl ?? job.url);
    if (!to) throw new Error(`no email address to apply to in ${job.applicationUrl ?? job.url}`);
    return { ats: 'email', jobUrl: job.url, applyUrl: job.applicationUrl ?? mailtoUrl(to), source: 'api', fetchedAt: new Date().toISOString(), fields: FIELDS.map((f) => ({ ...f })) };
  },

  async fill(page, schema, values: ResolvedField[], files) {
    const to = addressOf(schema.applyUrl);
    if (!to) return { results: [], blocked: { kind: 'unsupported', detail: `not an email address: ${schema.applyUrl}` } };
    const v = new Map<string, string>();
    for (const r of values) if (r.value !== null && !r.needsHuman) v.set(r.fieldId, r.value);
    pending.set(page as object, { to, job: jobOf(schema.applyUrl), values: v, files });
    const results = schema.fields.map((f) => {
      const val = v.get(f.id) ?? null;
      if (val === null) return { fieldId: f.id, filled: false, readBack: null, error: null };
      const rb = f.type === 'file' ? basename(f.id === 'cover_letter' ? files.coverLetterPath ?? val : files.resumePath || val) : val;
      return { fieldId: f.id, filled: true, readBack: rb, error: null };
    });
    return { results, blocked: null };
  },

  async guard(page) {
    const p = pending.get(page as object);
    if (!p) return 'nothing was prepared for this email';
    if (!sender()) return 'Gmail sending is not configured (GMAIL_IMAP_USER / GMAIL_IMAP_APP_PASSWORD)';
    if (!p.files.resumePath) return 'no résumé to attach';
    if (!p.values.get('full_name')) return 'no candidate name';
    return null;
  },

  async submit(page) {
    const p = pending.get(page as object);
    const send = sender();
    if (!p || !send) throw Object.assign(new Error('email not prepared or sender missing'), { name: 'SubmitGuardError' });
    const name = p.values.get('full_name')!;
    const attachments = [{ path: p.files.resumePath, filename: basename(p.files.resumePath) }];
    if (p.files.coverLetterPath) attachments.push({ path: p.files.coverLetterPath, filename: basename(p.files.coverLetterPath) });
    const res = await send({
      to: p.to,
      subject: `Application: ${p.job.title || 'open role'} — ${name}`,
      text: emailBody({ company: p.job.company || 'hiring', title: p.job.title || 'open', jobUrl: p.job.jobUrl, name, email: p.values.get('email') ?? null, phone: p.values.get('phone') ?? null, linkedin: p.values.get('linkedin') ?? null }),
      replyTo: p.values.get('email') ?? null,
      attachments,
    });
    p.sent = { messageId: res.messageId, at: new Date().toISOString() };
  },

  async detectOutcome(page): Promise<Evidence | null> {
    const p = pending.get(page as object);
    if (!p?.sent) return null;
    return { confirmationText: `Email sent to ${p.to}`, referenceNumber: p.sent.messageId || null, finalUrl: mailtoUrl(p.to), screenshotSha: null, traceSha: null };
  },
};
