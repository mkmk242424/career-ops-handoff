import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { recentlyResolvedTasks } from '@/lib/review-queries';
import { inboxTasks, type InboxTask } from '@/lib/apply-queries';
import { getSettings } from '@db/repos.ts';
import { db } from '@/lib/db';
import { defaultSaveAsStanding, inboxGroupOf, standingKeyFor, type InboxGroup } from '@/lib/standing';
import { resolveTask } from '@/app/actions';
import { AnswerForm } from '@/components/answer-form';
import { Badge, Button, Card, CardHeader, Empty, PageTitle, type Tone } from '@/components/ui';
import { LocalTime } from '@/components/local-time';
import { NeedsList } from '@/components/needs-list';
import { needsYou } from '@/lib/overview-queries';

const SPECIAL = new Set(['SECURITY_CODE', 'SEND_NOW', 'GAP_INTERVIEW', 'EMPLOYER_REPLY']);

export const dynamic = 'force-dynamic';

const TYPE_TONE: Record<string, Tone> = {
  SETUP: 'violet',
  HIGH_VALUE_JOB: 'ok',
  SOURCE_BROKEN: 'blocked',
  SOURCE_BLOCKED: 'blocked',
  FAILURE: 'error',
  APPROVE_SUBMISSION: 'info',
  FIELD_DECISION: 'info',
  AUTH_REQUIRED: 'blocked',
  BLOCKED_CAPTCHA: 'blocked',
  CAPTCHA: 'blocked',
  APPLY_MANUALLY: 'blocked',
  PROFILE_GAP: 'rejected',
  SUBMISSION_UNCONFIRMED: 'error',
  SEND_NOW: 'info',
};

const safeHref = (h: string) => (/^https?:\/\//i.test(h) || /^\/[^/\\]/.test(h) ? h : null);

const GROUPS: Array<{ key: InboxGroup; title: string; hint: string }> = [
  { key: 'approve', title: 'Approve to send', hint: 'Filled and ready. Review each one, then approve.' },
  { key: 'answer', title: 'Answer to continue', hint: 'The agent will not guess these. Drafted answers are AI drafts grounded in your CV: edit freely.' },
  { key: 'fix', title: 'Fix to continue', hint: 'Something is blocking the agent.' },
  { key: 'look', title: 'Worth a look', hint: 'High-scoring jobs the agent found.' },
  { key: 'other', title: 'Other', hint: '' },
];

function Links({ t }: { t: InboxTask }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {t.applicationId && <Link href={`/applications/${t.applicationId}`}>application</Link>}
      {t.jobId && t.company && <span className="text-zinc-500">{t.company} - {t.jobTitle}</span>}
      {t.links.map((l, i) => {
        const href = safeHref(l.href);
        if (!href) return <span key={i} className="text-zinc-500">{l.label}</span>;
        return href.startsWith('/') ? (
          <Link key={i} href={href}>{l.label}</Link>
        ) : (
          <a key={i} href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">{l.label} <ExternalLink size={11} /></a>
        );
      })}
    </div>
  );
}

function Head({ t }: { t: InboxTask }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge tone={TYPE_TONE[t.type] ?? 'neutral'} className="font-mono">{t.type}</Badge>
      <span className="font-medium">{t.title}</span>
      <span className="text-[11px] text-zinc-500"><LocalTime iso={t.createdAt.toISOString()} /></span>
    </div>
  );
}

function GenericItem({ t }: { t: InboxTask }) {
  const approve = t.type === 'APPROVE_SUBMISSION';
  return (
    <li className="flex flex-wrap items-start gap-3 p-3">
      <div className="min-w-0 flex-1 space-y-1">
        <Head t={t} />
        {t.reason && <p className="text-xs text-zinc-600 dark:text-zinc-400">{t.reason}</p>}
        {t.question && <p className="text-xs">{t.question}</p>}
        {t.suggestion && <p className="text-xs text-zinc-500">Suggestion: {t.suggestion}</p>}
        <Links t={t} />
      </div>
      <div className="flex shrink-0 gap-1.5">
        {approve && t.applicationId ? (
          <Link href={`/applications/${t.applicationId}`} className="inline-flex h-7 items-center rounded bg-zinc-900 px-2.5 text-xs font-medium text-white no-underline dark:bg-zinc-100 dark:text-zinc-900">Review &amp; approve</Link>
        ) : (
          <form action={resolveTask.bind(null, t.id, 'done')}><Button type="submit" variant="default">Mark done</Button></form>
        )}
        <form action={resolveTask.bind(null, t.id, 'skipped')}><Button type="submit">Skip</Button></form>
      </div>
    </li>
  );
}

function FieldItem({ t }: { t: InboxTask }) {
  const f = t.field;
  const label = f?.label ?? t.title;
  const suggestion = t.suggestion ?? f?.proposedValue ?? '';
  return (
    <li className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        {f && <Badge tone="info" className="font-mono">{f.fieldClass}</Badge>}
        {f?.required && <Badge tone="rejected">required</Badge>}
        <span className="font-medium">{label}</span>
      </div>
      {t.question && t.question !== label && <p className="text-xs">{t.question}</p>}
      {f ? (
        <AnswerForm
          taskId={t.id}
          label={label}
          type={f.type}
          options={f.options ?? []}
          fieldClass={f.fieldClass}
          suggestion={suggestion}
          standingKey={standingKeyFor(label)}
          defaultStanding={defaultSaveAsStanding(f.fieldClass)}
          reason={t.reason}
        />
      ) : (
        <p className="text-xs text-red-600">This task has no field attached; skip it.</p>
      )}
      <div className="flex items-center gap-3">
        <form action={resolveTask.bind(null, t.id, 'skipped')}><Button type="submit">Skip this question</Button></form>
      </div>
    </li>
  );
}

export default async function InboxPage() {
  const [allTasks, done, settings, needs] = await Promise.all([inboxTasks(), recentlyResolvedTasks(), getSettings(db()), needsYou(50)]);
  const special = needs.filter((t) => SPECIAL.has(t.type));
  // autoAnswer: the agent answers form questions itself; stale field questions are resolved by the worker, never shown.
  const tasks = settings.autoAnswer.enabled ? allTasks.filter((t) => t.type !== 'FIELD_DECISION' && !SPECIAL.has(t.type)) : allTasks.filter((t) => !SPECIAL.has(t.type));
  const by = new Map<InboxGroup, InboxTask[]>();
  for (const t of tasks) {
    const g = inboxGroupOf(t.type);
    by.set(g, [...(by.get(g) ?? []), t]);
  }
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageTitle right={<span className="text-sm text-zinc-500">{tasks.length + special.length} open</span>}>Needs you</PageTitle>
      {special.length > 0 && (
        <Card>
          <CardHeader title={`Do these first (${special.length})`} />
          <NeedsList items={special} />
        </Card>
      )}
      {tasks.length + special.length === 0 && (
        <Card>
          <Empty>All clear. Nothing needs your attention.</Empty>
        </Card>
      )}
      {GROUPS.map(({ key, title, hint }) => {
        const items = by.get(key) ?? [];
        if (items.length === 0) return null;
        let body;
        if (key === 'answer') {
          const apps = new Map<string, InboxTask[]>();
          for (const t of items) apps.set(t.applicationId ?? 'none', [...(apps.get(t.applicationId ?? 'none') ?? []), t]);
          body = [...apps.entries()].map(([appId, ts]) => (
            <div key={appId}>
              <div className="flex items-center gap-2 bg-zinc-50 px-3 py-1.5 text-xs font-medium dark:bg-zinc-950">
                {ts[0]!.applicationId ? <Link href={`/applications/${appId}`}>{ts[0]!.company ?? 'application'} - {ts[0]!.jobTitle}</Link> : 'No application'}
                <span className="text-zinc-500">{ts.length} question{ts.length > 1 ? 's' : ''}</span>
              </div>
              <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">{ts.map((t) => <FieldItem key={t.id} t={t} />)}</ul>
            </div>
          ));
        } else {
          body = <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">{items.map((t) => <GenericItem key={t.id} t={t} />)}</ul>;
        }
        return (
          <Card key={key}>
            <CardHeader title={`${title} (${items.length})`} right={hint ? <span className="hidden text-[11px] text-zinc-500 md:inline">{hint}</span> : undefined} />
            {body}
          </Card>
        );
      })}
      {done.length > 0 && (
        <Card>
          <CardHeader title="Recently resolved" />
          <ul className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
            {done.map((t) => (
              <li key={t.id} className="flex items-center gap-2 px-3 py-1.5 text-zinc-500">
                <Badge className="font-mono">{t.type}</Badge>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <Badge tone={t.status === 'done' ? 'ok' : 'skipped'}>{t.status}</Badge>
                {t.resolvedAt && <LocalTime iso={t.resolvedAt.toISOString()} />}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
