// Deterministic fact guard. Everything generated about the candidate (resume bullets, summary,
// cover letter, drafted answers) must be supported by the candidate's own sources: cv.md,
// config/profile.yml (minus compensation) and article-digest.md.
//
// Design bias: FALSE POSITIVES (flagging a faithful sentence) are acceptable; FALSE NEGATIVES
// (letting through a fabricated metric / employer / credential / tool) are not. When in doubt, flag.
//
// What is checked (each extracted claim must appear in the corpus):
//   number     percentages, money, multipliers ("3x"), durations ("5+ years"), other numbers with their
//              unit word ("500 TB", "10,000 users"), vague quantifiers ("doubled", "decade", "millions")
//   date       years, "Month YYYY" pairs, graduation-style years (must sit next to education text in the corpus)
//   credential degrees / certifications / awards ("BSc", "PhD", "AWS Certified ...", "Bachelor of Science")
//   entity     every capitalised token (orgs, products, tools, acronyms) plus a curated lowercase tech lexicon
//
// A duration claim gets a second, stricter test: "N years" / "N+ years" may not exceed the months the candidate's
// own role dates support for the subject of the sentence (all roles when it names no subject). The CV repeating its
// own "4+ years" is not evidence for "6 years"; the dates are. See lib/experience.ts.
//
// Allowlist (never flagged): the target company and job title words, common English words, month/weekday names,
// a few generic closing/greeting terms. The job posting text (`jdText`) may allow ENTITIES ONLY (an employer's own
// product names) and never numbers, dates, credentials or well-known tech tools: a posting that mentions
// Kubernetes does not make "I built Kubernetes clusters" true.

import { claimSubject, claimedYears, parseCvExperience, subjectWords, yearsForSubject, type CvExperience } from './experience.ts';
import type { Fact } from './facts.ts';

export interface FactGuardFinding {
  token: string;
  kind: 'number' | 'date' | 'entity' | 'credential';
  context: string;
}

export interface FactGuardReport {
  ok: boolean;
  unsupported: FactGuardFinding[];
  checkedAt: string;
}

export interface FactCorpus {
  /** Canonical word list joined by single spaces and padded: ' node js typescript '. */
  phrases: string;
  words: Set<string>;
  /** Fact keys (see extractFacts) present in the candidate's sources. */
  keys: Set<string>;
  /** year -> true when the year sits within ~120 chars after education wording in the source. */
  eduYears: Set<string>;
  /** Lowercased raw text, for lowercase lexicon checks. */
  raw: string;
  /** cv.md's roles with their date ranges: "N years" claims may not exceed what these support. */
  experience: CvExperience;
  /** Confirmed gap-interview facts (a fact names the employer it belongs to). */
  facts: Fact[];
}

export interface FactGuardOptions {
  /** Target company name; its words are allowed as entities. */
  company?: string;
  /** Job title; its words are allowed as entities. */
  jobTitle?: string;
  /** Job posting text: allows entity words only (never numbers/credentials/known tech tools). */
  jdText?: string;
  /** Extra allowed entity terms. */
  allow?: string[];
  /** Restrict the check to some finding kinds (e.g. numbers/dates/credentials against a source bullet). */
  kinds?: ReadonlyArray<FactGuardFinding['kind']>;
}

// ── canonicalisation ────────────────────────────────────────────────────────────────────────────

const stripPlural = (w: string): string => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/** One canonical token: lowercase, possessive stripped, keep letters/digits/#/+ only, plural stripped. */
function canonWord(raw: string): string {
  const w = raw.toLowerCase().replace(/['’]s$/, '').replace(/[^a-z0-9#+]/g, '');
  return stripPlural(w);
}

/** Canonical word list for text, splitting on every non-alphanumeric except # and +. */
function canonWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .split(/[^a-z0-9#+]+/)
    .filter(Boolean)
    .map(stripPlural);
}

function cleanMarkdown(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]{1,3}/g, ' ');
}

function stripContactNoise(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, ' ')
    .replace(/\+?\d?[\s.-]?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g, ' ');
}

// ── lexicons ────────────────────────────────────────────────────────────────────────────────────

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthKey = (m: string): string => m.toLowerCase().slice(0, 3);

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

// Generic, always-allowed words. Deliberately excludes anything that could be an employer or product name.
const COMMON = new Set(
  `
a about above across actually after again against all also always am an and any are as at be because been before being below between both but by
can could did do does doing done down during each either else enough even ever every few for from further get gets given had has have having he her here hers
him his how however i if in into is it its itself just last least less let like likely made make makes many may me might more most much must my myself
need never new no nor not now of off often on once one only onto or other our ours out over own per quite rather really same shall she should since so
some still such than that the their theirs them then there these they this those through to too toward towards under until up upon us use used using very
was we well were what when where whether which while who whom whose why will with within without would yet you your yours
dear hello hi regards sincerely best thanks thank kind warm warmly respectfully cheers team hiring manager recruiter recruiting committee people talent
opportunity role position job company mission product products platform platforms system systems service services solution solutions customer customers
user users client clients business enterprise industry market markets team teams project projects program programs initiative initiatives work working
experience experiences skill skills background career professional professionals engineer engineers engineering developer developers development
software hardware data database databases analytics analysis analyst science computer technology technologies technical tech digital cloud web mobile
application applications app apps api apis backend frontend full stack end machine learning model models training inference pipeline pipelines
workflow workflows automation agent agents agentic production scale scalable reliable reliability quality testing test tests deployment deploy
architecture design designs infrastructure security privacy research safety responsible ethical ethics human humans society impact
senior junior lead contractor specialist
january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday
spring summer fall autumn winter today tomorrow yesterday present current currently
canada canadian ontario toronto english french remote hybrid onsite
built build builds building led lead leads leading developed develop develops developing designed designs designing created create creates creating
implemented implement implements implementing delivered deliver delivers delivering improved improve improves improving reduced reduce reduces reducing
increased increase increases increasing managed manage manages managing owned own owns owning shipped ship ships shipping launched launch launches launching
wrote write writes writing worked works collaborated collaborate collaborates collaborating partnered partner partners partnering drove drive drives driving
automated automate automates automating integrated integrate integrates integrating modernized modernize modernizes modernizing optimized optimize
optimizes optimizing migrated migrate migrates migrating deployed deploys analyzed analyze analyzes analyzing enabled enable enables enabling
established establish establishes establishing streamlined streamline streamlines streamlining architected architect architects architecting
spearheaded spearhead spearheads spearheading mentored mentor mentors mentoring maintained maintain maintains maintaining supported support supports supporting
resolved resolve resolves resolving diagnosed diagnose diagnoses diagnosing executed execute executes executing coordinated coordinate coordinates
translated translate translates translating transformed transform transforms transforming identified identify identifies identifying evaluated evaluate
evaluates evaluating tested tests tuned tune tunes tuning trained train trains monitored monitor monitors monitoring documented document documents documenting
refactored refactor refactors refactoring contributed contribute contributes contributing introduced introduce introduces introducing applied apply applies applying
proven strong hands-on handson practical real realworld real-world end-to-end endtoend cross crossfunctional cross-functional stakeholder stakeholders
agile scrum kanban devops mlops llmops ci cd cicd ai ml llm llms rag nlp ui ux qa sql nosql rest restful http https json yaml html css xml sdk cli ide
i'm i've i'd i'll
`
    .split(/\s+/)
    .filter(Boolean)
    .map(canonWord),
);

// Lowercase / mixed-case tech terms that are fabrication-prone. If present in the output they must be in the corpus.
// Entries are canonical words (see canonWord): lowercase, no punctuation, plural stripped.
const TECH_LEXICON = new Set(
  `
kubernete k8s docker terraform ansible jenkins gitlab bitbucket circleci argocd istio nginx tomcat
pytorch tensorflow keras scikit sklearn pandas numpy scipy jax xgboost lightgbm huggingface langchain langgraph llamaindex llama
openai anthropic claude gemini gpt chatgpt copilot mistral cohere bedrock sagemaker azure gcp aws lambda fargate dynamodb redshift kinesis
snowflake databricks bigquery dbt airflow dagster prefect kafka rabbitmq pulsar flink spark pyspark hadoop hive presto trino
redis memcached elasticsearch opensearch solr mongodb mongo cassandra couchbase neo4j postgres postgresql mysql mariadb sqlite oracle mssql cockroachdb
pinecone weaviate qdrant milvus pgvector faiss
graphql grpc protobuf websocket webrtc
react angular vue svelte nextjs nuxt remix gatsby redux webpack vite rollup babel eslint prettier jest vitest mocha cypress playwright selenium puppeteer storybook
django flask fastapi rails laravel springboot nestjs koa fastify
typescript javascript python java kotlin scala golang ruby php perl haskell elixir erlang clojure csharp fsharp cpp
ios android flutter reactnative xamarin unreal
tableau looker powerbi grafana prometheus splunk newrelic pagerduty opentelemetry kibana
stripe twilio sendgrid shopify salesforce hubspot workday servicenow jira confluence asana figma
github git linux ubuntu debian macos
okta auth0 keycloak
mlflow kubeflow wandb dask
supabase firebase vercel netlify heroku cloudflare digitalocean
`
    .split(/\s+/)
    .filter(Boolean)
    .map(canonWord),
);

// Words that need a corpus match even in lowercase because they imply quantity or scale.
const QUANT_WORDS = ['doubled', 'tripled', 'quadrupled', 'tenfold', 'twofold', 'threefold', 'halved', 'decade', 'decades', 'millions', 'billions', 'thousands', 'hundreds', 'dozens', 'zero-downtime', 'five-nines'];

const TITLE_WORDS = ['director', 'vp', 'vice president', 'president', 'chief', 'cto', 'ceo', 'cfo', 'coo', 'cio', 'founder', 'co-founder', 'cofounder', 'principal', 'head', 'owner', 'partner'];

const CRED_ACRONYMS = [
  'BSc', 'B.Sc', 'B.Sc.', 'MSc', 'M.Sc', 'M.Sc.', 'BEng', 'B.Eng', 'MEng', 'M.Eng', 'PhD', 'Ph.D', 'Ph.D.', 'MBA', 'M.B.A', 'BA', 'B.A.', 'MA', 'M.A.', 'BS', 'B.S.', 'MS', 'M.S.',
  'PMP', 'CISSP', 'CISM', 'CISA', 'CPA', 'CFA', 'CCNA', 'CCNP', 'CKA', 'CKAD', 'CKS', 'CSM', 'PSM', 'OSCP', 'P.Eng', 'PEng', 'ITIL', 'SAFe', 'CEH', 'GCP-ACE',
];
const CRED_WORD_RE = /\b(bachelor(?:'s|s)?|master(?:'s)?(?= (?:of|degree|in)\b)|masters(?= (?:degree|in|of)\b)|doctorate|doctoral|diploma|certificate|certified|certification|certifications|licen[sc]ed|accredited|honou?rs|scholarship|fellowship|patent(?:ed|s)?|dean'?s list|valedictorian|summa cum laude|magna cum laude|cum laude|award(?:ed|s)?|award-winning|publications?|peer-reviewed)\b/gi;

const EDU_WORDS = /\b(universit\w*|college|bachelor\w*|b\.?sc|m\.?sc|ph\.?d|degree|diploma|school|institute|graduat\w*|minor|major|studies|study|studied)\b/i;
const EDU_CONTEXT_RE = /\b(graduat\w*|degree|bachelor\w*|master\w*|b\.?sc|m\.?sc|ph\.?d|diploma|class of|alumn\w*|studied|earned|completed (?:my|a|an|the) \w+|enrolled)\b/i;

// ── number words ─────────────────────────────────────────────────────────────────────────────────

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
};
const NUMBER_WORD_RE = Object.keys(NUMBER_WORDS).join('|');

function toNum(s: string): number {
  return Number(s.replace(/,/g, ''));
}
const numKey = (n: number): string => String(Math.round(n * 1e6) / 1e6);

const UNIT_ALIASES: Record<string, string> = {
  year: 'year', years: 'year', yr: 'year', yrs: 'year',
  month: 'month', months: 'month', mo: 'month', mos: 'month',
  week: 'week', weeks: 'week', day: 'day', days: 'day',
  hour: 'hour', hours: 'hour', hr: 'hour', hrs: 'hour',
  minute: 'minute', minutes: 'minute', min: 'minute', mins: 'minute',
};

const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

// ── fact extraction ──────────────────────────────────────────────────────────────────────────────

export interface ExtractedFact {
  kind: 'number' | 'date';
  /** Text as written, for reporting. */
  token: string;
  /** The claim is supported when ANY alternative key list is fully present in the corpus. */
  alts: string[][];
  index: number;
  /** Year facts that sit in graduation/degree wording in the output. */
  eduContext?: boolean;
}

// Function words that can follow a number without being its unit.
const FOLLOW_STOP = new Set(
  'a an the and or of to in on at for with by as is are was were from that which who this these those it its their our my your i we you they he she be been has have had will would can could may might should must than then also but not no so if when while per over under about around nearly almost roughly approximately more most less'
    .split(' ')
    .map(canonWord),
);

const blank = (s: string, start: number, len: number): string => s.slice(0, start) + ' '.repeat(len) + s.slice(start + len);

/**
 * Extract numeric / date claims. Each fact lists `alts`: the claim is supported if the corpus contains
 * every key of at least one alternative. The same extractor runs over the corpus (every alternative's keys
 * of a corpus fact are added as `provides`).
 */
export function extractFacts(rawText: string): { facts: ExtractedFact[]; provides: string[] } {
  let t = cleanMarkdown(stripContactNoise(rawText));
  const facts: ExtractedFact[] = [];
  const provides: string[] = [];
  const add = (kind: 'number' | 'date', token: string, index: number, alts: string[][], provide: string[], eduContext?: boolean): void => {
    facts.push({ kind, token, alts, index, ...(eduContext ? { eduContext } : {}) });
    provides.push(...provide);
  };
  const eduAt = (index: number, len: number): boolean => EDU_CONTEXT_RE.test(t.slice(Math.max(0, index - 70), index + len + 30));
  const consume = (re: RegExp, fn: (m: RegExpExecArray) => void): void => {
    let m: RegExpExecArray | null;
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    const spans: Array<[number, number]> = [];
    while ((m = r.exec(t))) {
      fn(m);
      spans.push([m.index, m[0].length]);
      if (m[0].length === 0) r.lastIndex++;
    }
    for (const [s, l] of spans) t = blank(t, s, l);
  };

  // money: $2M, $1,500, CAD 2 million, 2 million dollars
  consume(/(?:US|CA|C|A)?\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k|mm|m|bn|b|thousand|million|billion)?(?![A-Za-z])/gi, (m) => {
    const v = toNum(m[1]!) * (m[2] ? (SCALE[m[2].toLowerCase()] ?? 1) : 1);
    add('number', m[0], m.index, [[`money:${numKey(v)}`]], [`money:${numKey(v)}`, `num:${numKey(toNum(m[1]!))}`]);
  });
  consume(/(\d[\d,]*(?:\.\d+)?)\s?(k|mm|m|bn|b|thousand|million|billion)?\s?(?:usd|cad|eur|gbp|dollars?|euros?|pounds?)\b/gi, (m) => {
    const v = toNum(m[1]!) * (m[2] ? (SCALE[m[2].toLowerCase()] ?? 1) : 1);
    add('number', m[0], m.index, [[`money:${numKey(v)}`]], [`money:${numKey(v)}`, `num:${numKey(toNum(m[1]!))}`]);
  });

  // percentages
  consume(new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s?(?:%|percent\\b|per cent\\b|pct\\b)`, 'gi'), (m) => {
    const k = `pct:${numKey(toNum(m[1]!))}`;
    add('number', m[0], m.index, [[k]], [k, `num:${numKey(toNum(m[1]!))}`]);
  });
  consume(new RegExp(`\\b(${NUMBER_WORD_RE})(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?\\s(?:percent|per cent)\\b`, 'gi'), (m) => {
    const k = `pct:${numKey(NUMBER_WORDS[m[1]!.toLowerCase()]!)}`;
    add('number', m[0], m.index, [[k]], [k]);
  });

  // multipliers: 3x, 10×, 2.5x
  consume(/(?<![\w.])(\d+(?:\.\d+)?)\s?[x×](?![A-Za-z0-9])/gi, (m) => {
    const k = `mult:${numKey(toNum(m[1]!))}`;
    add('number', m[0], m.index, [[k]], [k, `num:${numKey(toNum(m[1]!))}`]);
  });

  // month + year (dates)
  consume(new RegExp(`\\b(${MONTH_RE})\\.?,?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?((?:19|20)\\d{2})\\b`, 'gi'), (m) => {
    const mk = `my:${monthKey(m[1]!)}|${m[2]}`;
    add('date', m[0], m.index, [[mk]], [mk, `year:${m[2]}`], eduAt(m.index, m[0].length));
  });
  // numeric dates 2023-08, 08/2023
  consume(/\b((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])\b/g, (m) => {
    const mk = `my:${MONTHS[Number(m[2]) - 1]!.slice(0, 3)}|${m[1]}`;
    add('date', m[0], m.index, [[mk]], [mk, `year:${m[1]}`], eduAt(m.index, m[0].length));
  });
  consume(/\b(0?[1-9]|1[0-2])[-/]((?:19|20)\d{2})\b/g, (m) => {
    const mk = `my:${MONTHS[Number(m[1]) - 1]!.slice(0, 3)}|${m[2]}`;
    add('date', m[0], m.index, [[mk]], [mk, `year:${m[2]}`], eduAt(m.index, m[0].length));
  });
  // bare years
  consume(/(?<![\d.,$])\b((?:19[5-9]|20[0-4])\d)\b(?![\d,%])/g, (m) => {
    const k = `year:${m[1]}`;
    const f: ExtractedFact = { kind: 'date', token: m[0], alts: [[k]], index: m.index };
    f.eduContext = EDU_CONTEXT_RE.test(t.slice(Math.max(0, m.index - 70), m.index + m[0].length + 30));
    facts.push(f);
    provides.push(k);
  });

  // durations: 5+ years, 3-year, 18 months, 240 hours
  consume(/(\d+(?:\.\d+)?)(\+)?\s?[- ]?(years?|yrs?|months?|mos?|weeks?|days?|hours?|hrs?|minutes?|mins?)\b/gi, (m) => {
    const n = numKey(toNum(m[1]!));
    const u = UNIT_ALIASES[m[3]!.toLowerCase()]!;
    const plain = `dur:${n}:${u}`;
    const plus = `dur+:${n}:${u}`;
    add('number', m[0], m.index, m[2] ? [[plus]] : [[plain], [plus]], m[2] ? [plus, plain, `num:${n}`] : [plain, `num:${n}`]);
  });
  consume(new RegExp(`\\b(${NUMBER_WORD_RE})(\\+)?[- ](years?|months?|weeks?|days?)\\b`, 'gi'), (m) => {
    const n = numKey(NUMBER_WORDS[m[1]!.toLowerCase()]!);
    const u = UNIT_ALIASES[m[3]!.toLowerCase()]!;
    add('number', m[0], m.index, [[`dur:${n}:${u}`], [`dur+:${n}:${u}`]], [`dur:${n}:${u}`, `num:${n}`]);
  });

  // other numbers with optional unit word: 500 TB, 10,000 users, 3 teams, 2.0
  consume(/(?<![\w.$#-])(\d[\d,]*(?:\.\d+)?)(\+)?(?:\s?([A-Za-z][A-Za-z']*))?/g, (m) => {
    const n = numKey(toNum(m[1]!));
    const follower = m[3] ? canonWord(m[3]) : '';
    const before = t.slice(Math.max(0, m.index - 30), m.index);
    const prevWord = /([A-Za-z][A-Za-z0-9.+#]*)\s?$/.exec(before)?.[1] ?? '';
    const prevIdx = before.length - (/([A-Za-z][A-Za-z0-9.+#]*)\s?$/.exec(before)?.[0].length ?? 0);
    const versionLike =
      m[1]!.includes('.') ||
      (/^[A-Z]/.test(prevWord) && !COMMON.has(canonWord(prevWord)) && !atSentenceStart(t, m.index - before.length + prevIdx));
    const stop = !follower || FOLLOW_STOP.has(follower) || follower.length < 2;
    const valueKey = `num:${n}`;
    const provide = [valueKey];
    if (follower && !stop) provide.push(`pair:${n}|${follower}`);
    const alts = stop || versionLike ? [[valueKey]] : [[`pair:${n}|${follower}`]];
    if (m[2]) {
      // "50+ engineers": a plus claims "at least": needs the literal plus
      alts.forEach((a) => a.push(`plus:${n}`));
      provide.push(`plus:${n}`);
    }
    add('number', m[0].trim(), m.index, alts, provide);
  });

  return { facts, provides };
}

// ── corpus ────────────────────────────────────────────────────────────────────────────────────────

/** Remove the top-level `compensation:` block: salary figures must not support achievement claims. */
export function stripCompensation(profileYaml: string): string {
  const lines = profileYaml.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^[A-Za-z_][\w-]*:/.test(line)) skipping = /^compensation:/.test(line);
    if (!skipping) out.push(line);
  }
  return out.join('\n');
}

export function buildFactCorpus(src: { cv: string; profileYaml?: string | null; digest?: string | null; facts?: readonly Fact[] }): FactCorpus {
  const combined = [src.cv, src.profileYaml ? stripCompensation(src.profileYaml) : '', src.digest ?? ''].filter(Boolean).join('\n\n');
  const text = cleanMarkdown(combined);
  const words = new Set<string>();
  for (const tok of text.split(/[\s,;:()[\]{}"|]+/).filter(Boolean)) {
    const squashed = canonWord(tok);
    if (squashed) words.add(squashed);
    for (const part of canonWords(tok)) words.add(part);
  }
  for (const w of canonWords(text)) words.add(w);
  const phrases = ` ${canonWords(text).join(' ')} `;
  const { provides } = extractFacts(combined);
  const keys = new Set(provides);
  const eduYears = new Set<string>();
  const yearRe = /(?<![\d.,$])\b((?:19[5-9]|20[0-4])\d)\b(?![\d,%])/g;
  const plain = stripContactNoise(text);
  let m: RegExpExecArray | null;
  while ((m = yearRe.exec(plain))) {
    const left = plain.slice(Math.max(0, m.index - 120), m.index);
    if (EDU_WORDS.test(left)) eduYears.add(m[1]!);
  }
  return { phrases, words, keys, eduYears, raw: combined.toLowerCase(), experience: parseCvExperience(src.cv), facts: [...(src.facts ?? [])] };
}

// ── entity / credential extraction ─────────────────────────────────────────────────────────────────

const ctxOf = (text: string, index: number, len: number): string =>
  text.slice(Math.max(0, index - 40), Math.min(text.length, index + len + 40)).replace(/\s+/g, ' ').trim();

const TOKEN_RE = /[A-Z][A-Za-z0-9]*(?:[.'’][A-Za-z0-9]+)*[#+]*/g;
const SUFFIX_OK = /(ed|ing|ly|tion|tions)$/;

function allowSet(opts: FactGuardOptions): { entity: Set<string> } {
  const entity = new Set<string>();
  for (const s of [opts.company, opts.jobTitle, ...(opts.allow ?? [])]) {
    if (!s) continue;
    for (const w of canonWords(s)) entity.add(w);
    for (const tok of s.split(/\s+/)) {
      const c = canonWord(tok);
      if (c) entity.add(c);
    }
  }
  if (opts.jdText) {
    for (const w of canonWords(opts.jdText)) if (!TECH_LEXICON.has(w)) entity.add(w);
    for (const tok of opts.jdText.split(/[\s,;:()[\]{}"|]+/)) {
      const c = canonWord(tok);
      if (c && !TECH_LEXICON.has(c)) entity.add(c);
    }
  }
  return { entity };
}

/** Is this canonical entity word supported (corpus / common / allowlist)? */
function knownWord(canon: string, corpus: FactCorpus, allow: Set<string>): boolean {
  if (!canon) return true;
  if (corpus.words.has(canon)) return true;
  if (allow.has(canon)) return true;
  if (COMMON.has(canon)) return !TECH_LEXICON.has(canon) || corpus.words.has(canon);
  if (MONTHS.includes(canon) || WEEKDAYS.includes(canon)) return true;
  return false;
}

function phraseIn(corpus: FactCorpus, phrase: string): boolean {
  const ws = canonWords(phrase);
  if (ws.length === 0) return true;
  return corpus.phrases.includes(` ${ws.join(' ')} `);
}

// ── main check ────────────────────────────────────────────────────────────────────────────────────────

export function factGuard(output: string, corpus: FactCorpus, opts: FactGuardOptions = {}): FactGuardReport {
  const kinds = new Set(opts.kinds ?? ['number', 'date', 'credential', 'entity']);
  const findings: FactGuardFinding[] = [];
  const seen = new Set<string>();
  const push = (f: FactGuardFinding): void => {
    if (!kinds.has(f.kind)) return;
    const k = f.token.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  const text = cleanMarkdown(output);
  const display = text.replace(/[ \t]+/g, ' ');

  // 1. numbers and dates
  const { facts } = extractFacts(output);
  // A "N years" claim is also bounded by the role dates: 4+ years of financial-services work is a fabrication when
  // the candidate's bank roles add up to 2. Corpora with no parsed role dates (a single bullet) keep the old check.
  const datesSupport = (f: ExtractedFact): boolean => {
    const claimed = claimedYears(f.token);
    if (claimed === null || corpus.experience.roles.length === 0) return true;
    const at = display.indexOf(f.token);
    const subject = claimSubject(text, at >= 0 ? at : f.index);
    const about = subject && subjectWords(subject).length > 0 ? subject : null;
    return claimed <= yearsForSubject(corpus.experience, about, corpus.facts);
  };
  for (const f of facts) {
    const supported = f.alts.some((alt) => alt.every((k) => corpus.keys.has(k)));
    let ok = supported;
    if (ok && f.kind === 'date' && f.eduContext) {
      const y = /((?:19|20)\d{2})/.exec(f.token)?.[1];
      if (y && !corpus.eduYears.has(y)) ok = false;
    }
    if (ok && f.kind === 'number' && !datesSupport(f)) ok = false;
    if (!ok) push({ token: f.token, kind: f.kind, context: ctxOf(display, Math.max(0, display.indexOf(f.token)), f.token.length) });
  }
  // month-year pair also needs its year; a "Month YYYY" pair fully matched implies the year exists.

  // vague quantifiers
  const lower = text.toLowerCase();
  for (const q of QUANT_WORDS) {
    const re = new RegExp(`(?<![a-z])${q.replace(/-/g, '[- ]?')}(?![a-z])`, 'i');
    const m = re.exec(lower);
    if (m && !new RegExp(`(?<![a-z])${q.replace(/-/g, '[- ]?')}(?![a-z])`, 'i').test(corpus.raw)) {
      push({ token: q, kind: 'number', context: ctxOf(display, m.index, q.length) });
    }
  }

  // seniority / title inflation: "Director", "VP", "founder" must be literally in the sources
  for (const w of TITLE_WORDS) {
    const re = new RegExp(`(?<![A-Za-z])${w}(?![A-Za-z])`, 'i');
    const m = re.exec(text);
    if (!m) continue;
    const c = canonWord(w);
    if (corpus.words.has(c)) continue;
    const allowed = [opts.company, opts.jobTitle, ...(opts.allow ?? [])].some((a) => a && canonWords(a).includes(c));
    if (!allowed) push({ token: m[0], kind: 'entity', context: ctxOf(display, m.index, m[0].length) });
  }

  // 2. credentials
  for (const acr of CRED_ACRONYMS) {
    const esc = acr.replace(/[.+]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const c = canonWords(acr).join('');
      const squashed = canonWord(acr);
      const inCorpus = corpus.words.has(squashed) || corpus.words.has(c);
      // 'BA' / 'MA' / 'BS' / 'MS' alone are common abbreviations: only credential when upper-case standalone
      if (!inCorpus) push({ token: m[0], kind: 'credential', context: ctxOf(display, m.index, m[0].length) });
    }
  }
  CRED_WORD_RE.lastIndex = 0;
  {
    let m: RegExpExecArray | null;
    const re = new RegExp(CRED_WORD_RE.source, 'gi');
    while ((m = re.exec(text))) {
      const word = canonWord(m[1]!.replace(/'s$/i, ''));
      // capitalised phrase around the word ("AWS Certified Solutions Architect", "Bachelor of Science")
      const phrase = phraseAround(text, m.index, m[0].length);
      const wordOk = corpus.words.has(word) || corpus.words.has(stripPlural(word));
      const phraseOk = phrase ? phraseIn(corpus, phrase) || phraseIn(corpus, phrase.replace(/ in /gi, ' ')) : true;
      if (!wordOk || !phraseOk) push({ token: phrase && phrase.split(' ').length > 1 ? phrase : m[0], kind: 'credential', context: ctxOf(display, m.index, m[0].length) });
    }
  }

  // 3. entities: capitalised tokens
  const allow = allowSet(opts).entity;
  {
    const re = new RegExp(TOKEN_RE.source, 'g');
    let m: RegExpExecArray | null;
    const pending: Array<{ token: string; index: number }> = [];
    while ((m = re.exec(text))) {
      const tok = m[0];
      if (tok.length === 1 && !/[#+]/.test(text[m.index + 1] ?? '')) continue; // I, A, C, R
      if (/\d/.test(tok[0]!)) continue;
      const isStart = atSentenceStart(text, m.index);
      const parts = tok.split(/[.'’]/).filter(Boolean);
      const squashedCanon = canonWord(tok);
      let known = knownWord(squashedCanon, corpus, allow);
      if (!known) {
        // dotted / apostrophe forms: every part must be known ("Node.js" parts node, js; "Anthropic's")
        known = parts.length > 1 && parts.every((p) => knownWord(canonWord(p), corpus, allow));
      }
      if (!known && isStart && /^[A-Z][a-z]+$/.test(tok) && SUFFIX_OK.test(tok.toLowerCase()) && !TECH_LEXICON.has(squashedCanon)) known = true;
      if (!known) pending.push({ token: tok, index: m.index });
    }
    // merge adjacent unknown tokens ("Google Cloud") into one finding
    let i = 0;
    while (i < pending.length) {
      let j = i;
      let phrase = pending[i]!.token;
      let end = pending[i]!.index + pending[i]!.token.length;
      while (j + 1 < pending.length && /^[ ]$/.test(text.slice(end, pending[j + 1]!.index)) ) {
        phrase += ` ${pending[j + 1]!.token}`;
        end = pending[j + 1]!.index + pending[j + 1]!.token.length;
        j++;
      }
      push({ token: phrase, kind: 'entity', context: ctxOf(display, pending[i]!.index, phrase.length) });
      i = j + 1;
    }
  }

  // 4. lowercase / mixed-case tech lexicon (e.g. "kubernetes", "terraform") not covered above
  {
    const re = /[A-Za-z][A-Za-z0-9#+.]*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const parts = [m[0], ...m[0].split('.')];
      for (const p of parts) {
        const c = canonWord(p);
        if (!c || !TECH_LEXICON.has(c)) continue;
        if (corpus.words.has(c)) continue;
        if (opts.company && canonWords(opts.company).includes(c)) continue;
        if (opts.jobTitle && canonWords(opts.jobTitle).includes(c)) continue;
        if (opts.allow && opts.allow.some((a) => canonWords(a).includes(c))) continue;
        push({ token: p, kind: 'entity', context: ctxOf(display, m.index, m[0].length) });
      }
    }
  }

  // 5. A first-person experience claim ("I use / built / integrate X") may not borrow the posting's vocabulary:
  //    the posting naming its own product makes "excited about X" fine, never "I integrate X into my projects".
  //    Such sentences are checked again against the candidate's sources (+ company / title) only.
  //    Nor may the company name follow an experience verb ("integrating Acme's APIs") unless the sources have it.
  if (opts.jdText) {
    const company = opts.company?.trim();
    const companyKnown = !company || canonWords(company).every((w) => corpus.words.has(w));
    for (const sentence of firstPersonClaims(text)) {
      for (const f of factGuard(sentence, corpus, { ...opts, jdText: undefined }).unsupported) push(f);
      if (company && !companyKnown) {
        const re = new RegExp(`${EXPERIENCE_RE.source}[^.!?]{0,80}?(?<![\\p{L}\\p{N}])${company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'iu');
        const m = re.exec(sentence);
        if (m) push({ token: `${company} (claimed experience)`, kind: 'entity', context: m[0].slice(0, 120) });
      }
    }
  }

  return { ok: findings.length === 0, unsupported: findings, checkedAt: new Date().toISOString() };
}

const FIRST_PERSON_RE = /\b(?:I|I've|I'm|I'd|my|we|we've|our)\b/i;
const EXPERIENCE_RE =
  /\b(?:use|uses|used|using|built|build|building|integrat\w*|develop(?:ed|ing)?|implement(?:ed|ing)?|deploy(?:ed|ing)?|shipped|maintain(?:ed|ing)?|led|worked (?:with|on)|leverag\w*|experience (?:with|in)|hands-on)\b/i;

/** Forward-looking / motivational wording: "excited to build", "would love to use", "the chance to work on". */
const ASPIRATION_RE =
  /\b(?:want|would|will|excit\w*|interest\w*|eager|look(?:ing)? forward|hope|keen|chance|opportunit\w*|aspire|love to|drawn to|(?:to|can) (?:build|use|develop|work|integrate|ship|lead|implement|deploy))\b/i;

/** Sentences that claim the candidate's own experience (first person + an experience verb, not aspiration). */
export function firstPersonClaims(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s && FIRST_PERSON_RE.test(s) && EXPERIENCE_RE.test(s) && !ASPIRATION_RE.test(s));
}

function atSentenceStart(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /[ \t"'“‘(\[]/.test(text[i]!)) i--;
  if (i < 0) return true;
  const c = text[i]!;
  return c === '\n' || c === '.' || c === '!' || c === '?' || c === '•' || c === '-' || c === '–' || c === '—';
}

/** Title-case phrase containing the credential word, e.g. 'AWS Certified Solutions Architect'. */
function phraseAround(text: string, index: number, len: number): string | null {
  const connectors = new Set(['of', 'in', 'and', 'for', '&']);
  const word = text.slice(index, index + len);
  const left: string[] = [];
  // only adjective-style credentials ("AWS Certified") take their qualifier from the left
  if (/^(certified|certification|certificate|licen[sc]ed|accredited)$/i.test(word)) {
    const lw = text.slice(0, index).split(/\s+/).filter(Boolean);
    for (let i = lw.length - 1, n = 0; i >= 0 && n < 4; i--, n++) {
      const w = lw[i]!;
      const isAcr = /^[A-Z][A-Z0-9]+$/.test(w);
      if (/^[A-Z][A-Za-z0-9+#-]*$/.test(w) && (isAcr || !COMMON.has(canonWord(w)))) left.unshift(w);
      else break;
    }
  }
  const right: string[] = [];
  const rw = text.slice(index + len).split(/\s+/).filter(Boolean);
  for (let i = 0; i < rw.length && right.length < 5; i++) {
    const w = rw[i]!.replace(/[,;.:)]+$/, '');
    const hadStop = /[,;.:)]$/.test(rw[i]!);
    if (/^[A-Z][A-Za-z0-9+#-]*$/.test(w)) right.push(w);
    else if (connectors.has(w.toLowerCase()) && i + 1 < rw.length && /^[A-Z]/.test(rw[i + 1]!)) right.push(w);
    else break;
    if (hadStop) break;
  }
  const parts = [...left, word, ...right];
  return parts.length > 1 ? parts.join(' ') : null;
}

/** Convenience: findings grouped as short strings for re-ask prompts. */
export function summarizeFindings(report: FactGuardReport): string[] {
  return report.unsupported.map((f) => `${f.kind}: "${f.token}" (in: "${f.context}")`);
}
