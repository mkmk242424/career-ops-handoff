// Facts bank: experience the candidate CONFIRMED in a gap interview (data/facts.yml, user layer).
// Every confirmed fact is as trusted as cv.md: tailored resumes and cover letters may use it, and the fact
// guard accepts it. A skill the candidate said they do NOT have is recorded too, so they are never asked again.
//
// data/facts.yml:
//   facts:
//     - id: kubernetes
//       skill: Kubernetes
//       has: true
//       where: Magna International   # an employer from cv.md, or "general"
//       detail: Deployed the RAG services on AKS with Helm charts.
//       confirmed: 2026-10-09
//       years: 4                 # optional: your own years with it, used for "how many years" questions
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

export const Fact = z.object({
  id: z.string().min(1).max(80),
  skill: z.string().min(1).max(120),
  has: z.boolean(),
  where: z.string().max(160).default('general'),
  detail: z.string().max(600).default(''),
  confirmed: z.string().max(40).default(''),
  /** Years of experience the candidate stated for this skill; answers "how many years" when the CV dates show less. */
  years: z.number().min(0).max(50).optional(),
});
export type Fact = z.infer<typeof Fact>;

const FactsFile = z.object({ facts: z.array(Fact).default([]) });

export const factsPath = (rootDir: string): string => join(rootDir, 'data', 'facts.yml');

export const factId = (skill: string): string =>
  skill
    .toLowerCase()
    .replace(/[^a-z0-9+#]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'fact';

export function loadFacts(rootDir: string): Fact[] {
  const p = factsPath(rootDir);
  if (!existsSync(p)) return [];
  try {
    return FactsFile.parse(parseYaml(readFileSync(p, 'utf-8')) ?? {}).facts;
  } catch {
    return [];
  }
}

/** Upsert facts by id (later answers replace earlier ones). */
export function saveFacts(rootDir: string, updates: Fact[]): Fact[] {
  const byId = new Map(loadFacts(rootDir).map((f) => [f.id, f]));
  for (const f of updates) byId.set(f.id, Fact.parse(f));
  const facts = [...byId.values()].sort((a, b) => a.skill.localeCompare(b.skill));
  const p = factsPath(rootDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `# Experience you confirmed in gap interviews. Used by every tailored resume and cover letter.\n${stringifyYaml({ facts })}`);
  return facts;
}

/** Confirmed facts only (has: true). */
export const confirmedFacts = (facts: readonly Fact[]): Fact[] => facts.filter((f) => f.has);

/** Plain text of the confirmed facts, for the fact-guard corpus and prompts. */
export function factsText(facts: readonly Fact[]): string {
  return confirmedFacts(facts)
    .map((f) => `- ${f.skill} (${f.where}): ${f.detail}`.trim())
    .join('\n');
}

/** Lowercased skill names already answered (yes or no): never asked again. */
export function answeredSkills(facts: readonly Fact[]): Set<string> {
  return new Set(facts.map((f) => f.skill.toLowerCase().trim()));
}

/** Facts that may support a bullet under `org` (its own employer, or general). */
export function factsForRole(facts: readonly Fact[], org: string): Fact[] {
  const o = org.toLowerCase().trim();
  return confirmedFacts(facts).filter((f) => {
    const w = f.where.toLowerCase().trim();
    return w === 'general' || w === '' || o.includes(w) || w.includes(o);
  });
}
