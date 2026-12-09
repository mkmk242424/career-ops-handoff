import { desc } from 'drizzle-orm';
import * as schema from '@db/schema.ts';
import { db } from '@/lib/db';
import { Badge, Card, Empty, PageTitle, Td, Th, tableCls, type Tone } from '@/components/ui';
import { LocalTime } from '@/components/local-time';

export const dynamic = 'force-dynamic';

const STATUS: Record<string, { label: string; tone: Tone }> = {
  replied: { label: 'replied', tone: 'ok' },
  needs_you: { label: 'needs you', tone: 'error' },
  interview: { label: 'interview', tone: 'violet' },
  skipped: { label: 'not a fit', tone: 'skipped' },
  closed: { label: 'closed', tone: 'rejected' },
  new: { label: 'new', tone: 'info' },
};

const gmail = (messageId: string): string => `https://mail.google.com/mail/u/0/#search/rfc822msgid:${encodeURIComponent(messageId.replace(/^<|>$/g, ''))}`;

export default async function RecruitersPage() {
  const rows = await db().select().from(schema.recruiterThreads).orderBy(desc(schema.recruiterThreads.lastMessageAt)).limit(300);
  const waiting = rows.filter((r) => r.status === 'needs_you').length;
  return (
    <div className="mx-auto max-w-6xl">
      <PageTitle right={<span className="text-xs text-zinc-500">{rows.length} conversations{waiting ? `, ${waiting} need you` : ''}</span>}>Recruiters</PageTitle>
      <Card>
        {rows.length === 0 ? (
          <Empty>No recruiter mail yet. The agent checks Gmail every few minutes while the applications stage is on.</Empty>
        ) : (
          <table className={tableCls}>
            <thead>
              <tr><Th>Recruiter</Th><Th>Role</Th><Th>Status</Th><Th>Conversation</Th><Th>Jobs</Th><Th>Last message</Th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const s = STATUS[r.status] ?? { label: r.status, tone: 'neutral' as Tone };
                const lastIn = [...r.messages].reverse().find((m) => m.dir === 'in');
                return (
                  <tr key={r.id} className={r.status === 'needs_you' ? 'bg-red-50/40 dark:bg-red-950/20' : undefined}>
                    <Td className="max-w-56 whitespace-normal">
                      <div className="font-medium">{r.recruiterName ?? r.recruiterEmail}</div>
                      <div className="text-xs text-zinc-500">{[r.agency, r.channel === 'linkedin' ? 'LinkedIn' : r.recruiterEmail].filter(Boolean).join(' · ')}</div>
                    </Td>
                    <Td className="max-w-64 whitespace-normal">
                      <div>{r.role ?? r.subject}</div>
                      <div className="text-xs text-zinc-500">{[r.company, r.location, r.pay].filter(Boolean).join(' · ')}</div>
                    </Td>
                    <Td>
                      <Badge tone={s.tone}>{s.label}</Badge>
                      {r.fit && r.status === 'skipped' && r.fitReason && <div className="mt-1 max-w-48 whitespace-normal text-xs text-zinc-500">{r.fitReason}</div>}
                    </Td>
                    <Td className="max-w-96 whitespace-normal">
                      <ol className="space-y-0.5 text-xs">
                        {r.messages.slice(-4).map((m, i) => (
                          <li key={i} className={m.dir === 'out' ? 'text-emerald-700 dark:text-emerald-400' : 'text-zinc-600 dark:text-zinc-400'}>
                            <span className="font-mono">{m.dir === 'in' ? '←' : '→'}</span> {m.summary}
                          </li>
                        ))}
                      </ol>
                      {lastIn && <a href={gmail(lastIn.messageId)} target="_blank" rel="noopener noreferrer" className="text-xs">open in Gmail</a>}
                    </Td>
                    <Td>{r.jobIds.length ? <span className="text-xs">{r.jobIds.length} link{r.jobIds.length === 1 ? '' : 's'} applied</span> : <span className="text-zinc-400">-</span>}</Td>
                    <Td className="text-zinc-500"><LocalTime iso={r.lastMessageAt.toISOString()} /></Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
