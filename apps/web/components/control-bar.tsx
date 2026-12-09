import { Pause, Play, Square, Zap, Rocket } from 'lucide-react';
import Link from 'next/link';
import { getSettings } from '@db/repos.ts';
import { controlStatus } from '@/lib/queries';
import { awaitingApprovalCount, subscriptionCallsToday } from '@/lib/apply-queries';
import { db } from '@/lib/db';
import { runDiscovery, runFull, setPaused, stopRun } from '@/app/actions';
import { Badge, Button } from './ui';
import { LocalTime } from './local-time';
import { fmtUsd } from '@/lib/utils';

function counters(c: Record<string, number> | null | undefined) {
  const e = Object.entries(c ?? {});
  return e.length ? e.map(([k, v]) => `${k} ${v}`).join(' · ') : '';
}

export async function ControlBar() {
  const [s, calls, awaiting, cfg] = await Promise.all([controlStatus(), subscriptionCallsToday(), awaitingApprovalCount(), getSettings(db())]);
  const cap = cfg.budget.dailySubscriptionCalls;
  const busy = !!s.active;
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-200 bg-white px-5 py-3 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center gap-2">
        {s.paused ? <Badge tone="blocked">PAUSED</Badge> : <Badge tone="ok">ACTIVE</Badge>}
        {s.active ? (
          <span className="flex items-center gap-1.5" title={counters(s.active.counters)}>
            <Badge tone="info">{s.active.status}</Badge>
            <span>{s.active.mode} run</span>
            <span className="text-zinc-500">started <LocalTime iso={s.active.startedAt.toISOString()} /></span>
            
          </span>
        ) : s.last ? (
          <span className="text-zinc-500">
            last run: {s.last.mode} <Badge tone={s.last.status === 'completed' ? 'ok' : s.last.status === 'failed' ? 'error' : 'neutral'}>{s.last.status}</Badge>{' '}
            <LocalTime iso={(s.last.completedAt ?? s.last.startedAt).toISOString()} />
          </span>
        ) : (
          <span className="text-zinc-500">no runs yet</span>
        )}
      </div>
      <div className="text-zinc-500" title="Calls through your Claude subscription (claude-cli) since 00:00 UTC, vs the daily cap in Settings">
        AI calls today: <span className="font-mono text-zinc-800 dark:text-zinc-200">{calls}{cap > 0 ? ` / ${cap}` : ''}</span>
        {s.spendToday > 0 && <span title="API spend since 00:00 UTC"> · API {fmtUsd(s.spendToday)}</span>}
      </div>
      {awaiting > 0 && (
        <Link href="/applications" className="rounded bg-sky-50 px-2 py-0.5 text-sky-700 no-underline ring-1 ring-inset ring-sky-200 dark:bg-sky-950 dark:text-sky-300 dark:ring-sky-900">
          {awaiting} awaiting your approval
        </Link>
      )}
      <div className="ml-auto flex items-center gap-2">
        <form action={runDiscovery}><Button disabled={busy} type="submit"><Zap size={14} /><span className="hidden sm:inline">Find jobs now</span></Button></form>
        <form action={runFull}><Button disabled={busy} type="submit"><Rocket size={14} /><span className="hidden sm:inline" title="Search, read links.csv and work the whole queue">Run everything</span></Button></form>
        <form action={stopRun}><Button variant="danger" disabled={!busy} type="submit"><Square size={14} /><span className="hidden sm:inline">Stop</span></Button></form>
        <form action={setPaused.bind(null, !s.paused)}>
          <Button type="submit">{s.paused ? <><Play size={14} /><span className="hidden sm:inline">Resume</span></> : <><Pause size={14} /><span className="hidden sm:inline">Pause</span></>}</Button>
        </form>
      </div>
    </header>
  );
}
