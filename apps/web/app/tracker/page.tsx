import Link from 'next/link';
import { mailboxStatus, trackerCompanies, type TrackerCompany } from '@/lib/tracker-queries';
import { BUCKET_META, BUCKET_ORDER, MAIL_META, NO_REPLY_DAYS, senderName, type Bucket } from '@/lib/tracker';
import { Badge, Card, Empty, PageTitle, Stat, Td, Th, tableCls } from '@/components/ui';
import { LocalTime } from '@/components/local-time';
import { LiveRefresh } from '@/components/live-refresh';
import { EmailTimeline } from '@/components/email-timeline';
import { cn } from '@/lib/utils';

export const dynamic = 'force-dynamic';

type Filter = Bucket | 'quiet';
const FILTERS: ReadonlyArray<{ key: Filter; label: string }> = [
  ...BUCKET_ORDER.map((b) => ({ key: b as Filter, label: BUCKET_META[b].label })),
  { key: 'quiet', label: `Silent for ${NO_REPLY_DAYS}+ days` },
];

/** Refresh when the inbox scan records an email or a check, or the agent sends or updates an application. */
const LIVE_ACTIONS = ['INBOX_MAIL', 'MAIL_RECEIVED', 'MAIL_CHECKED', 'STATUS_CHANGED', 'OUTCOME_UPDATED', 'APPLICATION_SUBMITTED', 'SUBMISSION_*', 'SUBMIT_CLICKED'] as const;

export default async function TrackerPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const sp = await searchParams;
  const [all, box] = await Promise.all([trackerCompanies(), mailboxStatus()]);
  const active = FILTERS.find((f) => f.key === sp.show)?.key ?? null;

  const quiet = (c: TrackerCompany) => c.bucket === 'waiting' && (c.daysQuiet ?? 0) >= NO_REPLY_DAYS;
  const pass = (c: TrackerCompany, f: Filter) => (f === 'quiet' ? quiet(c) : c.bucket === f);
  const n = (f: Filter) => all.filter((c) => pass(c, f)).length;
  const rows = active ? all.filter((c) => pass(c, active)) : all;
  const answered = all.length - n('waiting');

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <PageTitle
        sub={
          !box.connected ? (
            <>Gmail is not connected. Add <code>GMAIL_IMAP_USER</code> and <code>GMAIL_IMAP_APP_PASSWORD</code> (a Google app password) to <code>.env</code> and restart.</>
          ) : (
            <>
              Your Gmail inbox is read every 2 minutes (read-only, no AI) and every email about a job application is sorted here by company.{' '}
              {box.lastCheckedAt ? <>Last checked <LocalTime iso={box.lastCheckedAt.toISOString()} />.</> : 'Not checked yet.'}{' '}
              {box.newThisWeek} job email{box.newThisWeek === 1 ? '' : 's'} in the last 7 days.
              {box.stale && <span className="font-medium text-amber-700 dark:text-amber-300"> The inbox is not being read right now: start the agent (type <code>autoresume</code> in a terminal).</span>}
            </>
          )
        }
        right={<LiveRefresh actions={LIVE_ACTIONS} />}
      >
        Email tracker
      </PageTitle>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Companies applied to" value={all.length} sub={`${answered} answered`} />
        <Stat label="Got it (offer)" value={n('got')} tone={n('got') > 0 ? 'good' : undefined} />
        <Stat label="In progress" value={n('interviewing')} sub="interview or assessment" tone={n('interviewing') > 0 ? 'good' : undefined} />
        <Stat label="No answer yet" value={n('waiting')} sub={`${n('quiet')} silent for ${NO_REPLY_DAYS}+ days`} />
        <Stat label="Not got" value={n('rejected')} sub="rejected" tone={n('rejected') > 0 ? 'warn' : undefined} />
      </div>

      <div className="flex flex-wrap gap-2 text-sm">
        <FilterChip href="/tracker" active={!active} label="All" count={all.length} />
        {FILTERS.filter((f) => n(f.key) > 0 || f.key === active).map((f) => (
          <FilterChip key={f.key} href={`/tracker?show=${f.key}`} active={active === f.key} label={f.label} count={n(f.key)} />
        ))}
      </div>

      <Card>
        {rows.length === 0 ? (
          <Empty>
            {all.length === 0
              ? 'No job emails found yet. The first read of your inbox takes a minute or two after the agent starts.'
              : 'No companies in this group.'}
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead>
                <tr>
                  <Th>Company</Th><Th>Applied</Th><Th>Where it stands</Th><Th>Latest email</Th><Th>Quiet for</Th><Th>All emails</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const bucket = BUCKET_META[c.bucket];
                  const last = c.lastMail;
                  const lastMeta = last ? (MAIL_META[last.category] ?? { label: last.category, tone: 'neutral' as const }) : null;
                  return (
                    <tr key={c.key}>
                      <Td className="max-w-64 whitespace-normal">
                        <div className="font-medium">{c.company}</div>
                        {c.apps.map((a) => (
                          <div key={a.id} className="text-[11px]">
                            <Link href={`/applications/${a.id}`}>{a.title}</Link>
                            <span className="text-zinc-500"> · sent by the agent{a.confirmed ? '' : ' (not confirmed)'}</span>
                          </div>
                        ))}
                      </Td>
                      <Td className="whitespace-nowrap text-zinc-500">{c.appliedAt ? <LocalTime iso={c.appliedAt.toISOString()} /> : '-'}</Td>
                      <Td className="whitespace-nowrap">
                        <Badge tone={bucket.tone}>{bucket.label}</Badge>
                      </Td>
                      <Td className="max-w-md whitespace-normal">
                        {last && lastMeta ? (
                          <>
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={lastMeta.tone}>{lastMeta.label}</Badge>
                              <span className="text-[11px] text-zinc-500"><LocalTime iso={last.receivedAt} /> · {senderName(last.from)}</span>
                            </div>
                            <div className="mt-1 break-words">{last.subject || last.summary}</div>
                          </>
                        ) : (
                          <span className="text-zinc-500">No email from them yet</span>
                        )}
                      </Td>
                      <Td className={cn('whitespace-nowrap tabular-nums', quiet(c) ? 'text-amber-700 dark:text-amber-300' : 'text-zinc-500')}>
                        {c.daysQuiet === null ? '-' : c.daysQuiet === 0 ? 'today' : `${c.daysQuiet} d`}
                      </Td>
                      <Td className="min-w-72 max-w-lg whitespace-normal">
                        {c.mails.length === 0 ? (
                          <span className="text-zinc-400">none</span>
                        ) : (
                          <details>
                            <summary className="cursor-pointer">{c.mails.length} email{c.mails.length === 1 ? '' : 's'}</summary>
                            <div className="mt-2"><EmailTimeline mails={c.mails} /></div>
                          </details>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="text-xs text-zinc-500">
        Sorted by fixed rules from the last 60 days of your inbox: an offer means &quot;got it&quot;; otherwise the most recent rejection, interview or assessment email decides; a company that only acknowledged your application is &quot;no answer yet&quot;.
        Only the sender, subject and date are kept, never the email text. Job alerts, newsletters and security-code emails are ignored.
      </p>
    </div>
  );
}

function FilterChip({ href, active, label, count }: { href: string; active: boolean; label: string; count: number }) {
  return (
    <Link
      href={href}
      className={cn(
        'rounded-full border px-3 py-1 no-underline',
        active
          ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900'
          : 'border-zinc-300 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800',
      )}
    >
      {label} <span className="tabular-nums opacity-70">{count}</span>
    </Link>
  );
}
