import { NextResponse } from 'next/server';
import { consumeLoginCode, dashboardToken, sessionCookieHeader } from '@/lib/session';

export const dynamic = 'force-dynamic';

/** One-time login: /auth?t=<code> (code minted by `npm start` / `npm run dashboard:login`). */
export function GET(req: Request) {
  const token = dashboardToken();
  const code = new URL(req.url).searchParams.get('t');
  if (!token || !consumeLoginCode(code)) {
    return new NextResponse('Invalid or expired login link. Run `npm run dashboard:login` for a new one.', {
      status: 401,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return new NextResponse(null, { status: 303, headers: { location: '/', 'set-cookie': sessionCookieHeader(token), 'cache-control': 'no-store' } });
}
