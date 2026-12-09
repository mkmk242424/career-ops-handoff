import { newListenClient } from '@/lib/db';
import { getEvent } from '@/lib/queries';
import { toDTO } from '@/lib/event-meta';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** SSE: one `data:` frame per agent_events row (pg LISTEN agent_events, payload = id). */
export async function GET(req: Request) {
  const enc = new TextEncoder();
  const client = newListenClient();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    client.removeAllListeners();
    client.end().catch(() => {});
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        if (cleaned) return;
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          cleanup();
        }
      };
      const close = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      // Client already gone before we started: nothing to set up (and nothing to leak).
      if (req.signal.aborted) return close();
      req.signal.addEventListener('abort', close, { once: true });
      client.on('error', close);
      client.on('end', close);
      try {
        await client.connect();
        if (cleaned || req.signal.aborted) return close();
        client.on('notification', async (n) => {
          if (cleaned) return;
          const id = Number(n.payload);
          if (!Number.isFinite(id)) return;
          try {
            const row = await getEvent(id);
            if (cleaned) return;
            if (row) send(`id: ${row.id}\ndata: ${JSON.stringify(toDTO(row))}\n\n`);
          } catch {
            /* skip this one; client polling/next event catches up */
          }
        });
        await client.query('LISTEN agent_events');
        if (cleaned || req.signal.aborted) return close();
        send('retry: 3000\n: connected\n\n');
        heartbeat = setInterval(() => send(': heartbeat\n\n'), 25_000);
      } catch {
        close();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
