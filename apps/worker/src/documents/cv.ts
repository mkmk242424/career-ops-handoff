// Tailored resume: the model proposes a TailorPlan (rewrite headline / summary / bullets, add fact-backed bullets,
// reorder skills), CODE validates it.
//   - every bulletId must exist in cv.md
//   - every rewritten bullet must pass the fact guard against its ROLE's bullets + confirmed facts for that employer
//     (numbers, dates, credentials AND entities: no new skill/tool/employer may appear); failures fall back to the
//     ORIGINAL text and are recorded
//   - an added bullet must cite confirmed facts allowed for its role and pass the guard against them
//   - skills are limited to skills present in cv.md or confirmed facts
//   - the headline and summary pass the fact guard (the summary gets one re-ask), else the CV's own text is used
//   - the PDF must be <= 2 pages; otherwise highlights, then the lowest-ranked bullets of the oldest role, are dropped
import { buildFactCorpus, factGuard, type FactGuardFinding, type FactGuardReport } from '@career-ops/core';
import type { Job } from '@career-ops/db';
import type { StageContext } from '../stage.ts';
import { buildSummaryReaskUser, buildTailorPrompt, buildTailorUser, SummaryRewrite, TailorPlan, TAILOR_PROMPT_VERSION, type TailorFeedback } from '../prompts/tailor.ts';
import { bulletIndex, parseCv, type CvBullet, type CvRole, type CvSkillRow, type ParsedCv } from './cvParse.ts';
import { confirmedFacts, factsForRole, factsText, type Fact } from '@career-ops/core';
import { renderResumeHtml, type PdfRenderer, type RenderContent } from './render.ts';
import { callLlm, formatFindings, type CandidateSources, type EvalDigest } from './shared.ts';

export const MAX_PAGES = 2;
const MIN_BULLETS_PER_ROLE = 2;

export interface TailorFallback {
  /** 'bullet' | 'summary' | 'bullet_id' | 'skill' | 'page_trim' | 'topup' */
  type: 'bullet_rewrite' | 'invalid_bullet_id' | 'duplicate_bullet_id' | 'summary' | 'headline' | 'added_bullet' | 'skill_removed' | 'page_trim' | 'role_topup';
  ref: string;
  detail: string;
  findings?: FactGuardFinding[];
}

export interface TailoredResume {
  html: string;
  pdf: Buffer;
  pages: number;
  headline: string;
  summary: string;
  summarySource: 'llm' | 'llm_reasked' | 'cv';
  /** Bullets added from confirmed facts (synthetic ids add.<role>.<n>). */
  addedBulletIds: string[];
  /** Plain text of the final resume content (for the match grader). */
  text: string;
  keptBulletIds: string[];
  rewrittenBulletIds: string[];
  fallbacks: TailorFallback[];
  keywordCoverage: { used: string[]; missing: string[] };
  llmCallIds: string[];
  /** Everything the model wrote that reached the document passed the guard; this is that final report. */
  factGuard: FactGuardReport;
}

const canonSkill = (s: string): string => s.toLowerCase().replace(/[^a-z0-9#+]+/g, '');

/** Same skill, different spelling: an ATS matches the posting's spelling, so the resume may print that one. */
const SKILL_ALIASES: string[][] = [
  ['postgres', 'postgresql'],
  ['k8s', 'kubernetes'],
  ['js', 'javascript'],
  ['ts', 'typescript'],
  ['node', 'nodejs'],
  ['react', 'reactjs'],
  ['next', 'nextjs'],
  ['vue', 'vuejs'],
  ['gcp', 'googlecloud', 'googlecloudplatform'],
  ['aws', 'amazonwebservices'],
  ['azure', 'microsoftazure'],
  ['llm', 'llms', 'largelanguagemodels', 'largelanguagemodel'],
  ['ml', 'machinelearning'],
  ['nlp', 'naturallanguageprocessing'],
  ['genai', 'generativeai'],
  ['rag', 'retrievalaugmentedgeneration'],
  ['cicd', 'continuousintegration', 'continuousdeployment'],
  ['ai', 'artificialintelligence'],
  ['sklearn', 'scikitlearn'],
  ['golang', 'go'],
  ['restapis', 'restapi', 'rest', 'restful', 'restfulapis'],
];
const aliasesOf = (c: string): string[] => SKILL_ALIASES.find((g) => g.includes(c))?.filter((a) => a !== c) ?? [];

/** Does the CV's own text (bullets, summary) name this skill as a whole word? Short names must match case exactly. */
function namedInCv(cvBody: string, skill: string): boolean {
  const s = skill.trim();
  if (s.length < 2 || !cvBody) return false;
  const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, s.length <= 3 ? '' : 'i').test(cvBody);
}

/** The CV text a skill may be proven by: summary, experience, project and certification lines. */
export const cvBodyText = (cv: ParsedCv): string =>
  [cv.summary.text, ...cv.roles.flatMap((r) => r.bullets.map((b) => b.text)), ...cv.projects.flatMap((p) => p.bullets.map((b) => b.text)), ...cv.certifications.map((c) => c.text)].join('\n');

/** Count sentences roughly (abbreviations like "e.g." are rare in summaries). */
const sentenceCount = (s: string): number => (s.trim().match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? []).filter((x) => x.trim()).length;

interface SkillLookup {
  byCanon: Map<string, { row: number; item: string }>;
}

function skillLookup(rows: CvSkillRow[]): SkillLookup {
  const byCanon = new Map<string, { row: number; item: string }>();
  rows.forEach((r, ri) => {
    for (const item of r.items) {
      byCanon.set(canonSkill(item), { row: ri, item });
      // aliases for items such as "AWS (Lambda, EC2, Fargate)": the head and each parenthesised sub-item
      const paren = /^(.*?)\s*\((.*)\)\s*$/.exec(item);
      if (paren) {
        if (!byCanon.has(canonSkill(paren[1]!))) byCanon.set(canonSkill(paren[1]!), { row: ri, item });
        for (const sub of paren[2]!.split(',')) {
          const c = canonSkill(sub);
          if (c && !byCanon.has(c)) byCanon.set(c, { row: ri, item });
        }
      }
    }
  });
  return { byCanon };
}

/**
 * Reorder skills inside each row (and rows by best rank) from the model's order. A CV skill asked for under another
 * spelling (Postgres / PostgreSQL) is printed the posting's way. Skills from confirmed facts, or named in the CV's own
 * bullets/summary, are added to the best-ranked row; anything else is removed + recorded.
 */
export function orderSkills(rows: CvSkillRow[], order: string[], fallbacks: TailorFallback[], facts: readonly Fact[] = [], cvBody = ''): CvSkillRow[] {
  const lookup = skillLookup(rows);
  const factSkills = new Map(confirmedFacts(facts).map((f) => [canonSkill(f.skill), f.skill]));
  const rank = new Map<string, number>(); // item text -> best rank
  const extra: string[] = [];
  const renamed = new Map<string, string>(); // CV item -> the posting's spelling of the same skill
  const extraCanon = (): Set<string> => new Set(extra.map(canonSkill));
  order.forEach((raw, i) => {
    const c = canonSkill(raw);
    if (!c) return;
    let hit = lookup.byCanon.get(c);
    if (!hit) {
      for (const a of aliasesOf(c)) {
        const h = lookup.byCanon.get(a);
        // rename only a plain item; "AWS (Lambda, EC2)" keeps its CV form so its sub-items stay visible
        if (h) {
          hit = h;
          if (canonSkill(h.item) === a && !renamed.has(h.item)) renamed.set(h.item, raw.trim());
          break;
        }
      }
    }
    if (!hit) {
      const fromFact = factSkills.get(c) ?? aliasesOf(c).map((a) => factSkills.get(a)).find(Boolean);
      if (fromFact && !extra.includes(fromFact)) {
        extra.push(fromFact);
        rank.set(fromFact, i);
        return;
      }
      // aliases are squashed forms ("postgresql"): only long ones can be searched for in prose ("go" is an English word)
      if (!extraCanon().has(c) && [raw, ...aliasesOf(c).filter((a) => a.length >= 4)].some((s) => namedInCv(cvBody, s))) {
        extra.push(raw.trim());
        rank.set(raw.trim(), i);
        return;
      }
      fallbacks.push({ type: 'skill_removed', ref: raw, detail: 'skill is in neither cv.md nor the confirmed facts; ignored' });
      return;
    }
    if (!rank.has(hit.item)) rank.set(hit.item, i);
  });
  if (renamed.size > 0) {
    rows = rows.map((r) => ({ ...r, items: r.items.map((it) => renamed.get(it) ?? it) }));
    for (const [from, to] of renamed) {
      if (rank.has(from)) {
        rank.set(to, rank.get(from)!);
        rank.delete(from);
      }
    }
  }
  if (extra.length > 0 && rows.length > 0) {
    // the row holding the best-ranked CV skill receives the fact skills
    const best = rows.reduce((bi, r, i) => (Math.min(Infinity, ...r.items.map((it) => rank.get(it) ?? Infinity)) < Math.min(Infinity, ...rows[bi]!.items.map((it) => rank.get(it) ?? Infinity)) ? i : bi), 0);
    rows = rows.map((r, i) => (i === best ? { ...r, items: [...r.items, ...extra] } : r));
  }
  const rowBest = rows.map((r) => Math.min(Infinity, ...r.items.map((it) => rank.get(it) ?? Infinity)));
  const reordered = rows.map((r) => {
    const ranked = r.items.filter((it) => rank.has(it)).sort((a, b) => rank.get(a)! - rank.get(b)!);
    const rest = r.items.filter((it) => !rank.has(it));
    return { ...r, items: [...ranked, ...rest] };
  });
  return reordered
    .map((r, i) => ({ r, i, best: rowBest[i]! }))
    .sort((a, b) => (a.best === b.best ? a.i - b.i : a.best - b.best))
    .map((x) => x.r);
}

export interface TailorDeps {
  ctx: StageContext;
  job: Job;
  applicationId: string | undefined;
  src: CandidateSources;
  ev: EvalDigest;
  template: string;
  renderer: PdfRenderer;
  /** The grader's notes on a previous draft (revision rounds). */
  feedback?: TailorFeedback;
}

/** "exp.2" -> the role; undefined when the id names no role. */
function roleById(cv: ParsedCv, roleId: string): { role: CvRole; prefix: 'exp' | 'proj' } | undefined {
  const m = /^(exp|proj)\.(\d+)$/.exec(roleId.trim());
  if (!m) return undefined;
  const list = m[1] === 'exp' ? cv.roles : cv.projects;
  const role = list.find((r) => r.index === Number(m[2]));
  return role ? { role, prefix: m[1] as 'exp' | 'proj' } : undefined;
}

export async function tailorResume(d: TailorDeps): Promise<TailoredResume> {
  const { ctx, job, src, ev } = d;
  const cv = parseCv(src.cv);
  const index = bulletIndex(cv);
  const facts = src.facts ?? [];
  const prompt = buildTailorPrompt(cv, facts);
  const baseUser = buildTailorUser(job, ev, d.feedback);
  // the role that owns a bullet id ("exp.1.3" -> exp role 1)
  const roleOf = (bulletId: string): CvRole | undefined => {
    const m = /^(exp|proj)\.(\d+)\./.exec(bulletId);
    if (!m) return undefined;
    return (m[1] === 'exp' ? cv.roles : cv.projects).find((r) => r.index === Number(m[2]));
  };
  // a rewrite may use any fact of the same role, plus confirmed facts for that employer
  const roleCorpus = (role: CvRole | undefined, extra = ''): ReturnType<typeof buildFactCorpus> =>
    buildFactCorpus({ cv: [role ? role.bullets.map((b) => b.text).join('\n') : '', role ? factsText(factsForRole(facts, role.org)) : '', extra].filter(Boolean).join('\n') });
  const fallbacks: TailorFallback[] = [];
  const llmCallIds: string[] = [];
  const guardOpts = { company: job.company, jobTitle: job.title };

  // ── 1. the plan ──
  const plan = await callLlm(ctx, job, d.applicationId, { prompt, user: baseUser, schema: TailorPlan, maxTokens: 8000 });
  llmCallIds.push(plan.callId);

  // ── 2. selection: validate ids, group by role ──
  const seen = new Set<string>();
  const chosen: Array<{ id: string; rewritten: string | null }> = [];
  for (const sel of plan.value.selectedBullets) {
    if (!index.has(sel.bulletId)) {
      fallbacks.push({ type: 'invalid_bullet_id', ref: sel.bulletId, detail: 'bullet id does not exist in cv.md; ignored' });
      continue;
    }
    if (seen.has(sel.bulletId)) {
      fallbacks.push({ type: 'duplicate_bullet_id', ref: sel.bulletId, detail: 'bullet selected twice; kept the first' });
      continue;
    }
    seen.add(sel.bulletId);
    chosen.push({ id: sel.bulletId, rewritten: sel.rewritten?.trim() ? sel.rewritten.trim() : null });
  }

  // ── 3. rewrites: each must pass against its SOURCE bullet; else original text ──
  const finalText = new Map<string, string>();
  const rewrittenIds: string[] = [];
  for (const c of chosen) {
    const source = index.get(c.id)!;
    finalText.set(c.id, source.text);
    if (!c.rewritten || c.rewritten === source.text) continue;
    const report = factGuard(c.rewritten, roleCorpus(roleOf(c.id)));
    if (report.ok) {
      finalText.set(c.id, c.rewritten);
      rewrittenIds.push(c.id);
    } else {
      fallbacks.push({ type: 'bullet_rewrite', ref: c.id, detail: `rewrite not supported by its role's bullets or confirmed facts; kept the original: ${c.rewritten}`, findings: report.unsupported });
    }
  }

  // ── 3b. added bullets: must cite confirmed facts allowed for that role and pass the guard against them ──
  const added = new Map<string, CvBullet[]>(); // "exp.0" -> synthetic bullets
  const addedIds: string[] = [];
  for (const a of plan.value.addedBullets ?? []) {
    const target = roleById(cv, a.roleId);
    if (!target) {
      fallbacks.push({ type: 'added_bullet', ref: a.roleId, detail: `added bullet names no role; dropped: ${a.text}` });
      continue;
    }
    const allowed = factsForRole(facts, target.role.org);
    const cited = a.factIds.map((id) => allowed.find((f) => `fact:${f.id}` === id.trim() || f.id === id.trim())).filter((f): f is Fact => !!f);
    if (cited.length === 0) {
      fallbacks.push({ type: 'added_bullet', ref: a.roleId, detail: `added bullet cites no confirmed fact for ${target.role.org}; dropped: ${a.text}` });
      continue;
    }
    const report = factGuard(a.text, roleCorpus(target.role, factsText(cited)));
    if (!report.ok) {
      fallbacks.push({ type: 'added_bullet', ref: a.roleId, detail: `added bullet not supported by its facts; dropped: ${a.text}`, findings: report.unsupported });
      continue;
    }
    const key = `${target.prefix}.${target.role.index}`;
    const list = added.get(key) ?? [];
    const id = `add.${key}.${list.length}`;
    list.push({ id, text: a.text.trim(), line: -1 } as CvBullet);
    added.set(key, list);
    finalText.set(id, a.text.trim());
    addedIds.push(id);
  }

  // ── 4. assemble per role (CV order), top up thin roles ──
  const byRole = (roles: CvRole[], prefix: 'exp' | 'proj') =>
    roles
      .map((role) => {
        const ids = chosen.filter((c) => c.id.startsWith(`${prefix}.${role.index}.`)).map((c) => c.id);
        const bullets: CvBullet[] = ids.map((id) => index.get(id)!);
        const need = Math.min(MIN_BULLETS_PER_ROLE, role.bullets.length);
        if (bullets.length < need) {
          for (const b of role.bullets) {
            if (bullets.length >= need) break;
            if (!bullets.some((x) => x.id === b.id)) {
              bullets.push(b);
              finalText.set(b.id, b.text);
              fallbacks.push({ type: 'role_topup', ref: b.id, detail: `role "${role.org}" had fewer than ${need} bullets selected; added the original bullet` });
            }
          }
        }
        // fact-backed additions go right after the role's two strongest bullets
        const extra = added.get(`${prefix}.${role.index}`) ?? [];
        if (extra.length) bullets.splice(Math.min(2, bullets.length), 0, ...extra);
        return { role, bullets };
      })
      .filter((r) => r.bullets.length > 0);
  const roles = byRole(cv.roles, 'exp');
  const projects = byRole(cv.projects, 'proj');
  let highlights = chosen.filter((c) => c.id.startsWith('hl.')).map((c) => index.get(c.id)!);
  const certifications = cv.certifications; // credentials are never dropped or reworded

  // ── 5. summary ──
  let summary = plan.value.summary.trim();
  let summarySource: TailoredResume['summarySource'] = 'llm';
  const summaryProblems = (s: string): string[] => {
    const probs: string[] = [];
    const r = factGuard(s, src.corpus, guardOpts);
    if (!r.ok) probs.push(formatFindings(r.unsupported));
    if (sentenceCount(s) > 3) probs.push('- more than 3 sentences');
    return probs;
  };
  let probs = summaryProblems(summary);
  let summaryFindings = factGuard(summary, src.corpus, guardOpts).unsupported;
  if (probs.length) {
    const re = await callLlm(ctx, job, d.applicationId, { prompt, user: buildSummaryReaskUser(baseUser, summary, probs.join('\n')), schema: SummaryRewrite, maxTokens: 2000 });
    llmCallIds.push(re.callId);
    const candidate = re.value.summary.trim();
    const p2 = summaryProblems(candidate);
    if (p2.length === 0) {
      summary = candidate;
      summarySource = 'llm_reasked';
    } else {
      fallbacks.push({ type: 'summary', ref: 'summary', detail: `LLM summary failed the fact guard twice (${p2.join(' ').slice(0, 300)}); used the CV summary`, findings: summaryFindings });
      summary = cv.summary.text;
      summarySource = 'cv';
    }
    probs = [];
  }
  summaryFindings = [];

  // ── 5b. headline: must pass the guard, else the CV's own ──
  let headline = cv.headline;
  const proposed = plan.value.headline?.trim();
  if (proposed && proposed !== cv.headline) {
    const r = factGuard(proposed, src.corpus, { ...guardOpts, kinds: ['number', 'date', 'credential', 'entity'] });
    if (r.ok) headline = proposed;
    else fallbacks.push({ type: 'headline', ref: 'headline', detail: `headline not supported by the CV; kept the original: ${proposed}`, findings: r.unsupported });
  }

  // ── 6. skills (reorder; confirmed-fact skills may be added) ──
  const skills = orderSkills(cv.skills, plan.value.skillsOrder, fallbacks, facts, cvBodyText(cv));

  // ── 7. render, page-fit loop ──
  const trimmed: string[] = [];
  const render = async (): Promise<{ html: string; pdf: Buffer; pages: number }> => {
    const content: RenderContent = {
      cv,
      name: src.candidateName,
      headline,
      summary,
      skills,
      roles: roles.map((r) => ({ role: r.role, bullets: r.bullets.map((b) => ({ id: b.id, text: finalText.get(b.id)! })) })),
      projects: projects.map((r) => ({ role: r.role, bullets: r.bullets.map((b) => ({ id: b.id, text: finalText.get(b.id)! })) })),
      highlights: highlights.map((b) => ({ id: b.id, text: b.text })),
      certifications: certifications.map((b) => ({ id: b.id, text: b.text })),
    };
    const html = renderResumeHtml(d.template, content);
    const out = await d.renderer.render(html);
    return { html, ...out };
  };
  let out = await render();
  while (out.pages > MAX_PAGES) {
    if (highlights.length) {
      for (const h of highlights) fallbacks.push({ type: 'page_trim', ref: h.id, detail: `dropped highlight to fit ${MAX_PAGES} pages` });
      trimmed.push(...highlights.map((h) => h.id));
      highlights = [];
    } else {
      // oldest role = last in CV order; drop its lowest-ranked (last) bullet while it keeps >= 1; then the next oldest
      const target = [...roles].reverse().find((r) => r.bullets.length > 1) ?? [...projects].reverse().find((r) => r.bullets.length > 1);
      if (!target) break;
      const dropped = target.bullets.pop()!;
      trimmed.push(dropped.id);
      fallbacks.push({ type: 'page_trim', ref: dropped.id, detail: `dropped lowest-ranked bullet of "${target.role.org}" to fit ${MAX_PAGES} pages` });
    }
    out = await render();
  }
  if (out.pages > MAX_PAGES) ctx.log('documents: resume still exceeds the page limit after trimming', { jobId: job.id, pages: out.pages });

  // ── 8. keyword coverage + final guard over exactly what was written ──
  const keptIds = [...roles, ...projects].flatMap((r) => r.bullets.map((b) => b.id)).concat(highlights.map((h) => h.id));
  const generatedText = [headline, summary, ...[...rewrittenIds, ...addedIds].filter((id) => keptIds.includes(id)).map((id) => finalText.get(id)!)].join('\n');
  const plainText = [
    headline,
    summary,
    `Skills: ${skills.map((s) => `${s.label}: ${s.items.join(', ')}`).join(' | ')}`,
    ...[...roles, ...projects].flatMap((r) => [`${r.role.title}, ${r.role.org} (${r.role.dates})`, ...r.bullets.map((b) => `- ${finalText.get(b.id) ?? b.text}`)]),
    ...highlights.map((h) => `- ${h.text}`),
    ...certifications.map((c) => `- ${c.text}`),
    ...cv.education.map((e) => `${e.degree}, ${e.school} (${e.dates})`),
  ].join('\n');
  const finalReport = factGuard(generatedText, src.corpus, guardOpts);
  const haystack = out.html.toLowerCase();
  const kw = ev.keywords.length ? ev.keywords : plan.value.keywordsUsed;
  const used = kw.filter((k) => haystack.includes(k.toLowerCase()));
  const missing = kw.filter((k) => !haystack.includes(k.toLowerCase()));

  return {
    html: out.html,
    pdf: out.pdf,
    pages: out.pages,
    headline,
    summary,
    summarySource,
    addedBulletIds: addedIds.filter((id) => keptIds.includes(id)),
    text: plainText,
    keptBulletIds: keptIds,
    rewrittenBulletIds: rewrittenIds.filter((id) => keptIds.includes(id)),
    fallbacks,
    keywordCoverage: { used, missing },
    llmCallIds,
    factGuard: finalReport,
  };
}

export { TAILOR_PROMPT_VERSION };
export type { ParsedCv };
