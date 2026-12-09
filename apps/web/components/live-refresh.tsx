'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Re-fetches the server component tree whenever the agent records an event (SSE: /api/events/stream), at most once a
 * second. `actions` limits it to those event actions (a trailing `*` matches a prefix). Falls back to refreshing every
 * `pollSeconds` when the stream is unavailable. Renders a small live / polling indicator.
 */
export function LiveRefresh({ actions, pollSeconds = 10 }: { actions?: readonly string[]; pollSeconds?: number }) {
  const router = useRouter();
  const [live, setLive] = useState<'live' | 'polling' | 'connecting'>('connecting');
  const key = actions?.join(',') ?? '';
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const wanted = key ? key.split(',') : null;
    const matches = (action: string) => !wanted || wanted.some((w) => (w.endsWith('*') ? action.startsWith(w.slice(0, -1)) : w === action));
    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    const refreshSoon = () => {
      if (pending.current || closed) return;
      pending.current = setTimeout(() => {
        pending.current = null;
        if (!closed) router.refresh();
      }, 1000);
    };
    const startPolling = () => {
      if (poll || closed) return;
      setLive('polling');
      poll = setInterval(() => {
        if (document.visibilityState === 'visible') router.refresh();
      }, pollSeconds * 1000);
    };

    try {
      es = new EventSource('/api/events/stream');
      es.onopen = () => setLive('live');
      es.onmessage = (m) => {
        try {
          if (matches(String((JSON.parse(m.data) as { action?: unknown }).action ?? ''))) refreshSoon();
        } catch {
          /* ignore a malformed frame */
        }
      };
      es.onerror = () => {
        // EventSource reconnects on its own; only a fully closed stream needs polling.
        if (es?.readyState === EventSource.CLOSED) startPolling();
        else setLive('connecting');
      };
    } catch {
      startPolling();
    }
    // Catch up on anything missed while the tab was in the background.
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshSoon();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      closed = true;
      es?.close();
      if (poll) clearInterval(poll);
      if (pending.current) clearTimeout(pending.current);
      pending.current = null;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [router, key, pollSeconds]);

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
      <span className={`inline-block h-1.5 w-1.5 rounded-full ${live === 'live' ? 'bg-emerald-500' : live === 'polling' ? 'bg-amber-500' : 'bg-zinc-400'}`} />
      {live === 'live' ? 'live' : live === 'polling' ? `refreshing every ${pollSeconds}s` : 'connecting'}
    </span>
  );
}
