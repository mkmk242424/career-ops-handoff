import { Badge } from './ui';
import { LocalTime } from './local-time';
import { MAIL_META, senderName, type TrackerMail } from '@/lib/tracker';

/** The employer emails matched to one application, newest first. */
export function EmailTimeline({ mails }: { mails: readonly TrackerMail[] }) {
  return (
    <ol className="space-y-2">
      {[...mails].reverse().map((m) => {
        const meta = MAIL_META[m.category] ?? { label: m.category, tone: 'neutral' as const };
        return (
          <li key={m.id} className="rounded-lg border border-zinc-200 p-2.5 text-xs dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={meta.tone}>{meta.label}</Badge>
              <span className="min-w-0 flex-1 break-words font-medium text-zinc-800 dark:text-zinc-200">{m.subject || '(no subject)'}{(m.count ?? 1) > 1 && <span className="font-normal text-zinc-500"> ×{m.count}</span>}</span>
              <span className="shrink-0 text-zinc-500"><LocalTime iso={m.receivedAt} /></span>
            </div>
            <div className="mt-1 break-words text-zinc-500" title={m.from}>from {senderName(m.from) || 'unknown sender'}</div>
            {m.summary && <p className="mt-1 break-words text-zinc-700 dark:text-zinc-300">{m.summary}</p>}
            {m.action && <p className="mt-1 break-words font-medium text-amber-700 dark:text-amber-300">To do: {m.action}</p>}
          </li>
        );
      })}
    </ol>
  );
}
