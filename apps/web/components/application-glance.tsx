import Link from 'next/link';
import { ExternalLink, FileText, Globe, MapPin } from 'lucide-react';
import type { ApplicationDetail } from '@/lib/apply-queries';
import { APP_TONE } from '@/lib/app-tone';
import { safeHttp } from '@/lib/safe-url';
import {
  atsLabel, dimensionViews, formatSalary, initials, relativeTime, scoreBand, sourceLabel, strengthsAndGaps, submitSite, tailorView,
} from '@/lib/app-glance';
import { Badge, Card } from '@/components/ui';

const BAR: Record<number, string> = { 1: 'bg-red-500', 2: 'bg-orange-500', 3: 'bg-amber-400', 4: 'bg-emerald-500', 5: 'bg-emerald-600' };
const RING: Record<string, string> = {
  ok: 'text-emerald-600 dark:text-emerald-400', info: 'text-sky-600 dark:text-sky-400', rejected: 'text-amber-600 dark:text-amber-400', error: 'text-red-600 dark:text-red-400',
};
const REMOTE_LABEL: Record<string, string> = { remote: 'Remote', hybrid: 'Hybrid', onsite: 'On-site' };

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="min-w-24 flex-1 rounded border border-zinc-200 px-2.5 py-1.5 dark:border-zinc-800">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="text-sm font-semibold">{value}</div>
      {sub && <div className="text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

export function ApplicationGlance({ d, thresholds }: { d: ApplicationDetail; thresholds: { highPriority: number; shortlist: number; optional: number } }) {
  const { app, job, evaluation } = d;
  const applyUrl = safeHttp(job.applicationUrl) ?? safeHttp(job.url);
  const originalUrl = safeHttp(job.url);
  const site = submitSite(applyUrl, app.ats);
  const score = evaluation?.globalScore ?? job.score;
  const band = scoreBand(score, thresholds);
  const { strengths, gaps } = strengthsAndGaps(evaluation?.subScores, evaluation?.blocks);
  const dims = dimensionViews(evaluation?.subScores);
  const salary = formatSalary(job.salaryMin, job.salaryMax, job.currency);
  const posted = relativeTime(job.postedAt);
  const found = relativeTime(job.firstSeenAt);
  const cv = [...d.docs].reverse().find((x) => x.kind === 'cv_pdf');
  const tailor = tailorView(cv?.factGuardReport);
  const cover = [...d.docs].reverse().find((x) => x.kind === 'cover_letter');
  const guardFlagged = d.docs.some((x) => (x.factGuardReport as { ok?: boolean } | null)?.ok === false);
  const nAuto = d.fields.filter((f) => f.valueSource === 'answers_file').length;
  const nCv = d.fields.filter((f) => f.valueSource === 'cv' || f.valueSource === 'profile').length;
  const nAi = d.fields.filter((f) => f.valueSource === 'llm_auto').length;
  const nBlank = d.fields.filter((f) => f.valueSource === 'policy_skip').length;
  const reportNum = evaluation?.reportNum;
  const locations = (job.locations ?? []).slice(0, 3);
  const remote = REMOTE_LABEL[job.remotePolicy];
  const empType = job.employmentType && job.employmentType !== 'unknown' ? job.employmentType.replace(/_/g, ' ') : null;

  return (
    <Card>
      <div className="flex flex-wrap items-start gap-4 p-4">
        <div className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-lg font-bold text-white dark:bg-zinc-100 dark:text-zinc-900" aria-hidden>
          {initials(job.company)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm text-zinc-500">{job.company}</div>
          <h1 className="text-xl font-semibold leading-tight">{job.title}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <Badge tone={APP_TONE[app.status] ?? 'neutral'}>{app.status}</Badge>
            {remote && <Badge tone="info">{remote}</Badge>}
            {empType && <Badge>{empType}</Badge>}
            {job.seniority && job.seniority !== 'unknown' && <Badge>{job.seniority}</Badge>}
            {salary && <Badge tone="ok">{salary}</Badge>}
            {locations.length > 0 && (
              <span className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-400"><MapPin size={12} />{locations.join(' / ')}</span>
            )}
            {posted && <span className="text-zinc-500">posted {posted}</span>}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-center">
          <div className={`text-4xl font-bold tabular-nums ${band ? RING[band.tone] : 'text-zinc-400'}`}>{score != null ? score.toFixed(1) : '-'}<span className="text-sm font-medium text-zinc-500"> / 5</span></div>
          {band && <Badge tone={band.tone}>{band.label}</Badge>}
          {evaluation?.archetype && <div className="mt-1 max-w-40 text-center text-[11px] text-zinc-500">{evaluation.archetype}</div>}
        </div>
      </div>

      <div className="grid gap-3 border-t border-zinc-200 p-4 text-xs sm:grid-cols-2 dark:border-zinc-800">
        <div>
          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Found on</div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{sourceLabel(d.sourceKind, d.sourceName)}</span>
            {originalUrl && <a href={originalUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">original posting <ExternalLink size={11} /></a>}
          </div>
        </div>
        <div>
          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Will be submitted on</div>
          <div className="flex flex-wrap items-center gap-2">
            <Globe size={13} className="text-zinc-500" />
            <span className="font-mono font-medium">{site.label}</span>
            <Badge>{atsLabel(app.ats)}</Badge>
            {applyUrl && <a href={applyUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-400">open application <ExternalLink size={11} /></a>}
          </div>
        </div>
      </div>

      {evaluation && (
        <div className="grid gap-4 border-t border-zinc-200 p-4 text-xs md:grid-cols-3 dark:border-zinc-800">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">Top strengths</div>
            {strengths.length === 0 ? <p className="text-zinc-500">No dimension scored 4 or higher.</p> : (
              <ul className="space-y-1.5">
                {strengths.map((s) => (
                  <li key={s.key}>
                    <span className="font-medium">{s.label} {s.score}/5</span>
                    <div className="text-zinc-600 dark:text-zinc-400">{s.rationale}</div>
                    {s.quote && <div className="mt-0.5 border-l-2 border-zinc-300 pl-2 italic text-zinc-500 dark:border-zinc-700">&ldquo;{s.quote}&rdquo;</div>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">Gaps and red flags</div>
            {gaps.length === 0 ? <p className="text-zinc-500">None recorded.</p> : <ul className="list-disc space-y-1 pl-4">{gaps.map((g, i) => <li key={i}>{g}</li>)}</ul>}
          </div>
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Scores</div>
            <ul className="space-y-1">
              {dims.map((x) => (
                <li key={x.key} className="flex items-center gap-2" title={x.rationale}>
                  <span className="w-24 shrink-0 truncate text-zinc-600 dark:text-zinc-400">{x.label}</span>
                  <span className="h-1.5 flex-1 rounded bg-zinc-100 dark:bg-zinc-800"><span className={`block h-1.5 rounded ${BAR[Math.round(x.score)] ?? 'bg-zinc-400'}`} style={{ width: `${Math.max(0, Math.min(5, x.score)) * 20}%` }} /></span>
                  <span className="w-6 text-right font-mono">{x.score}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-2 border-t border-zinc-200 p-4 dark:border-zinc-800">
        <Stat label="Form fields" value={d.fields.length} sub={d.fields.length ? `${nAuto} answers file, ${nCv} CV/profile, ${nAi} AI, ${nBlank} blank` : 'not inspected yet'} />
        <Stat label="Fact guard" value={guardFlagged ? <span className="text-red-600">flagged</span> : d.docs.length ? <span className="text-emerald-600">passed</span> : '-'} sub={d.docs.length ? 'drafted text checked against your CV' : 'no drafts yet'} />
        <Stat
          label="Resume"
          value={tailor.pages != null ? `${tailor.pages} page${tailor.pages === 1 ? '' : 's'}` : cv ? 'PDF ready' : '-'}
          sub={tailor.rewritten != null ? `${tailor.rewritten} bullets rewritten, ${tailor.kept ?? 0} kept` : cover ? 'plus cover letter' : undefined}
        />
        <Stat label="Found" value={found ?? '-'} sub={job.postedAt ? undefined : 'posting date unknown'} />
        <Stat
          label="Evaluation"
          value={reportNum != null ? <span className="inline-flex items-center gap-1"><FileText size={13} />report {String(reportNum).padStart(3, '0')}</span> : '-'}
        />
      </div>
    </Card>
  );
}
