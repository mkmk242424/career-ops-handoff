// Location strings compared the way people read them: "Markham, ON, Canada" == "Markham, Ontario, Canada".
// Only the region (2nd part) and country (last part of three) are expanded; the city is never touched.

const REGIONS: Record<string, string> = {
  // Canada
  ab: 'alberta', bc: 'british columbia', mb: 'manitoba', nb: 'new brunswick', nl: 'newfoundland and labrador',
  ns: 'nova scotia', nt: 'northwest territories', nu: 'nunavut', on: 'ontario', pe: 'prince edward island',
  qc: 'quebec', sk: 'saskatchewan', yt: 'yukon',
  // United States
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california', co: 'colorado', ct: 'connecticut',
  de: 'delaware', dc: 'district of columbia', fl: 'florida', ga: 'georgia', hi: 'hawaii', id: 'idaho', il: 'illinois',
  in: 'indiana', ia: 'iowa', ks: 'kansas', ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland',
  ma: 'massachusetts', mi: 'michigan', mn: 'minnesota', ms: 'mississippi', mo: 'missouri', mt: 'montana',
  ne: 'nebraska', nv: 'nevada', nh: 'new hampshire', nj: 'new jersey', nm: 'new mexico', ny: 'new york',
  nc: 'north carolina', nd: 'north dakota', oh: 'ohio', ok: 'oklahoma', or: 'oregon', pa: 'pennsylvania',
  ri: 'rhode island', sc: 'south carolina', sd: 'south dakota', tn: 'tennessee', tx: 'texas', ut: 'utah',
  vt: 'vermont', va: 'virginia', wa: 'washington', wv: 'west virginia', wi: 'wisconsin', wy: 'wyoming',
};

const COUNTRIES: Record<string, string> = {
  ca: 'canada', can: 'canada', us: 'united states', usa: 'united states', 'united states of america': 'united states',
  uk: 'united kingdom', gb: 'united kingdom',
};

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase().replace(/\.$/, '');

/** Lowercased, comma-separated parts with region / country abbreviations expanded. */
export function locationParts(s: string): string[] {
  const parts = s.split(',').map(clean).filter(Boolean);
  return parts.map((p, i) => {
    if (i === 0) return p;
    if (parts.length >= 3 && i === parts.length - 1) return COUNTRIES[p] ?? p;
    if (i === 1) return REGIONS[p.replace(/\./g, '')] ?? p;
    return p;
  });
}

export const canonLocation = (s: string): string => locationParts(s).join(', ');

/**
 * Index of the autocomplete option that is the wanted place, or -1.
 * Exact (after expansion) wins; otherwise an option whose city + region equal the wanted city + region
 * ("Markham, Ontario" for "Markham, ON, Canada"). Never a different city or a bare region.
 */
export function matchLocationOption(texts: string[], wanted: string): number {
  const w = locationParts(wanted);
  if (w.length === 0) return -1;
  const literal = texts.findIndex((t) => clean(t) === clean(wanted));
  if (literal >= 0) return literal;
  const opts = texts.map(locationParts);
  const exact = opts.findIndex((o) => o.join(', ') === w.join(', '));
  if (exact >= 0) return exact;
  if (w.length < 2) return -1;
  return opts.findIndex((o) => o.length >= 2 && o[0] === w[0] && o[1] === w[1] && (w.length < 3 || o.length < 3 || o[2] === w[2]));
}

/** Read-back check for a location combobox: same place once abbreviations are expanded; the widget may add or drop the country. */
export function sameLocation(readBack: string, wanted: string): boolean {
  const r = locationParts(readBack);
  const w = locationParts(wanted);
  if (r.length === 0 || w.length === 0 || r[0] !== w[0]) return false;
  const n = Math.min(r.length, w.length);
  for (let i = 1; i < n; i++) if (r[i] !== w[i]) return false;
  return true;
}

const ELSEWHERE_OPT = /^(other|others|other location|other locations|none of the above|none of these|elsewhere|somewhere else|not listed|outside .*|another (location|city|country)|rest of .*)\b/;

/**
 * The option that honestly answers "where are you?" for a candidate at `where` ("Markham, ON, Canada"):
 * the option naming the city, else the region, else the country; failing that an explicit "Other" / "None of
 * the above" / "Elsewhere" option. null = no honest choice (never a different named place).
 */
export function placeOption<O extends { label: string; value: string }>(where: string, options: O[]): O | null {
  const w = locationParts(where);
  if (w.length === 0) return null;
  const opts = options.map((o) => ({ o, p: locationParts(o.label), t: clean(o.label) }));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const has = (t: string, word: string) => new RegExp(`(^|[^a-z])${esc(word)}([^a-z]|$)`).test(t);
  for (const word of w) {
    const hit = opts.find((x) => has(x.t, word) || x.p.includes(word));
    if (hit) return hit.o;
  }
  return opts.find((x) => ELSEWHERE_OPT.test(x.t))?.o ?? null;
}

/** The option naming this province / state, written out or abbreviated ("Ontario" <-> "ON"). null = none. */
export function regionOption<O extends { label: string; value: string }>(region: string, options: O[]): O | null {
  const full = (s: string): string => {
    const t = clean(s).replace(/\./g, '');
    return REGIONS[t] ?? t;
  };
  const want = full(region);
  return options.find((o) => full(o.label) === want) ?? null;
}
