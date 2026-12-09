export interface TitleFilter {
  positive: readonly string[];
  negative: readonly string[];
  seniorityBoost?: readonly string[];
  /** Role words: when non-empty, at least one must also match (e.g. engineer / developer / scientist). */
  required?: readonly string[];
}

export interface TitleFilterResult {
  pass: boolean;
  code?: 'TITLE_NEGATIVE' | 'TITLE_NO_POSITIVE';
  /** Keywords that matched: the offending negatives on TITLE_NEGATIVE, otherwise the matching positives. */
  matched: string[];
  /** Seniority-boost keywords found (priority hint only, never required). */
  boosted: string[];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word, case-insensitive match: "AI" matches "AI Engineer" / "Gen-AI", never "Retail"; "ML" never "HTML". */
export function titleHas(title: string, keyword: string): boolean {
  const k = keyword.trim();
  if (!k) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(k)}(?![\\p{L}\\p{N}])`, 'iu').test(title);
}

/**
 * >=1 positive keyword, 0 negatives, and (when `required` is set) >=1 role word; whole-word, case-insensitive.
 * An empty positive list imposes no positive requirement.
 */
export function matchTitleFilter(title: string, filter: TitleFilter): TitleFilterResult {
  const has = (k: string): boolean => titleHas(title, k);
  const boosted = (filter.seniorityBoost ?? []).filter(has);
  const negatives = filter.negative.filter(has);
  if (negatives.length > 0) return { pass: false, code: 'TITLE_NEGATIVE', matched: negatives, boosted };
  const positives = filter.positive.filter(has);
  if (filter.positive.length > 0 && positives.length === 0) {
    return { pass: false, code: 'TITLE_NO_POSITIVE', matched: [], boosted };
  }
  if ((filter.required?.length ?? 0) > 0 && !filter.required!.some(has)) {
    return { pass: false, code: 'TITLE_NO_POSITIVE', matched: [], boosted };
  }
  return { pass: true, matched: positives, boosted };
}
