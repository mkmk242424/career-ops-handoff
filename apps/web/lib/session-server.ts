import 'server-only';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, verifySession } from './session';

/** Defense in depth: every server action asserts the session itself, independent of proxy.ts. */
export async function assertSession(): Promise<void> {
  const jar = await cookies();
  if (!verifySession(jar.get(SESSION_COOKIE)?.value)) {
    throw new Error('Unauthorized: open the dashboard via `npm start` or `npm run dashboard:login`.');
  }
}
