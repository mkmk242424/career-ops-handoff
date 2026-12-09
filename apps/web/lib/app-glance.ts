// Pure helpers for the application "at a glance" view (no server-only imports: unit-tested).

export type Band = { label: 'High' | 'Shortlist' | 'Optional' | 'Below threshold'; tone: 'ok' | 'info' | 'rejected' | 'error' };

export function scoreBand(score: number | null | undefined, t: { highPriority: number; shortlist: number; optional: number }): Band | null {
  if (score == null || !Number.isFinite(score)) return null;
  if (score >= t.highPriority) return { label: 'High', tone: 'ok' };
  if (score >= t.shortlist) return { label: 'Shortlist', tone: 'info' };
  if (score >= t.optional) return { label: 'Optional', tone: 'rejected' };
  return { label: 'Below threshold', tone: 'error' };
}

export function formatSalary(min: number | null | undefined, max: number | null | undefined, currency: string | null | undefined): string | null {
  const lo = min != null && min > 0 ? min : null;
  const hi = max != null && max > 0 ? max : null;
  if (lo == null && hi == null) return null;
  const cur = currency && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : null;
  const f = (n: number) => {
    try {
      return new Intl.NumberFormat('en-US', cur ? { style: 'currency', currency: cur, maximumFractionDigits: 0 } : { maximumFractionDigits: 0 }).format(n);
    } catch {
      return String(Math.round(n));
    }
  };
  if (lo != null && hi != null && lo !== hi) return `${f(lo)} - ${f(hi)}`;
  return f((lo ?? hi) as number);
}

export function relativeTime(then: Date | string | number | null | undefined, now: Date | number = new Date()): string | null {
  if (then == null) return null;
  const t = new Date(then).getTime();
  const n = new Date(now).getTime();
  if (!Number.isFinite(t) || !Number.isFinite(n)) return null;
  const sec = Math.max(0, Math.round((n - t) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
  const day = Math.floor(hr / 24);
  if (day < 60) return `${day} day${day === 1 ? '' : 's'} ago`;
  const mo = Math.floor(day / 30);
  return `${mo} months ago`;
}

/** Hostname of an http(s) URL without a leading www., or null. */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

const ATS_NAME: Record<string, string> = {
  greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', workday: 'Workday', smartrecruiters: 'SmartRecruiters',
  linkedin: 'LinkedIn Easy Apply', indeed: 'Indeed Apply', workable: 'Workable', icims: 'iCIMS', generic: 'Company site',
};
export function atsLabel(ats: string | null | undefined): string {
  if (!ats) return 'Unknown';
  return ATS_NAME[ats.toLowerCase()] ?? ats;
}

/** Where the application will be submitted: host plus ATS, e.g. "linkedin.com Easy Apply". */
export function submitSite(applyUrl: string | null | undefined, ats: string | null | undefined): { host: string | null; label: string } {
  const host = hostOf(applyUrl);
  const name = atsLabel(ats);
  if (/easy apply|indeed apply/i.test(name)) return { host, label: host ? `${host} ${name.replace(/^(LinkedIn|Indeed)\s+/, '')}` : name };
  return { host, label: host ?? name };
}

const SOURCE_NAME: Record<string, string> = {
  linkedin: 'LinkedIn', google: 'Google Jobs', google_jobs: 'Google Jobs', jsearch: 'Google Jobs (JSearch)',
  greenhouse: 'Greenhouse board', lever: 'Lever board', ashby: 'Ashby board', indeed: 'Indeed', workday: 'Workday board',
};
export function sourceLabel(kind: string | null | undefined, name: string | null | undefined): string {
  const k = (kind ?? '').toLowerCase();
  const base = SOURCE_NAME[k] ?? (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Unknown');
  const boardish = k === 'greenhouse' || k === 'lever' || k === 'ashby' || k === 'workday';
  return name && boardish && !base.toLowerCase().includes(name.toLowerCase()) ? `${base} (${name})` : base;
}

export function initials(name: string): string {
  const w = name.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (w.length === 0) return '?';
  return (w.length === 1 ? w[0]!.slice(0, 2) : w[0]![0]! + w[1]![0]!).toUpperCase();
}

export const DIM_LABEL: Record<string, string> = {
  cv_match: 'CV match', north_star: 'North star', seniority_fit: 'Seniority', compensation: 'Compensation',
  growth: 'Growth', company: 'Company', role_quality: 'Role quality', red_flags: 'No red flags',
};

export interface DimView { key: string; label: string; score: number; rationale: string; quote: string | null }
export function dimensionViews(sub: Record<string, unknown> | null | undefined): DimView[] {
  if (!sub) return [];
  const out: DimView[] = [];
  for (const [key, raw] of Object.entries(sub)) {
    const r = raw as { score?: unknown; rationale?: unknown; evidence?: unknown } | null;
    const score = Number(r?.score);
    if (!r || !Number.isFinite(score)) continue;
    const ev = Array.isArray(r.evidence) ? (r.evidence as { quote?: unknown }[]) : [];
    out.push({ key, label: DIM_LABEL[key] ?? key, score, rationale: typeof r.rationale === 'string' ? r.rationale : '', quote: typeof ev[0]?.quote === 'string' ? ev[0].quote : null });
  }
  return out;
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Top-3 strengths (highest-scoring dimensions, excluding red_flags) and top-3 gaps/red flags. */
export function strengthsAndGaps(sub: Record<string, unknown> | null | undefined, blocks: Record<string, unknown> | null | undefined): { strengths: DimView[]; gaps: string[] } {
  const dims = dimensionViews(sub);
  const strengths = dims.filter((d) => d.key !== 'red_flags' && d.score >= 4).sort((a, b) => b.score - a.score).slice(0, 3);
  const gaps: string[] = [...strs(blocks?.dealBreakersHit).map((h) => `Deal-breaker: ${h}`), ...strs(blocks?.redFlags)];
  const b = blocks?.B as { requirements?: { requirement?: string; status?: string }[] } | undefined;
  for (const r of b?.requirements ?? []) if (r.status === 'gap' && typeof r.requirement === 'string') gaps.push(`Missing: ${r.requirement}`);
  if (gaps.length < 3) {
    for (const d of dims.filter((x) => x.key !== 'red_flags' && x.score <= 2).sort((a, c) => a.score - c.score)) gaps.push(`${d.label}: ${d.rationale}`.slice(0, 200));
  }
  return { strengths, gaps: gaps.slice(0, 3) };
}

export type AnswerGroup = 'Contact' | 'Work authorization & location' | 'Experience' | 'Legal & consents' | 'Demographics' | 'Written answers';
export const ANSWER_GROUP_ORDER: AnswerGroup[] = ['Contact', 'Work authorization & location', 'Experience', 'Legal & consents', 'Demographics', 'Written answers'];

export function answerGroupOf(label: string, type?: string | null): AnswerGroup {
  const l = label.toLowerCase();
  if (/gender|race|ethnic|veteran|disabilit|pronoun|sexual|hispanic|lgbt|demographic/.test(l)) return 'Demographics';
  if (/first name|last name|full name|\bname\b|e-?mail|phone|mobile|linkedin|github|website|portfolio|\burl\b|twitter/.test(l)) return 'Contact';
  if (/authori[sz]|sponsor|visa|work permit|right to work|legally|eligible to work|relocat|location|city|country|province|state\b|postal|zip|address|time ?zone|on-?site|remote|commut/.test(l)) return 'Work authorization & location';
  if (/consent|agree|privacy|terms|gdpr|acknowledg|certify|background check|non-?compete|conflict of interest|criminal|18 years|age of/.test(l)) return 'Legal & consents';
  if (type === 'textarea' || /why|describe|tell us|explain|cover letter|what (makes|interests)|motivat|additional information|anything else/.test(l)) return 'Written answers';
  return 'Experience';
}

export function groupBy<T extends { label: string; type?: string | null }>(items: T[]): { group: AnswerGroup; items: T[] }[] {
  const m = new Map<AnswerGroup, T[]>();
  for (const it of items) {
    const g = answerGroupOf(it.label, it.type);
    m.set(g, [...(m.get(g) ?? []), it]);
  }
  return ANSWER_GROUP_ORDER.filter((g) => m.has(g)).map((g) => ({ group: g, items: m.get(g)! }));
}

export interface TailorView { pages: number | null; rewritten: number | null; kept: number | null; summarySource: string | null; keywordCoverage: string | null; factGuardOk: boolean | null }
export function tailorView(report: Record<string, unknown> | null | undefined): TailorView {
  const r = report ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const len = (v: unknown) => (Array.isArray(v) ? v.length : null);
  const kc = r.keywordCoverage as unknown;
  let keywordCoverage: string | null = null;
  if (typeof kc === 'number') keywordCoverage = `${Math.round(kc <= 1 ? kc * 100 : kc)}%`;
  else if (Array.isArray(kc)) keywordCoverage = `${kc.length} keywords`;
  else if (kc && typeof kc === 'object') {
    const o = kc as { covered?: unknown; total?: unknown };
    if (typeof o.covered === 'number' && typeof o.total === 'number') keywordCoverage = `${o.covered}/${o.total}`;
  }
  return {
    pages: num(r.pages), rewritten: len(r.rewrittenBulletIds), kept: len(r.keptBulletIds),
    summarySource: typeof r.summarySource === 'string' ? r.summarySource : null,
    keywordCoverage, factGuardOk: typeof r.ok === 'boolean' ? r.ok : null,
  };
}
