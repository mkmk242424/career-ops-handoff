import { isBoardUrl } from '../resolve-apply.ts';

/**
 * Apply-link decoding. Boards wrap the employer's apply URL in a redirect carried in a query parameter
 *   LinkedIn:     /jobs/view/externalApply/<id>?url=<enc>&urlHash=..   and   /safety/go/?url=<enc>
 *   Indeed:       /applystart?...&applyUrl=<enc>...                      (/rc/clk?jk=.. carries nothing decodable)
 *   ZipRecruiter: ...?url=<enc> / apply_url=<enc>
 * We only DECODE the parameter; we never request the wrapper URL.
 */

const PARAMS = ['url', 'applyUrl', 'apply_url', 'externalApplyUrl', 'redirect', 'redirect_url', 'redirectUrl', 'dest', 'destination', 'targetUrl', 'u'];

function tryDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function asExternal(v: string | null): string | undefined {
  if (!v) return undefined;
  let cur = v.trim();
  // up to two extra layers of percent-encoding
  for (let i = 0; i < 3 && !/^https?:\/\//i.test(cur); i++) cur = tryDecode(cur);
  if (!/^https?:\/\//i.test(cur)) return undefined;
  try {
    const u = new URL(cur);
    if (isBoardUrl(u.href)) return undefined; // still a board link: nothing gained
    return u.href;
  } catch {
    return undefined;
  }
}

/** Employer apply URL carried inside a board redirect link, or undefined. A plain (non-board) URL is returned as is. */
export function decodeApplyHref(href: string | undefined | null, base: string): string | undefined {
  if (!href) return undefined;
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return undefined;
  }
  if (!isBoardUrl(u.href)) return /^https?:$/.test(u.protocol) ? u.href : undefined;
  for (const p of PARAMS) {
    const hit = asExternal(u.searchParams.get(p));
    if (hit) return hit;
  }
  return undefined;
}

export const decodeLinkedInApply = decodeApplyHref;
export const decodeIndeedApply = decodeApplyHref;
export const decodeZipRecruiterApply = decodeApplyHref;

/** "Posted 3 days ago", "2 weeks ago", "Just posted", "Today", "30+ days ago", "1 hour ago" -> ISO (approximate, day granularity). */
export function parseRelativeDate(text: string | undefined | null, now: Date): string | undefined {
  const t = (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  if (/just posted|today|just now|moments? ago|active today/.test(t)) return now.toISOString();
  if (/yesterday/.test(t)) return new Date(now.getTime() - 86_400_000).toISOString();
  const m = /(\d+)\+?\s*(minute|min|hour|hr|day|week|month|mo)s?\b/.exec(t);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2]!;
  const ms = unit.startsWith('min') ? 60_000 : unit.startsWith('h') ? 3_600_000 : unit.startsWith('d') ? 86_400_000 : unit.startsWith('w') ? 7 * 86_400_000 : 30 * 86_400_000;
  return new Date(now.getTime() - n * ms).toISOString();
}
