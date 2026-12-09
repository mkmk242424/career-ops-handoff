// What a pasted job link is, and one stable key per posting so the same job pasted twice (or with different tracking
// parameters) becomes one job. Pure functions: no network.
import { indeedJobId, linkedinJobId, zipJobId } from '@career-ops/sources';

export type LinkKind = 'linkedin' | 'indeed' | 'ziprecruiter' | 'google' | 'direct';

export interface ClassifiedLink {
  kind: LinkKind;
  /** Unique per posting within its kind, e.g. "linkedin:4475706427". */
  key: string;
  /** The URL the agent opens: tracking noise dropped where the board allows it. */
  url: string;
}

function hostOf(u: URL): string {
  return u.hostname.toLowerCase().replace(/^www\./, '');
}

export function linkKind(raw: string): LinkKind | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const h = hostOf(u);
  if (h === 'linkedin.com' || h.endsWith('.linkedin.com')) return 'linkedin';
  if (h === 'indeed.com' || h.endsWith('.indeed.com')) return 'indeed';
  if (/(^|\.)ziprecruiter\.(com|ca)$/.test(h)) return 'ziprecruiter';
  if (/(^|\.)google\.[a-z.]+$/.test(h)) return 'google';
  return 'direct';
}

/** Google for Jobs keeps the posting id in `htidocid` (the panel) or `vhid` (older links). */
export function googleJobId(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    const fromParam = u.searchParams.get('htidocid') ?? u.searchParams.get('vhid');
    if (fromParam) return fromParam;
    const hash = /htidocid=([^&]+)/.exec(u.hash)?.[1];
    return hash ? decodeURIComponent(hash) : undefined;
  } catch {
    return undefined;
  }
}

/** Classify a pasted link. Null when it is not a usable http(s) URL. */
export function classifyLink(raw: string): ClassifiedLink | null {
  const kind = linkKind(raw);
  if (!kind) return null;
  const url = raw.trim();
  switch (kind) {
    case 'linkedin': {
      const id = linkedinJobId(url);
      return id ? { kind, key: `linkedin:${id}`, url: `https://www.linkedin.com/jobs/view/${id}/` } : { kind, key: `linkedin:${url}`, url };
    }
    case 'indeed': {
      const id = indeedJobId(url);
      const host = new URL(url).hostname;
      return id ? { kind, key: `indeed:${id}`, url: `https://${host}/viewjob?jk=${id}` } : { kind, key: `indeed:${url}`, url };
    }
    case 'ziprecruiter': {
      const id = zipJobId(url);
      return { kind, key: `ziprecruiter:${id ?? url}`, url };
    }
    case 'google': {
      const id = googleJobId(url);
      return { kind, key: `google:${id ?? url}`, url };
    }
    case 'direct': {
      // An employer / ATS link: the URL without its query string and fragment is the posting
      const u = new URL(url);
      const keep = ['gh_jid', 'ashby_jid', 'lever-origin'].filter((p) => u.searchParams.has(p));
      const bare = `${u.origin}${u.pathname.replace(/\/+$/, '')}${keep.length ? `?${keep.map((p) => `${p}=${u.searchParams.get(p)}`).join('&')}` : ''}`;
      return { kind, key: `direct:${bare.toLowerCase()}`, url };
    }
  }
}
