import { z } from 'zod';

// Runtime settings live in the DB `settings` row (editable from the dashboard).
// config/agent.yml (user layer, optional) seeds them on first boot.

export const ScoreWeights = z
  .object({
    cv_match: z.number().min(0),
    north_star: z.number().min(0),
    seniority_fit: z.number().min(0),
    compensation: z.number().min(0),
    growth: z.number().min(0),
    company: z.number().min(0),
    role_quality: z.number().min(0),
    red_flags: z.number().min(0),
  })
  .refine((w) => Object.values(w).reduce((a, b) => a + b, 0) > 0, 'weights must not all be zero');
export type ScoreWeights = z.infer<typeof ScoreWeights>;
export type ScoreDimension = keyof ScoreWeights;

export const AgentSettings = z.object({
  paused: z.boolean().default(false),
  /** Global kill switch checked immediately before any submit click. */
  submitEnabled: z.boolean().default(false),
  /** Approve READY_FOR_REVIEW applications by policy instead of one by one: a found job needs score >= shortlist and a
   *  fresh posting; a pasted link (you chose it) only needs its review package intact. */
  autoApprove: z.boolean().default(false),
  /** 'scored' = found jobs are sorted and scored by the model, and only those >= thresholds.shortlist are applied to.
   *  'all' = every found job that passes the deterministic rules (markets, title filter, pay floor, age) is shortlisted
   *  and applied to, with no model call for triage or evaluation. */
  jobSelection: z.enum(['scored', 'all']).default('scored'),
  /** Jobs posted (or, without a date, first seen) longer ago than this are not applied to. 0 = no limit. */
  maxJobAgeDays: z.number().min(0).default(2),
  /** Show the browser window while the agent submits an approved application (so you can watch). */
  watchSubmissions: z.boolean().default(true),
  schedule: z
    .object({
      mode: z.enum(['manual', 'interval']).default('manual'),
      intervalMinutes: z.number().int().min(15).default(180),
    })
    .default({ mode: 'manual', intervalMinutes: 180 }),
  stages: z
    .object({
      discovery: z.boolean().default(true),
      evaluation: z.boolean().default(true),
      applications: z.boolean().default(false),
    })
    .default({ discovery: true, evaluation: true, applications: false }),
  markets: z
    .object({
      countries: z.array(z.string().length(2)).default(['CA', 'US']),
      allowRemoteGlobal: z.boolean().default(true),
      remotePolicies: z.array(z.enum(['remote', 'hybrid', 'onsite', 'unknown'])).default(['remote', 'hybrid', 'onsite', 'unknown']),
      /** Countries where only remote roles qualify (e.g. US for a Canadian without US work authorization). */
      remoteOnlyCountries: z.array(z.string().length(2)).default([]),
      /** Last-resort countries: a role there qualifies only when the posting says it is open to candidates in Canada,
       *  and it is applied to only when no other application is waiting (e.g. US remote for a Canadian). */
      fallbackCountries: z.array(z.string().length(2)).default([]),
    })
    .default({ countries: ['CA', 'US'], allowRemoteGlobal: true, remotePolicies: ['remote', 'hybrid', 'onsite', 'unknown'], remoteOnlyCountries: [], fallbackCountries: [] }),
  /** Recruiter e-mail (stage recruiter-mail): track each conversation, apply to job links recruiters send, reply. */
  recruiterMail: z
    .object({
      /** Read and track recruiter outreach in Gmail (runs with stages.applications). */
      enabled: z.boolean().default(true),
      /** Send ROUTINE replies on your own: interest + general resume + location / work authorization / LinkedIn /
       *  phone / e-mail, all from config files. Anything else (salary, rate, availability, scheduling, other questions)
       *  becomes a Gmail draft + a "Needs you" task. false = every reply is a draft. */
      autoReply: z.boolean().default(false),
      /** Only reply to and apply for roles the model judges a fit for config/profile.yml (target roles, level,
       *  location). false = act on every recruiter role. */
      onlyFitting: z.boolean().default(true),
      /** Automatic replies per day. 0 = none. */
      maxRepliesPerDay: z.number().int().min(0).default(10),
    })
    .default({ enabled: true, autoReply: false, onlyFitting: true, maxRepliesPerDay: 10 }),
  /** The agent answers every application question itself (answers file, CV, then the LLM); no FIELD_DECISION tasks. */
  autoAnswer: z.object({ enabled: z.boolean().default(true) }).default({ enabled: true }),
  thresholds: z
    .object({
      triageMinRelevance: z.number().min(0).max(100).default(55),
      highPriority: z.number().min(1).max(5).default(4.5),
      shortlist: z.number().min(1).max(5).default(4.0),
      optional: z.number().min(1).max(5).default(3.5),
      rejectAuditRate: z.number().min(0).max(1).default(0.05),
    })
    .default({ triageMinRelevance: 55, highPriority: 4.5, shortlist: 4.0, optional: 3.5, rejectAuditRate: 0.05 }),
  weights: ScoreWeights.default({
    cv_match: 0.25,
    north_star: 0.2,
    seniority_fit: 0.1,
    compensation: 0.1,
    growth: 0.1,
    company: 0.1,
    role_quality: 0.1,
    red_flags: 0.05,
  }),
  budget: z
    .object({
      dailyUsd: z.number().min(0).default(3),
      backfillMaxTriage: z.number().int().min(0).default(300),
      backfillMaxEvaluations: z.number().int().min(0).default(50),
      /** Cap on calls made through the Claude subscription (claude-cli provider), which has
       *  usage windows shared with the user's own Claude Code use. dailyUsd covers API calls. */
      /** 0 = no daily cap (the plan's own usage limit still pauses the agent). */
      dailySubscriptionCalls: z.number().int().min(0).default(300),
      /** Reuse a successful LLM answer for byte-identical input (same prompt, version, model, text) for this many days. 0 = off. */
      cacheDays: z.number().int().min(0).default(14),
    })
    .default({ dailyUsd: 3, backfillMaxTriage: 300, backfillMaxEvaluations: 50, dailySubscriptionCalls: 300, cacheDays: 14 }),
  submissions: z
    .object({
      /** 0 = no daily limit. */
      maxPerDay: z.number().int().min(0).default(5),
      /** 0 = no per-company limit. */
      maxPerCompanyPer30Days: z.number().int().min(0).default(2),
      /** Window (days) the per-company cap counts over. The field name above predates this setting. */
      companyWindowDays: z.number().int().min(1).default(30),
      /** Applications sent inside LinkedIn / Indeed / ZipRecruiter per board per day. 0 = no limit. */
      boardAppliesPerDay: z.number().int().min(0).default(25),
    })
    .default({ maxPerDay: 5, maxPerCompanyPer30Days: 2, companyWindowDays: 30, boardAppliesPerDay: 25 }),
  models: z
    .object({
      /** 'claude-cli' = the user's Claude subscription via headless `claude -p`;
       *  'anthropic-api' = pay-per-token API (needs ANTHROPIC_API_KEY);
       *  'local' = every model call goes to the local Ollama model in documents.ollama (free; never Claude). */
      provider: z.enum(['claude-cli', 'anthropic-api', 'local']).default('claude-cli'),
      fast: z.string().default('claude-haiku-4-5'),
      reasoning: z.string().default('claude-sonnet-5-5'),
      /** Resume / cover-letter / answer generation only. 'ollama' runs that work on a LOCAL model
       *  so candidate text never leaves the machine; strict local-only (no Claude fallback on this
       *  path). Triage/evaluate/search are unaffected and keep using `provider` above.
       *  Default 'claude-cli' preserves existing behaviour until the local model is activated. */
      documents: z
        .object({
          provider: z.enum(['claude-cli', 'ollama']).default('claude-cli'),
          ollama: z
            .object({
              endpoint: z.string().default('http://localhost:11434'),
              /** The writing model (set after benchmarking available local models). */
              model: z.string().default('mistral:7b'),
              /** Vision model used to analyse a reference resume's layout. */
              visionModel: z.string().default('qwen2.5vl:7b'),
              numCtx: z.number().int().positive().default(8192),
              keepAlive: z.string().default('5m'),
            })
            .default({ endpoint: 'http://localhost:11434', model: 'mistral:7b', visionModel: 'qwen2.5vl:7b', numCtx: 8192, keepAlive: '5m' }),
        })
        .default({ provider: 'claude-cli', ollama: { endpoint: 'http://localhost:11434', model: 'mistral:7b', visionModel: 'qwen2.5vl:7b', numCtx: 8192, keepAlive: '5m' } }),
    })
    .default({
      provider: 'claude-cli',
      fast: 'claude-haiku-4-5',
      reasoning: 'claude-sonnet-5-5',
      documents: { provider: 'claude-cli', ollama: { endpoint: 'http://localhost:11434', model: 'mistral:7b', visionModel: 'qwen2.5vl:7b', numCtx: 8192, keepAlive: '5m' } },
    }),
});
export type AgentSettings = z.infer<typeof AgentSettings>;

export function defaultSettings(): AgentSettings {
  return AgentSettings.parse({});
}

/** Resume / cover / answer generation runs on the local Ollama model (documents.provider ollama, or provider local). */
export function documentsAreLocal(s: AgentSettings): boolean {
  return s.models.provider === 'local' || s.models.documents?.provider === 'ollama';
}
