'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/** Re-fetches the server component tree every `seconds` while mounted (pauses while the tab is hidden). */
export function AutoRefresh({ seconds = 5 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}
