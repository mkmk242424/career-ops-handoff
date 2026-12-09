// Pure URL safety helpers (unit-testable). Source payloads are untrusted.

/** Returns the normalized URL only when it parses as an http(s) URL with a host; otherwise null. */
export function safeHttp(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const p = new URL(u.trim());
    return (p.protocol === 'http:' || p.protocol === 'https:') && p.hostname ? p.href : null;
  } catch {
    return null;
  }
}

/** Markdown link targets: http(s) URLs, #anchors, or same-origin paths ('/x', never '//host' or '/\\host'). */
export function isSafeMarkdownHref(h: string): boolean {
  if (/^#/.test(h)) return true;
  if (/^\/[^/\\]/.test(h)) return true;
  return safeHttp(h) !== null && /^https?:\/\//i.test(h);
}
