import { createHash } from 'node:crypto';
import type { SENIORITIES } from '../job.ts';

/** Company name for comparisons: lowercase letters and digits only. */
export function normalizeCompany(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

type Seniority = (typeof SENIORITIES)[number];
type RemotePolicy = 'remote' | 'hybrid' | 'onsite' | 'unknown';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

// ── URL canonicalization ────────────────────────────────────────────────────

const ALWAYS_STRIP_PARAMS = new Set([
  'gh_src',
  'lever-source',
  'lever-origin',
  'ref',
  'source',
  'src',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

function isGreenhouseHost(host: string): boolean {
  return host === 'greenhouse.io' || host.endsWith('.greenhouse.io');
}

/**
 * Canonical form used for URL dedup. Lowercases host, drops default ports, the fragment, a
 * trailing slash and tracking params (utm_*, gh_src, lever-source, ref, source, ...). Remaining
 * params are sorted. `gh_jid` is the job identity on company-hosted Greenhouse embeds
 * (company.com/careers?gh_jid=123) so it is KEPT there, and only dropped on greenhouse.io hosts
 * where the id is already in the path.
 */
export function canonicalizeUrl(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return input.trim();
  }
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) u.port = '';

  const gh = isGreenhouseHost(u.hostname);
  const kept: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams) {
    const key = k.toLowerCase();
    if (key.startsWith('utm_')) continue;
    if (ALWAYS_STRIP_PARAMS.has(key)) continue;
    if (key === 'gh_jid' && gh) continue;
    kept.push([k, v]);
  }
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  u.search = '';
  for (const [k, v] of kept) u.searchParams.append(k, v);

  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  let out = u.toString();
  // URL#toString keeps a bare "/" for root paths; drop it for stability.
  if (u.pathname === '/' && !u.search) out = out.replace(/\/$/, '');
  return out;
}

// ── Title ───────────────────────────────────────────────────────────────────

export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9+#.]+/g, ' ')
    .replace(/(^|\s)\.+|\.+(\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferSeniority(title: string): Seniority {
  const t = ` ${title.toLowerCase().replace(/[^a-z0-9+#]+/g, ' ')} `;
  const has = (re: RegExp): boolean => re.test(t);
  if (has(/ (intern|interns|internship|co op|coop|working student|werkstudent) /)) return 'intern';
  if (has(/ (chief|cto|ceo|cio|coo|cpo|svp|evp|vp|vice president) /)) return 'executive';
  if (has(/ (director|head of|head) /)) return 'director';
  if (has(/ principal /)) return 'principal';
  if (has(/ staff /)) return 'staff';
  if (has(/ (senior|sr|iii|3) /)) return 'senior';
  if (has(/ (junior|jr|entry level|entry|graduate|new grad|associate) /)) return 'junior';
  if (has(/ (lead|leader) /)) return 'lead';
  if (has(/ manager /)) return 'manager';
  if (has(/ (mid|mid level|intermediate|ii|2) /)) return 'mid';
  return 'unknown';
}

export function inferRemotePolicy(texts: readonly string[]): RemotePolicy {
  const t = texts.join(' \n ').toLowerCase();
  if (/\bhybrid\b/.test(t)) return 'hybrid';
  const stripped = t.replace(/\b(not|non|no)[- ]remote\b/g, ' ');
  if (/\bremote\b|work from home|\bwfh\b|\bdistributed\b|work from anywhere|\banywhere\b/.test(stripped)) return 'remote';
  if (/\bon[- ]?site\b|\bin[- ]office\b|\bin[- ]person\b|\bnot remote\b/.test(t)) return 'onsite';
  return 'unknown';
}

// ── Location → country ──────────────────────────────────────────────────────

const CA_PROVINCES: Record<string, string> = {
  ab: 'alberta', bc: 'british columbia', mb: 'manitoba', nb: 'new brunswick', nl: 'newfoundland and labrador',
  ns: 'nova scotia', nt: 'northwest territories', nu: 'nunavut', on: 'ontario', pe: 'prince edward island',
  qc: 'quebec', sk: 'saskatchewan', yt: 'yukon',
};
const US_STATES: Record<string, string> = {
  al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california', co: 'colorado', ct: 'connecticut',
  de: 'delaware', fl: 'florida', ga: 'georgia', hi: 'hawaii', id: 'idaho', il: 'illinois', in: 'indiana', ia: 'iowa',
  ks: 'kansas', ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland', ma: 'massachusetts', mi: 'michigan',
  mn: 'minnesota', ms: 'mississippi', mo: 'missouri', mt: 'montana', ne: 'nebraska', nv: 'nevada', nh: 'new hampshire',
  nj: 'new jersey', nm: 'new mexico', ny: 'new york', nc: 'north carolina', nd: 'north dakota', oh: 'ohio',
  ok: 'oklahoma', or: 'oregon', pa: 'pennsylvania', ri: 'rhode island', sc: 'south carolina', sd: 'south dakota',
  tn: 'tennessee', tx: 'texas', ut: 'utah', vt: 'vermont', va: 'virginia', wa: 'washington', wv: 'west virginia',
  wi: 'wisconsin', wy: 'wyoming', dc: 'district of columbia',
};
/** Tier 1: country names/aliases and province/state full names (unambiguous enough to trust). */
const PLACES: Record<string, string> = {};
/** Tier 3: well-known cities (weaker: "London, ON" must still resolve to Canada). */
const CITIES: Record<string, string> = {};
function add(table: Record<string, string>, code: string, names: readonly string[]): void {
  for (const n of names) table[n] = code;
}
add(PLACES, 'CA', ['canada', 'canadian', ...Object.values(CA_PROVINCES), 'quebec city']);
add(PLACES, 'US', ['united states', 'united states of america', 'usa', 'u.s.', 'u.s.a.', 'america', ...Object.values(US_STATES)]);
add(PLACES, 'GB', ['united kingdom', 'uk', 'u.k.', 'great britain', 'england', 'scotland', 'wales', 'northern ireland']);
add(PLACES, 'DE', ['germany', 'deutschland']);
add(PLACES, 'FR', ['france']);
add(PLACES, 'IE', ['ireland']);
add(PLACES, 'NL', ['netherlands', 'the netherlands', 'holland']);
add(PLACES, 'ES', ['spain']);
add(PLACES, 'PT', ['portugal']);
add(PLACES, 'IT', ['italy']);
add(PLACES, 'CH', ['switzerland']);
add(PLACES, 'SE', ['sweden']);
add(PLACES, 'PL', ['poland']);
add(PLACES, 'IN', ['india']);
add(PLACES, 'AU', ['australia']);
add(PLACES, 'NZ', ['new zealand']);
add(PLACES, 'SG', ['singapore']);
add(PLACES, 'JP', ['japan']);
add(PLACES, 'IL', ['israel']);
add(PLACES, 'BR', ['brazil', 'brasil']);
add(PLACES, 'MX', ['mexico', 'méxico']);
add(PLACES, 'AE', ['united arab emirates', 'uae']);
// More countries, so worldwide boards (Capco, GitLab, ...) resolve and the market rule can reject them.
for (const [code, names] of Object.entries({
  AT: ['austria'], BE: ['belgium'], DK: ['denmark'], NO: ['norway'], FI: ['finland'], EE: ['estonia'], LV: ['latvia'],
  LT: ['lithuania'], CZ: ['czech republic', 'czechia'], SK: ['slovakia'], HU: ['hungary'], RO: ['romania'],
  BG: ['bulgaria'], UA: ['ukraine'], RS: ['serbia'], HR: ['croatia'], GR: ['greece'], TR: ['turkey', 'türkiye'],
  CY: ['cyprus'], MT: ['malta'], LU: ['luxembourg'], CO: ['colombia'], AR: ['argentina'], CL: ['chile'], PE: ['peru'],
  UY: ['uruguay'], EC: ['ecuador'], CR: ['costa rica'], GT: ['guatemala'], PH: ['philippines'], CN: ['china', 'hong kong'],
  TW: ['taiwan'], KR: ['south korea', 'korea'], TH: ['thailand'], VN: ['vietnam', 'viet nam'],
  ID: ['indonesia'], MY: ['malaysia'], PK: ['pakistan'], BD: ['bangladesh'], LK: ['sri lanka'], SA: ['saudi arabia'],
  QA: ['qatar'], EG: ['egypt'], NG: ['nigeria'], KE: ['kenya'], ZA: ['south africa'], MA: ['morocco'],
})) add(PLACES, code, names);

add(CITIES, 'CA', ['toronto', 'vancouver', 'montreal', 'montréal', 'ottawa', 'calgary', 'edmonton', 'waterloo', 'kitchener', 'winnipeg', 'halifax', 'mississauga']);
add(CITIES, 'US', [
  'san francisco', 'new york city', 'nyc', 'seattle', 'austin', 'boston', 'chicago', 'los angeles', 'san diego',
  'san jose', 'denver', 'atlanta', 'portland', 'palo alto', 'mountain view', 'sunnyvale', 'menlo park',
  'redwood city', 'brooklyn', 'miami', 'dallas', 'houston', 'philadelphia', 'pittsburgh', 'washington dc',
]);
add(CITIES, 'GB', ['london', 'manchester', 'edinburgh']);
add(CITIES, 'DE', ['berlin', 'munich', 'münchen', 'hamburg', 'frankfurt']);
add(CITIES, 'FR', ['paris', 'lyon']);
add(CITIES, 'IE', ['dublin']);
add(CITIES, 'NL', ['amsterdam']);
add(CITIES, 'ES', ['madrid', 'barcelona']);
add(CITIES, 'PT', ['lisbon']);
add(CITIES, 'IT', ['milan', 'rome']);
add(CITIES, 'CH', ['zurich', 'zürich', 'geneva']);
add(CITIES, 'SE', ['stockholm']);
add(CITIES, 'PL', ['warsaw', 'krakow']);
add(CITIES, 'IN', ['bangalore', 'bengaluru', 'mumbai', 'hyderabad', 'delhi']);
add(CITIES, 'AU', ['sydney', 'melbourne']);
add(CITIES, 'NZ', ['auckland']);
add(CITIES, 'JP', ['tokyo']);
add(CITIES, 'IL', ['tel aviv']);
add(CITIES, 'BR', ['sao paulo', 'são paulo']);
add(CITIES, 'MX', ['mexico city']);
add(CITIES, 'AE', ['dubai']);
add(CITIES, 'CA', ['markham', 'richmond hill', 'vaughan', 'oakville', 'burlington', 'hamilton', 'brampton', 'scarborough', 'north york', 'etobicoke', 'pickering', 'ajax', 'whitby', 'oshawa', 'guelph', 'gta', 'greater toronto area']);
for (const [code, names] of Object.entries({
  CO: ['bogota', 'bogotá', 'medellin', 'medellín'], SK: ['bratislava'], CZ: ['prague', 'brno'], RO: ['bucharest', 'cluj'],
  HU: ['budapest'], UA: ['kyiv', 'kiev', 'lviv'], PH: ['manila'], CN: ['shanghai', 'beijing', 'shenzhen'], TH: ['bangkok'],
  KR: ['seoul'], TW: ['taipei'], AR: ['buenos aires'], CL: ['santiago'], PE: ['lima'], ZA: ['cape town', 'johannesburg'],
  NG: ['lagos'], KE: ['nairobi'], EG: ['cairo'], TR: ['istanbul'], AT: ['vienna'], BE: ['brussels'], DK: ['copenhagen'],
  NO: ['oslo'], FI: ['helsinki'], EE: ['tallinn'], GR: ['athens'], SG: ['singapore'],
})) add(CITIES, code, names);

/** Two-letter tokens accepted as an ISO country code (e.g. "Remote - US"). UK is mapped to GB. */
const COUNTRY_CODES = new Set(['CA', 'US', 'GB', 'UK', 'DE', 'FR', 'IE', 'NL', 'ES', 'PT', 'IT', 'CH', 'SE', 'PL', 'IN', 'AU', 'NZ', 'SG', 'JP', 'IL', 'BR', 'MX', 'AE']);

const REMOTE_WORDS = /^(remote|hybrid|on-?site|anywhere|worldwide|global|emea|apac|latam|north america|nam|hq|headquarters|home|virtual|distributed|flexible|multiple locations?|various)$/;

function splitLocation(loc: string): string[] {
  return loc
    .toLowerCase()
    .split(/[,;|/()–—-]|\bor\b/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const isoOf = (tok: string): string => (tok.toUpperCase() === 'UK' ? 'GB' : tok.toUpperCase());

function resolveSet(codes: Set<string>): string | undefined {
  return codes.size === 1 ? [...codes][0] : undefined;
}

function countryOfLocation(loc: string): string | undefined {
  const tokens = splitLocation(loc);

  // Tier 1: country names, province/state full names.
  const tier1 = new Set<string>();
  for (const tok of tokens) if (PLACES[tok]) tier1.add(PLACES[tok]!);
  if (tier1.size > 0) return resolveSet(tier1);

  // Tier 2: two-letter abbreviations. After a city ("Austin, TX") they are provinces/states;
  // "CA" there is California (US), not Canada - unless a Canadian city is also named.
  const cityCodes = new Set<string>();
  for (const tok of tokens) if (CITIES[tok]) cityCodes.add(CITIES[tok]!);
  const tier2 = new Set<string>();
  tokens.forEach((tok, i) => {
    if (tok.length !== 2) return;
    const afterPlace = i > 0 && !REMOTE_WORDS.test(tokens[0]!);
    if (afterPlace) {
      if (tok in CA_PROVINCES) tier2.add('CA');
      else if (tok === 'ca' && cityCodes.has('CA')) tier2.add('CA');
      else if (tok in US_STATES) tier2.add('US');
      else if (COUNTRY_CODES.has(tok.toUpperCase())) tier2.add(isoOf(tok));
    } else if (COUNTRY_CODES.has(tok.toUpperCase())) {
      tier2.add(isoOf(tok)); // standalone or after "Remote": ISO country code
    } else if (i === 0 && tokens.length > 1 && tok in CA_PROVINCES) {
      tier2.add('CA');
    }
  });
  if (tier2.size > 0) return resolveSet(tier2);

  // Tier 3: well-known cities.
  return resolveSet(cityCodes);
}

/**
 * Per-location countries: the distinct resolved countries plus how many locations could not be
 * resolved. Lets the market rule reject multi-country postings ("Madrid; Munich; Sydney") where
 * `inferCountry` (single country only) has nothing to say.
 */
export function inferCountries(locations: readonly string[]): { countries: Set<string>; unresolved: number } {
  const countries = new Set<string>();
  let unresolved = 0;
  for (const loc of locations) {
    const c = countryOfLocation(loc);
    if (c) countries.add(c);
    else unresolved++;
  }
  return { countries, unresolved };
}

/**
 * Country (ISO-2) for a set of location strings. Returns undefined when nothing is resolvable
 * or when the locations span multiple distinct countries.
 * "Toronto, ON" -> CA; "San Francisco, CA" -> US (California); "Remote - Canada" -> CA.
 */
export function inferCountry(locations: readonly string[]): string | undefined {
  const countries = new Set<string>();
  for (const loc of locations) {
    const c = countryOfLocation(loc);
    if (c) countries.add(c);
  }
  return resolveSet(countries);
}

/**
 * Stable bucket for fingerprinting: per location "<first place>:<country>", deduped and sorted.
 * "Toronto, ON" and "Toronto, Ontario, Canada" both -> "toronto:ca".
 */
export function locationBucket(locations: readonly string[]): string {
  const keys = new Set<string>();
  for (const loc of locations) {
    const tokens = splitLocation(loc);
    if (tokens.length === 0) continue;
    const first = tokens[0]!.replace(/[^a-z0-9 ]/g, '').trim();
    const country = (countryOfLocation(loc) ?? '').toLowerCase();
    keys.add(`${first}:${country}`);
  }
  if (keys.size === 0) return 'unknown';
  return [...keys].sort().join(';');
}


export function fingerprint(company: string, title: string, locations: readonly string[]): string {
  return sha256(`${normalizeCompany(company)}|${normalizeTitle(title)}|${locationBucket(locations)}`);
}

export function descHash(text: string): string {
  return sha256(text.replace(/\s+/g, ' ').trim().toLowerCase());
}
