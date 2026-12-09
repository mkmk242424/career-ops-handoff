'use client';
import { useEffect, useState } from 'react';

function relative(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Renders in the viewer's timezone after mount (server TZ would mismatch). */
export function LocalTime({ iso, mode = 'relative' }: { iso: string | null | undefined; mode?: 'relative' | 'exact' }) {
  const [txt, setTxt] = useState<{ rel: string; exact: string } | null>(null);
  useEffect(() => {
    if (!iso) return;
    const t = new Date(iso).getTime();
    const upd = () => setTxt({ rel: relative(t), exact: new Date(t).toLocaleString() });
    upd();
    if (mode !== 'relative') return;
    const h = setInterval(upd, 15_000);
    return () => clearInterval(h);
  }, [iso, mode]);
  if (!iso) return <span className="text-zinc-400">–</span>;
  return (
    <time dateTime={iso} title={txt?.exact ?? iso} suppressHydrationWarning>
      {txt ? (mode === 'relative' ? txt.rel : txt.exact) : ''}
    </time>
  );
}
