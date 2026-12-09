import { z } from 'zod';

// Application contract. Mirrors application/field-policy.md, now enforced in code.
// Values only ever come from: profile.yml, cv.md, article-digest.md, a human-saved standing
// answer, a human answer, or an LLM draft that passed the fact guard. Never invented.

export const FIELD_CLASSES = [
  'SAFE_AUTOFILL', // direct from profile.yml (name, email, phone, links, city)
  'PROFILE_DERIVED', // explicit, cited derivation from profile
  'CV_DERIVED', // verbatim/cited from cv.md
  'OPEN_QUESTION', // free-text question we may DRAFT from evidence (fact-guarded, reviewed)
  'USER_DECISION', // salary, start date, notice, relocation — human decides (standing answers allowed)
  'LEGAL', // work authorization, sponsorship, declarations — human only (standing answers allowed)
  'DEMOGRAPHIC', // gender, race, veteran, disability — skipped unless the human set a policy
  'FILE_UPLOAD', // resume / cover letter
  'UNKNOWN', // stop and ask
] as const;
export type FieldClass = (typeof FIELD_CLASSES)[number];

/** Classes that can NEVER be auto-filled from a model's judgement. */
export const HUMAN_ONLY_CLASSES: readonly FieldClass[] = ['USER_DECISION', 'LEGAL', 'DEMOGRAPHIC', 'UNKNOWN'];

export const FIELD_TYPES = ['text', 'textarea', 'email', 'tel', 'url', 'number', 'date', 'select', 'multiselect', 'checkbox', 'radio', 'file', 'hidden'] as const;

export const FormField = z.object({
  id: z.string().min(1), // stable ATS field name, e.g. 'question_9577452101' or 'first_name'
  label: z.string(),
  description: z.string().nullable().default(null),
  type: z.enum(FIELD_TYPES),
  required: z.boolean(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).default([]),
  /** Group id when one question has several inputs (e.g. resume file OR resume text). */
  group: z.string().nullable().default(null),
});
export type FormField = z.infer<typeof FormField>;

export const FormSchema = z.object({
  ats: z.enum(['greenhouse', 'lever', 'ashby', 'linkedin', 'indeed', 'ziprecruiter', 'workday', 'eightfold', 'phenom', 'workable', 'gem', 'email', 'generic']),
  jobUrl: z.string().url(),
  applyUrl: z.string().url(),
  source: z.enum(['api', 'html', 'browser']),
  fetchedAt: z.string(),
  fields: z.array(FormField),
});
export type FormSchema = z.infer<typeof FormSchema>;

export const VALUE_SOURCES = ['profile', 'cv', 'digest', 'standing_answer', 'human', 'llm_draft', 'answers_file', 'llm_auto', 'document', 'policy_skip'] as const;
export type ValueSource = (typeof VALUE_SOURCES)[number];

export interface ResolvedField {
  fieldId: string;
  fieldClass: FieldClass;
  /** null = leave empty (optional field) or needs a human (see needsHuman). */
  value: string | null;
  valueSource: ValueSource | null;
  /** Where the value came from, e.g. 'profile.yml:candidate.email' or 'cv.md:L23'. */
  citation: string | null;
  confidence: number; // 0..1
  needsHuman: boolean;
  /** Draft shown to the human for USER_DECISION / OPEN_QUESTION fields; never auto-submitted unless approved. */
  suggestion: string | null;
  reason: string; // why this class / why it needs a human
}

export interface FieldFillResult {
  fieldId: string;
  filled: boolean;
  readBack: string | null; // value read back from the DOM after filling
  error: string | null;
}

export interface Evidence {
  confirmationText: string | null;
  referenceNumber: string | null;
  finalUrl: string;
  screenshotSha: string | null;
  traceSha: string | null;
}

/** Per-ATS adapter. Browser-facing methods take a Playwright Page (typed loosely to keep core dependency-free). */
export interface AtsAdapter {
  readonly ats: FormSchema['ats'];
  /** Detect whether this adapter handles a job/application URL. */
  matches(url: string): boolean;
  /** Read the form definition. Greenhouse: public API (?questions=true) — no browser needed. */
  extractForm(job: { url: string; applicationUrl: string | null; sourceConfig: Record<string, unknown>; sourceJobId: string }): Promise<FormSchema>;
  /** Fill (NO submit). Must stop on CAPTCHA/login and report it instead of working around it. */
  fill(page: unknown, schema: FormSchema, values: ResolvedField[], files: { resumePath: string; coverLetterPath?: string }): Promise<{
    results: FieldFillResult[];
    blocked: null | { kind: 'captcha' | 'auth' | 'unsupported'; detail: string };
  }>;
  /** Submit — ONLY called by the submit stage after approval verification. */
  submit(page: unknown): Promise<void>;
  /** Pre-click check for adapters without a web form (email): a problem string, or null when safe. Default: the page guard. */
  guard?(page: unknown): Promise<string | null>;
  /** Look for confirmation evidence after submit. null = not confirmed. */
  detectOutcome(page: unknown): Promise<Evidence | null>;
  /**
   * After a click without confirmation: the site's own validation messages ("School is required.") when the same
   * form is still on the page with its submit button, i.e. the site refused the form and nothing was sent.
   * Empty = no such evidence.
   */
  formRejected?(page: unknown): Promise<string[]>;
}
