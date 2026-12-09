import Link from 'next/link';
import { applicationsList } from '@/lib/apply-queries';
import { hostOf, submitSite } from '@/lib/app-glance';
import { APP_TONE } from '@/lib/app-tone';
import { Badge, Card, Empty, PageTitle, Td, Th, tableCls } from '@/components/ui';
import { LocalTime } from '@/components/local-time';

export const dynamic = 'force-dynamic';

/** Jobs the agent skipped on its own (e.g. a required GitHub link you don't have): hidden unless asked for. */
const isSkipped = (r: { status: string; reasonDetail: string | null }) => r.status === 'CANCELLED' && (r.reasonDetail ?? '').startsWith('skipped:');

export default async function ApplicationsPage({ searchParams }: { searchParams: Promise<{ skipped?: string }> }) {
  const showSkipped = (await searchParams).skipped === '1';
  const all = await applicationsList();
  const skipped = all.filter(isSkipped).length;
  const rows = showSkipped ? all : all.filter((r) => !isSkipped(r));
  const waiting = rows.filter((r) => r.status === 'READY_FOR_REVIEW').length;
  return (
    <div className="mx-auto max-w-6xl">
      <PageTitle right={<span className="text-xs text-zinc-500">{rows.length} applications{waiting ? `, ${waiting} awaiting your approval` : ''}{skipped > 0 ? <> · <Link href={showSkipped ? '/applications' : '/applications?skipped=1'}>{showSkipped ? 'hide' : 'show'} {skipped} skipped</Link></> : null}</span>}>Applications</PageTitle>
      <Card>
        {rows.length === 0 ? (
          <Empty>No applications yet. Enable the applications stage in Settings; shortlisted jobs will be prepared automatically.</Empty>
        ) : (
          <table className={tableCls}>
            <thead>
              <tr><Th>Company</Th><Th>Role</Th><Th>Score</Th><Th>Apply site</Th><Th>Status</Th><Th>Resume</Th><Th>Q&amp;A</Th><Th>Outcome</Th><Th>Updated</Th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={r.status === 'READY_FOR_REVIEW' ? 'bg-sky-50/60 dark:bg-sky-950/20' : undefined}>
                  <Td><Link href={`/applications/${r.id}`} className="font-medium">{r.company}</Link></Td>
                  <Td className="max-w-80 whitespace-normal">{r.title}</Td>
                  <Td className="font-mono font-semibold">{r.score?.toFixed(1) ?? '-'}</Td>
                  <Td className="text-zinc-500" title={hostOf(r.applyUrl) ?? undefined}><span className="font-mono">{submitSite(r.applyUrl, r.ats).label}</span></Td>
                  <Td><Badge tone={APP_TONE[r.status] ?? 'neutral'}>{r.status}</Badge></Td>
                  <Td>{r.resumeId ? <a href={`/files/document/${r.resumeId}`} target="_blank" rel="noopener noreferrer">Resume PDF</a> : <span className="text-zinc-400">-</span>}</Td>
                  <Td>{r.answered > 0 ? <Link href={`/applications/${r.id}#answers`}>{r.answered} answers</Link> : <span className="text-zinc-400">-</span>}</Td>
                  <Td>{r.outcome !== 'none' ? <Badge tone="ok">{r.outcome}</Badge> : <span className="text-zinc-400">-</span>}</Td>
                  <Td className="text-zinc-500"><LocalTime iso={r.updatedAt.toISOString()} /></Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
