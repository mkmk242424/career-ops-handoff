import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Check, Download, FileText } from 'lucide-react';
import { groupBy, tailorView } from '@/lib/app-glance';
import { ApplicationGlance } from '@/components/application-glance';
import { AutoRefresh } from '@/components/auto-refresh';
import { EmailTimeline } from '@/components/email-timeline';
import { mailsByApplication } from '@/lib/tracker-queries';
import { applicationDetail, type ApplicationDetail } from '@/lib/apply-queries';
import { getSettings } from '@db/repos.ts';
import { db } from '@/lib/db';
import { shortHash } from '@/lib/approval-claims';
import { APP_TONE } from '@/lib/app-tone';
import { safeHttp } from '@/lib/safe-url';
import { isUuidLike } from '@/lib/utils';
import { ApproveForm, OutcomeForm, RevokeForm } from '@/components/approval-forms';
import { Badge, Card, CardHeader, Td, Th, tableCls } from '@/components/ui';
import { LocalTime } from '@/components/local-time';

export const dynamic = 'force-dynamic';

const SOURCE_LABEL: Record<string, string> = {
  profile: 'profile.yml', cv: 'cv.md', digest: 'article digest', standing_answer: 'standing answer', human: 'you',
  llm_draft: 'AI draft', document: 'document', policy_skip: 'policy (skipped)',
  answers_file: 'answers file', llm_auto: 'AI-written',
};

const AUTO_SOURCES = new Set(['answers_file', 'llm_auto', 'policy_skip']);
const autoLabel = (src: string | null, citation: string | null): string => (src === 'llm_auto' ? 'AI-written' : src === 'policy_skip' ? 'left blank' : /^cv.md/.test(citation ?? '') || src === 'cv' ? 'CV' : 'answers file');

function pkgFields(pkg: Record<string, unknown> | null): Record<string, string> {
  const f = pkg?.fields;
  return f && typeof f === 'object' ? (f as Record<string, string>) : {};
}

interface MatchReport {
  headline?: string;
  summary?: string;
  rewrittenBulletIds?: string[];
  addedBulletIds?: string[];
  matchRounds?: Array<{ percent: number }>;
  match?: { percent: number; requirements: Array<{ requirement: string; importance: 'must' | 'nice'; status: 'met' | 'partial' | 'gap'; evidence: string | null; note?: string }> };
}

const MATCH_TONE = { met: 'ok', partial: 'rejected', gap: 'error' } as const;

/** How well the tailored resume covers the posting's requirements (graded per requirement, evidence quoted). */
function ResumeMatch({ report }: { report: MatchReport | null }) {
  const m = report?.match;
  if (!m) return null;
  const order = { gap: 0, partial: 1, met: 2 } as const;
  const reqs = [...m.requirements].sort((a, b) => (a.importance === b.importance ? order[a.status] - order[b.status] : a.importance === 'must' ? -1 : 1));
  return (
    <Card>
      <CardHeader
        title={`Resume match: ${m.percent}% of the posting's requirements`}
        right={
          <span className="text-xs text-zinc-500">
            {report?.matchRounds && report.matchRounds.length > 1 ? `drafts ${report.matchRounds.map((r) => `${r.percent}%`).join(' → ')} · ` : ''}
            {report?.rewrittenBulletIds?.length ?? 0} bullets rewritten · {report?.addedBulletIds?.length ?? 0} added from your confirmed facts
          </span>
        }
      />
      <div className="space-y-3 p-4">
        {report?.headline && <p className="text-sm"><span className="text-zinc-500">Headline: </span><span className="font-medium">{report.headline}</span></p>}
        {report?.summary && <p className="text-sm text-zinc-700 dark:text-zinc-300"><span className="text-zinc-500">Summary: </span>{report.summary}</p>}
        <div className="overflow-x-auto">
          <table className={tableCls}>
            <thead>
              <tr><Th>Requirement</Th><Th>Resume</Th><Th>Proof in the resume</Th></tr>
            </thead>
            <tbody>
              {reqs.map((r, i) => (
                <tr key={i}>
                  <Td>
                    {r.requirement}
                    {r.importance === 'must' && <span className="ml-1.5 text-xs text-zinc-500">required</span>}
                  </Td>
                  <Td><Badge tone={MATCH_TONE[r.status]}>{r.status === 'met' ? 'shown' : r.status === 'partial' ? 'partly' : 'missing'}</Badge></Td>
                  <Td className="text-zinc-600 dark:text-zinc-400">{r.evidence ? `“${r.evidence}”` : r.note || '—'}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-zinc-500">Missing items you actually have? Answer the skills questions in Needs you and future resumes will include them.</p>
      </div>
    </Card>
  );
}

type Field = ApplicationDetail['fields'][number];

/** Every question on the form with the answer given: what was sent (the frozen package) when there is one, otherwise the current answer. */
function QuestionsAnswers({ fields, sent }: { fields: Field[]; sent: Record<string, string> }) {
  const hasPackage = Object.keys(sent).length > 0;
  const rows = fields
    .filter((f) => f.type !== 'file')
    .map((f) => ({ f, answer: hasPackage && f.atsFieldId in sent ? sent[f.atsFieldId]! : (f.finalValue ?? f.humanValue ?? f.proposedValue ?? '') }));
  if (rows.length === 0) return null;
  return (
    <Card>
      <div id="answers" className="scroll-mt-4" />
      <CardHeader title={`Questions and your answers (${rows.length})`} right={<span className="text-xs text-zinc-500">{hasPackage ? 'exactly what was sent' : 'current answers, not sent yet'}</span>} />
      <ol className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
        {rows.map(({ f, answer }, i) => (
          <li key={f.id} className="px-3 py-2">
            <div className="font-medium">{i + 1}. {f.label}{f.required && <span className="text-red-500"> *</span>}</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words text-zinc-700 dark:text-zinc-300">
              {f.needsHuman && !answer ? <Badge tone="rejected">needs your answer</Badge> : answer || <span className="text-zinc-400">(left blank)</span>}
            </div>
            {f.valueSource && <div className="mt-0.5 text-[11px] text-zinc-500">from {SOURCE_LABEL[f.valueSource] ?? f.valueSource}</div>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

export default async function ApplicationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isUuidLike(id)) notFound();
  const d = await applicationDetail(id);
  if (!d) notFound();
  const settings = await getSettings(db());
  const mails = (await mailsByApplication([id])).get(id) ?? [];
  const { app, job } = d;
  const pkg = app.reviewPackage;
  const submitted = pkgFields(pkg);
  const fieldById = new Map(d.fields.map((f) => [f.atsFieldId, f]));
  const needsYou = d.fields.filter((f) => f.needsHuman && !f.humanValue && !f.finalValue);
  const autoAnswered = d.fields.filter((f) => (f.valueSource && AUTO_SOURCES.has(f.valueSource)) || (f.valueSource === 'cv' && f.fieldClass !== 'SAFE_AUTOFILL'));
  const unverified = d.fields.filter((f) => f.filled && !f.verified);
  const blockers = [
    ...(needsYou.length ? [`${needsYou.length} field(s) still need your answer (see Inbox).`] : []),
    ...(unverified.length ? [`${unverified.length} filled field(s) were not read back and verified.`] : []),
  ];
  const applyUrl = safeHttp(job.applicationUrl) ?? safeHttp(job.url);
  const live = d.attempts[0];
  const ev = (live?.evidence ?? {}) as Record<string, unknown>;
  const evShot = typeof ev.screenshotSha === 'string' && /^[0-9a-f]{64}$/.test(ev.screenshotSha) ? ev.screenshotSha : null;
  const resume = [...d.docs].reverse().find((x) => x.kind === 'cv_pdf' && !!x.path && /\.pdf$/i.test(x.path));
  const cover = [...d.docs].reverse().find((x) => x.kind === 'cover_letter' && !!x.path && /\.pdf$/i.test(x.path));
  const tailor = tailorView(resume?.factGuardReport);
  const activeApproval =d.approvals.find((a) => !a.revokedAt);

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div>
        <Link href="/applications" className="text-xs text-zinc-500">&larr; Applications</Link>
        {(app.outcome !== 'none' || app.reasonDetail) && (
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
            {app.outcome !== 'none' && <Badge tone="ok">{app.outcome}</Badge>}
            {app.reasonDetail && <span className="text-zinc-500">{app.reasonDetail}</span>}
          </div>
        )}
      </div>

      <ApplicationGlance d={d} thresholds={settings.thresholds} />

      {mails.length > 0 && (
        <Card>
          <CardHeader title={`Emails from the employer (${mails.length})`} right={<Link href="/tracker" className="text-xs">Email tracker</Link>} />
          <div className="p-3"><EmailTimeline mails={mails} /></div>
        </Card>
      )}

      {(app.status === 'APPROVED' || app.status === 'SUBMITTING') && <AutoRefresh seconds={5} />}
      {(app.status === 'APPROVED' || app.status === 'SUBMITTING') && (
        <Card className="border-violet-300 dark:border-violet-800">
          <div className="space-y-1 p-3 text-xs">
            <div className="flex items-center gap-2 font-semibold">
              <span className="relative flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-violet-500 opacity-75" /><span className="relative inline-flex size-2 rounded-full bg-violet-600" /></span>
              {app.status === 'SUBMITTING' ? 'Submitting now' : 'Approved, waiting to submit'}
            </div>
            <p className="text-zinc-600 dark:text-zinc-400">
              {settings.watchSubmissions
                ? 'A Chrome window will open on this PC so you can watch. This page refreshes every 5 seconds.'
                : 'Watching is turned off in Settings, so the browser runs in the background. This page refreshes every 5 seconds.'}
            </p>
          </div>
        </Card>
      )}

      {app.status === 'SUBMITTED' && evShot && (
        <Card className="border-emerald-300 dark:border-emerald-800">
          <CardHeader title="Submitted: confirmation" right={<Badge tone="ok">submitted</Badge>} />
          <div className="p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/files/artifact/${evShot}`} alt="Confirmation screenshot" className="w-full rounded border border-zinc-200 dark:border-zinc-800" />
          </div>
        </Card>
      )}

      {app.status === 'READY_FOR_REVIEW' && app.reviewPackageHash && (
        <Card className="border-sky-300 dark:border-sky-800">
          <CardHeader title="Approve to send" right={<span className="font-mono text-[11px] text-zinc-500">package {shortHash(app.reviewPackageHash)}</span>} />
          <div className="space-y-3 p-3">
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Approving authorises exactly the content below (approval is bound to package hash <span className="font-mono">{shortHash(app.reviewPackageHash)}</span>). If anything changes, the approval is void and you review again.
              {settings.submitEnabled ? ' Automatic submission is ON: the agent will send it after you approve.' : ' Automatic submission is OFF (Settings): approving records your decision but nothing is sent yet.'}
            </p>
            <table className={tableCls}>
              <thead><tr><Th>Field</Th><Th>Value that will be submitted</Th></tr></thead>
              <tbody>
                {Object.entries(submitted).map(([fid, val]) => (
                  <tr key={fid}>
                    <Td className="w-1/3 font-medium">{fieldById.get(fid)?.label ?? fid}</Td>
                    <Td className="whitespace-pre-wrap break-words">{val === '' ? <span className="text-zinc-400">(empty)</span> : val}</Td>
                  </tr>
                ))}
                {d.docs.filter((x) => x.kind === 'cv_pdf' || x.kind === 'cover_letter').map((x) => (
                  <tr key={x.id}>
                    <Td className="font-medium">{x.kind === 'cv_pdf' ? 'Resume (PDF)' : 'Cover letter'}</Td>
                    <Td><a href={`/files/document/${x.id}`} target="_blank" rel="noopener noreferrer">{(x.path ?? x.kind).split(/[\\/]/).pop()}</a> <span className="font-mono text-[11px] text-zinc-500">{x.artifactSha.slice(0, 12)}</span></Td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ApproveForm applicationId={app.id} packageHash={app.reviewPackageHash} blockers={blockers} />
          </div>
        </Card>
      )}

      <QuestionsAnswers fields={d.fields} sent={submitted} />

      {resume && <ResumeMatch report={resume.factGuardReport as MatchReport | null} />}

      {resume && (
        <Card>
          <CardHeader
            title="Resume that will be sent"
            right={<a href={`/files/document/${resume.id}`} download className="inline-flex items-center gap-1 text-xs"><Download size={12} />download</a>}
          />
          <div className="space-y-2 p-3">
            {tailor.rewritten != null && (
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Tailored for this role: {tailor.rewritten} bullet{tailor.rewritten === 1 ? '' : 's'} rewritten, {tailor.kept ?? 0} kept as written
                {tailor.summarySource ? `, summary ${tailor.summarySource}` : ''}{tailor.keywordCoverage ? `, keyword coverage ${tailor.keywordCoverage}` : ''}.
              </p>
            )}
            <iframe src={`/files/document/${resume.id}#toolbar=0&navpanes=0`} title="Tailored resume PDF" className="h-[44rem] w-full rounded border border-zinc-200 bg-white dark:border-zinc-800" />
            {cover && (
              <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-2 text-xs dark:border-zinc-800">
                <FileText size={12} />
                <span className="font-medium">Cover letter</span>
                <a href={`/files/document/${cover.id}`} target="_blank" rel="noopener noreferrer">open</a>
                <a href={`/files/document/${cover.id}`} download>download</a>
                {(cover.factGuardReport as { ok?: boolean } | null)?.ok === false && <Badge tone="error">fact guard flagged</Badge>}
              </div>
            )}
          </div>
        </Card>
      )}

      {app.status === 'APPROVED' && (
        <Card className="border-violet-300 dark:border-violet-800">
          <CardHeader title="Approved" />
          <div className="space-y-2 p-3 text-xs">
            <p>
              Approved {activeApproval && <LocalTime iso={activeApproval.approvedAt.toISOString()} />} by {activeApproval?.approver ?? 'you'}, package <span className="font-mono">{shortHash(activeApproval?.packageHash)}</span>.{' '}
              {settings.submitEnabled ? 'The agent will submit it shortly.' : 'Automatic submission is OFF, so it will wait until you enable it in Settings.'}
            </p>
            <RevokeForm applicationId={app.id} />
          </div>
        </Card>
      )}

      {(live || app.status === 'SUBMITTED' || app.status === 'SUBMISSION_UNCONFIRMED') && (
        <Card>
          <CardHeader title="Submission evidence" />
          <div className="space-y-2 p-3 text-xs">
            {live ? (
              <>
                <div className="flex flex-wrap gap-3">
                  <span>Attempt #{live.attemptNo}: <Badge tone={live.result === 'submitted' ? 'ok' : 'rejected'}>{live.result ?? 'in progress'}</Badge></span>
                  {live.clickedAt && <span className="text-zinc-500">clicked <LocalTime iso={live.clickedAt.toISOString()} /></span>}
                </div>
                {typeof ev.confirmationText === 'string' && <p className="whitespace-pre-wrap rounded bg-zinc-50 p-2 dark:bg-zinc-950">{ev.confirmationText}</p>}
                {typeof ev.referenceNumber === 'string' && <p>Reference: <span className="font-mono">{ev.referenceNumber}</span></p>}
                {typeof ev.finalUrl === 'string' && safeHttp(ev.finalUrl) && <p className="break-all text-zinc-500">Final URL: {ev.finalUrl}</p>}
                {evShot && app.status !== 'SUBMITTED' && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={`/files/artifact/${evShot}`} alt="Confirmation screenshot" className="max-h-96 rounded border border-zinc-200 dark:border-zinc-800" />
                )}
              </>
            ) : (
              <p className="text-zinc-500">No submission attempt recorded.</p>
            )}
            {app.status === 'SUBMITTED' && (
              <div className="border-t border-zinc-100 pt-2 dark:border-zinc-800">
                <div className="mb-1 text-zinc-500">What happened next?</div>
                <OutcomeForm applicationId={app.id} current={app.outcome} />
              </div>
            )}
          </div>
        </Card>
      )}

      <Card>
        <CardHeader title="Status timeline" />
        <ol className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
          {d.history.map((h) => (
            <li key={h.id} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
              <span className="w-36 shrink-0 text-zinc-500"><LocalTime iso={h.at.toISOString()} /></span>
              <span>{h.fromStatus ?? 'start'} &rarr; <Badge tone={APP_TONE[h.toStatus] ?? 'neutral'}>{h.toStatus}</Badge></span>
              <span className="text-zinc-500">{h.actor}</span>
              {h.reason && <span className="text-zinc-500">{h.reason}</span>}
            </li>
          ))}
        </ol>
      </Card>

      <Card>
        <CardHeader title="Documents" />
        {d.docs.length === 0 ? (
          <p className="p-3 text-xs text-zinc-500">No documents yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
            {d.docs.map((x) => {
              const servable = !!x.path && /\.pdf$/i.test(x.path);
              return (
                <li key={x.id} className="flex items-center gap-2 px-3 py-1.5">
                  <FileText size={12} />
                  <Badge className="font-mono">{x.kind}</Badge>
                  {servable ? <a href={`/files/document/${x.id}`} target="_blank" rel="noopener noreferrer">{x.path!.split(/[\\/]/).pop()}</a> : <span>{x.path?.split(/[\\/]/).pop() ?? '(no file)'}</span>}
                  <span className="font-mono text-[11px] text-zinc-500">{x.artifactSha.slice(0, 12)}</span>
                  {x.factGuardReport && (x.factGuardReport as { ok?: boolean }).ok === false && <Badge tone="error">fact guard flagged</Badge>}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {autoAnswered.length > 0 && (
        <Card>
          <CardHeader title={`Answered by the agent (${autoAnswered.length})`} right={<span className="hidden text-[11px] text-zinc-500 md:inline">This is exactly what will be sent when you click Approve.</span>} />
          <div className="divide-y divide-zinc-100 text-xs dark:divide-zinc-800">
            {groupBy(autoAnswered).map((g) => (
              <section key={g.group}>
                <h3 className="bg-zinc-50 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">{g.group} ({g.items.length})</h3>
                <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {g.items.map((f) => {
                    const val = f.finalValue ?? f.proposedValue;
                    const long = !!val && val.length > 240;
                    return (
                      <li key={f.id} className="px-3 py-2">
                        <div className="flex items-start gap-2">
                          <span className="min-w-0 flex-1 font-medium">{f.label}</span>
                          <Badge tone={f.valueSource === 'llm_auto' ? 'rejected' : 'ok'}>{autoLabel(f.valueSource, f.citation)}</Badge>
                        </div>
                        {long ? (
                          <details className="mt-0.5">
                            <summary className="cursor-pointer text-zinc-600 dark:text-zinc-400">{val!.slice(0, 200)}&hellip; <span className="text-sky-600 dark:text-sky-400">expand</span></summary>
                            <div className="mt-1 whitespace-pre-wrap break-words">{val}</div>
                          </details>
                        ) : (
                          <div className="mt-0.5 whitespace-pre-wrap break-words">{val ?? <span className="text-zinc-400">(left blank)</span>}</div>
                        )}
                        {f.citation && <div className="mt-0.5 font-mono text-[11px] text-zinc-500">{f.citation}</div>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <CardHeader title={`Form fields (${d.fields.length})`} right={needsYou.length ? <Badge tone="rejected">{needsYou.length} need you</Badge> : undefined} />
        {d.fields.length === 0 ? (
          <p className="p-3 text-xs text-zinc-500">The form has not been inspected yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead><tr><Th>Field</Th><Th>Class</Th><Th>Source</Th><Th>Final value</Th><Th>Filled</Th><Th>Verified</Th></tr></thead>
              <tbody>
                {d.fields.map((f) => {
                  const value = f.finalValue ?? f.humanValue ?? f.proposedValue;
                  const need = f.needsHuman && !f.humanValue && !f.finalValue;
                  return (
                    <tr key={f.id} className={need ? 'bg-amber-50 dark:bg-amber-950/30' : undefined}>
                      <Td className="max-w-64"><span className="font-medium">{f.label}</span>{f.required && <span className="text-red-500"> *</span>}</Td>
                      <Td><Badge className="font-mono">{f.fieldClass}</Badge></Td>
                      <Td className="text-zinc-500">{f.valueSource ? (SOURCE_LABEL[f.valueSource] ?? f.valueSource) : '-'}{f.citation && <div className="font-mono text-[11px]">{f.citation}</div>}</Td>
                      <Td className="max-w-96 whitespace-pre-wrap break-words">{need ? <Badge tone="rejected">needs you</Badge> : value ?? <span className="text-zinc-400">-</span>}</Td>
                      <Td>{f.filled ? <Check size={12} className="text-emerald-600" /> : <span className="text-zinc-400">-</span>}</Td>
                      <Td>{f.verified ? <Check size={12} className="text-emerald-600" /> : <span className="text-zinc-400">-</span>}</Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {d.rehearsalSha && (
        <Card>
          <CardHeader title="Rehearsal screenshot (filled, not submitted)" />
          <div className="p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`/files/artifact/${d.rehearsalSha}`} alt="Filled application form" className="max-h-[32rem] rounded border border-zinc-200 dark:border-zinc-800" />
          </div>
        </Card>
      )}
    </div>
  );
}
