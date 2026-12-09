import { settingsPageData } from '@/lib/apply-queries';
import { deleteStandingAnswer, saveRunSettings, saveStandingAnswer, setSubmitEnabled } from '@/app/apply-actions';
import { ActionForm, SubmitButton } from '@/components/action-form';
import { Badge, Card, CardHeader, PageTitle, inputCls } from '@/components/ui';
import { LocalTime } from '@/components/local-time';
import type { ReactNode } from 'react';

export const dynamic = 'force-dynamic';

function Num({ label, name, value, min, max, step, hint }: { label: string; name: string; value: number; min?: number; max?: number; step?: number; hint?: string }) {
  return (
    <label className="flex flex-col gap-0.5 text-xs">
      <span className="font-medium">{label}</span>
      <input type="number" name={name} defaultValue={value} min={min} max={max} step={step} required className={`${inputCls} w-28`} />
      {hint && <span className="text-[11px] text-zinc-500">{hint}</span>}
    </label>
  );
}
const Check = ({ name, checked, children }: { name: string; checked: boolean; children: ReactNode }) => (
  <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" name={name} defaultChecked={checked} />{children}</label>
);

export default async function SettingsPage() {
  const { settings: s, standing, calls, gaps, profileError } = await settingsPageData();
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageTitle>Settings</PageTitle>

      <Card className={s.submitEnabled ? 'border-red-300 dark:border-red-900' : undefined}>
        <CardHeader title="Submit approved applications automatically" right={s.submitEnabled ? <Badge tone="error">ON</Badge> : <Badge tone="ok">OFF</Badge>} />
        <div className="space-y-2 p-3 text-xs">
          <p className="text-zinc-600 dark:text-zinc-400">
            When ON, applications you have approved are sent by the agent without further clicks, within the daily and per-company limits below. A submitted application cannot be unsent. You can still revoke an approval until submission starts.
          </p>
          {s.submitEnabled ? (
            <ActionForm action={setSubmitEnabled}>
              <input type="hidden" name="enable" value="false" />
              <SubmitButton variant="danger">Turn automatic submission OFF</SubmitButton>
            </ActionForm>
          ) : (
            <ActionForm action={setSubmitEnabled} className="space-y-2">
              <input type="hidden" name="enable" value="true" />
              <label className="flex items-start gap-1.5">
                <input type="checkbox" name="confirm" className="mt-0.5" />
                <span>I understand that approved applications will be sent by the agent and cannot be unsent.</span>
              </label>
              <SubmitButton variant="default">Turn automatic submission ON</SubmitButton>
            </ActionForm>
          )}
        </div>
      </Card>

      <ActionForm action={saveRunSettings} className="space-y-4">
        <Card>
          <CardHeader title="Pipeline stages and schedule" />
          <div className="space-y-3 p-3">
            <div className="flex flex-wrap gap-x-6 gap-y-2">
              <Check name="stage_discovery" checked={s.stages.discovery}>Discovery (search for jobs)</Check>
              <Check name="stage_evaluation" checked={s.stages.evaluation}>Evaluation (sort and score found jobs)</Check>
              <Check name="stage_applications" checked={s.stages.applications}>Applications (links in links.csv and shortlisted jobs; fill forms, never submits without approval)</Check>
            </div>
            <div className="flex flex-wrap items-end gap-4">
              <label className="flex flex-col gap-0.5 text-xs">
                <span className="font-medium">Schedule</span>
                <select name="scheduleMode" defaultValue={s.schedule.mode} className={inputCls}>
                  <option value="manual">Manual (run from the control bar)</option>
                  <option value="interval">Every N minutes</option>
                </select>
              </label>
              <Num label="Interval (minutes)" name="intervalMinutes" value={s.schedule.intervalMinutes} min={15} max={10080} hint="min 15" />
            </div>
          </div>
        </Card>
        <Card>
          <CardHeader title="Submission" />
          <div className="space-y-1 p-3">
            <Check name="watchSubmissions" checked={s.watchSubmissions}>Show the browser while the agent submits</Check>
            <p className="text-[11px] text-zinc-500">A Chrome window opens on this PC when an approved application is sent, so you can watch it happen.</p>
            <Check name="autoApprove" checked={s.autoApprove}>Approve automatically (found jobs: score at or above Shortlist, posting within the age limit; pasted links: always)</Check>
            <p className="text-[11px] text-zinc-500">Filled and verified applications are approved by policy instead of waiting for you; with automatic submission ON they are sent right away. You chose pasted links yourself, so they skip the score and age checks.</p>
            <Num label="Max posting age (days)" name="maxJobAgeDays" value={s.maxJobAgeDays} min={0} max={60} step={0.5} hint="found jobs only; 0 = no limit" />
          </div>
        </Card>
        <Card>
          <CardHeader title="Limits and budget" right={<span className="text-[11px] text-zinc-500">subscription calls today: {calls}{s.budget.dailySubscriptionCalls > 0 ? ` / ${s.budget.dailySubscriptionCalls}` : ''}</span>} />
          <div className="flex flex-wrap gap-4 p-3">
            <Num label="Daily subscription calls" name="dailySubscriptionCalls" value={s.budget.dailySubscriptionCalls} min={0} hint="Claude subscription (claude -p) cap; 0 = no limit" />
            <Num label="Max submissions / day" name="maxPerDay" value={s.submissions.maxPerDay} min={0} hint="0 = no limit" />
            <Num label="Max per company / 30 days" name="maxPerCompanyPer30Days" value={s.submissions.maxPerCompanyPer30Days} min={0} hint="0 = no limit" />
            <Num label="Per job board / day" name="boardAppliesPerDay" value={s.submissions.boardAppliesPerDay} min={0} hint="LinkedIn / Indeed / ZipRecruiter forms; 0 = no limit" />
          </div>
          <p className="px-3 pb-3 text-[11px] text-zinc-500">Applying inside LinkedIn, Indeed or ZipRecruiter by software is against their terms; a high daily number raises the chance the account gets restricted.</p>
        </Card>
        <Card>
          <CardHeader title="Thresholds" />
          <div className="flex flex-wrap gap-4 p-3">
            <Num label="Triage min relevance" name="triageMinRelevance" value={s.thresholds.triageMinRelevance} min={0} max={100} hint="0-100" />
            <Num label="High priority" name="highPriority" value={s.thresholds.highPriority} min={1} max={5} step={0.1} hint="score 1-5" />
            <Num label="Shortlist" name="shortlist" value={s.thresholds.shortlist} min={1} max={5} step={0.1} />
            <Num label="Optional" name="optional" value={s.thresholds.optional} min={1} max={5} step={0.1} />
          </div>
        </Card>
        <SubmitButton variant="default">Save settings</SubmitButton>
      </ActionForm>

      <Card>
        <CardHeader title={`Standing answers (${standing.length})`} right={<span className="text-[11px] text-zinc-500">Reused for matching questions on any application</span>} />
        {standing.length === 0 ? (
          <p className="p-3 text-xs text-zinc-500">None yet. Tick &ldquo;Save as my standing answer&rdquo; when answering a question in the Inbox.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {standing.map((a) => (
              <li key={a.key} className="space-y-1.5 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium">{a.key}</span>
                  <Badge className="font-mono">{a.fieldClass}</Badge>
                  <span className="text-zinc-500">updated <LocalTime iso={a.updatedAt.toISOString()} /> by {a.createdBy}</span>
                </div>
                <p className="text-zinc-500">{a.question}</p>
                <ActionForm action={saveStandingAnswer} className="flex flex-wrap items-start gap-2">
                  <input type="hidden" name="key" value={a.key} />
                  <input type="hidden" name="question" value={a.question} />
                  <input type="hidden" name="fieldClass" value={a.fieldClass} />
                  <textarea name="answer" defaultValue={a.answer} required rows={2} maxLength={5000} className={`${inputCls} h-auto min-w-64 flex-1 py-1`} />
                  <SubmitButton>Save</SubmitButton>
                </ActionForm>
                <ActionForm action={deleteStandingAnswer}>
                  <input type="hidden" name="key" value={a.key} />
                  <SubmitButton variant="danger">Delete</SubmitButton>
                </ActionForm>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader title={`Profile gaps (${gaps.length})`} />
        <div className="space-y-2 p-3 text-xs">
          {profileError ? (
            <p className="text-red-600">{profileError}</p>
          ) : gaps.length === 0 ? (
            <p className="text-emerald-700 dark:text-emerald-400">No empty or TBD fields in config/profile.yml.</p>
          ) : (
            <>
              <p className="text-zinc-600 dark:text-zinc-400">
                These fields in <span className="font-mono">config/profile.yml</span> are empty or &ldquo;TBD&rdquo;. The agent will ask you or skip related form fields instead of guessing. Edit the file in your editor (the console never writes your files), then rerun the agent.
              </p>
              <ul className="grid gap-x-6 gap-y-0.5 font-mono sm:grid-cols-2">
                {gaps.map((g) => <li key={g}>{g}</li>)}
              </ul>
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
