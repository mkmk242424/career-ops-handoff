// Gatekeeper for every request (pages, server actions, /api/*, /files/*): Host/Origin allowlist, then session cookie.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { guardRequest, parseCookie, verifySession, SESSION_COOKIE } from './lib/session';

const text = (status: number, body: string) =>
  new NextResponse(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

const LOGIN_PAGE = `<!doctype html><meta charset="utf-8"><title>Login required</title>
<body style="font-family:system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">
<h1>Login required</h1>
<p>Open the dashboard from <code>npm start</code> (it opens the browser already signed in), or run <code>npm run dashboard:login</code> to get a fresh one-time link.</p></body>`;

export function proxy(req: NextRequest) {
  const reason = guardRequest({
    method: req.method,
    host: req.headers.get('host'),
    origin: req.headers.get('origin'),
    secFetchSite: req.headers.get('sec-fetch-site'),
  });
  if (reason) return text(403, `Forbidden: ${reason}`);

  const path = req.nextUrl.pathname;
  if (path === '/auth') return NextResponse.next(); // the route verifies the one-time code itself
  if (verifySession(parseCookie(req.headers.get('cookie'), SESSION_COOKIE))) return NextResponse.next();

  const isPage = (req.method === 'GET' || req.method === 'HEAD') && !path.startsWith('/api/') && !path.startsWith('/files/') && !req.headers.has('rsc');
  if (isPage) {
    return new NextResponse(LOGIN_PAGE, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return text(401, 'Unauthorized');
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
