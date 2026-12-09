import Link from 'next/link';
import { KeyRound, Mail, MessageSquareText, Send, TriangleAlert } from 'lucide-react';
import type { NeedsItem } from '@/lib/overview-queries';
import { answerGapInterview, sendNow, submitSecurityCode } from '@/app/needs-actions';
import { resolveTask } from '@/app/actions';
import { cvEmployers } from '@/lib/cv-employers';
import { GapInterviewForm, SecurityCodeForm, type GapSkillView } from './needs-forms';
import { Button } from './ui';
import { LocalTime } from './local-time';

const ICON: Record<string, typeof Mail> = { SECURITY_CODE: KeyRound, SEND_NOW: Send, EMPLOYER_REPLY: Mail, GAP_INTERVIEW: MessageSquareText };

function parseSkills(s: string | null): GapSkillView[] {
  try {
    const v = JSON.parse(s ?? '[]');
    return Array.isArray(v) ? (v as GapSkillView[]) : [];
  } catch {
    return [];
  }
}

function Item({ t, employers }: { t: NeedsItem; employers: string[] }) {
  const Icon = ICON[t.type] ?? TriangleAlert;
  const urgent = t.type === 'SECURITY_CODE';
  return (
    <li className={urgent ? 'space-y-3 bg-sky-50/60 p-4 dark:bg-sky-950/30' : 'space-y-3 p-4'}>
      <div className="flex items-start gap-3">
        <Icon size={18} className={urgent ? 'mt-0.5 shrink-0 text-sky-600' : 'mt-0.5 shrink-0 text-zinc-400'} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-medium">{t.title}</span>
            <span className="text-xs text-zinc-500"><LocalTime iso={t.createdAt.toISOString()} /></span>
          </div>
          {t.question && <p className="mt-1 text-sm text-zinc-700 dark:text-zinc-300">{t.question}</p>}
          {t.reason && t.type !== 'GAP_INTERVIEW' && <p className="mt-0.5 text-xs text-zinc-500">{t.reason}</p>}
          {t.type === 'EMPLOYER_REPLY' && t.suggestion && (
            <pre className="mt-2 max-w-2xl whitespace-pre-wrap rounded-md bg-zinc-50 p-3 font-sans text-xs text-zinc-700 ring-1 ring-zinc-200 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-800">{t.suggestion}</pre>
          )}
          <div className="mt-1 flex flex-wrap gap-x-3 text-xs">
            {t.links.map((l) => (
              <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">{l.label}</a>
            ))}
            {t.applicationId && <Link href={`/applications/${t.applicationId}`}>application</Link>}
            {t.jobId && t.company && <span className="text-zinc-500">{t.company}</span>}
          </div>
        </div>
      </div>
      <div className="pl-8">
        {t.type === 'SECURITY_CODE' ? (
          <SecurityCodeForm action={submitSecurityCode.bind(null, t.id)} />
        ) : t.type === 'SEND_NOW' ? (
          <div className="flex gap-2">
            <form action={sendNow.bind(null, t.id)}><Button type="submit" variant="default">Send now</Button></form>
            <form action={resolveTask.bind(null, t.id, 'skipped')}><Button type="submit">Skip this job</Button></form>
          </div>
        ) : t.type === 'GAP_INTERVIEW' ? (
          <GapInterviewForm action={answerGapInterview.bind(null, t.id)} skills={parseSkills(t.suggestion)} employers={employers} />
        ) : t.type === 'APPROVE_SUBMISSION' && t.applicationId ? (
          <Link href={`/applications/${t.applicationId}`} className="inline-flex h-9 items-center rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white no-underline dark:bg-zinc-100 dark:text-zinc-900">Review &amp; approve</Link>
        ) : (
          <div className="flex gap-2">
            <form action={resolveTask.bind(null, t.id, 'done')}><Button type="submit" variant="default">Done</Button></form>
            <form action={resolveTask.bind(null, t.id, 'skipped')}><Button type="submit">Dismiss</Button></form>
          </div>
        )}
      </div>
    </li>
  );
}

export function NeedsList({ items }: { items: NeedsItem[] }) {
  const employers = items.some((t) => t.type === 'GAP_INTERVIEW') ? cvEmployers() : [];
  return (
    <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
      {items.map((t) => (
        <Item key={t.id} t={t} employers={employers} />
      ))}
    </ul>
  );
}
