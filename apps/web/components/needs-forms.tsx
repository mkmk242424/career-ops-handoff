'use client';
import { useState } from 'react';
import type { ActionState } from '@/lib/action-state';
import { ActionForm, SubmitButton } from './action-form';
import { inputCls } from './ui';

type Action = (prev: ActionState, fd: FormData) => Promise<ActionState>;

/** Paste box for the security code Greenhouse emailed the candidate; the waiting submit stage types it in. */
export function SecurityCodeForm({ action }: { action: Action }) {
  return (
    <ActionForm action={action} className="flex flex-wrap items-center gap-2">
      <input
        name="code"
        required
        autoComplete="one-time-code"
        inputMode="text"
        maxLength={16}
        placeholder="8-character code"
        className={`${inputCls} w-48 font-mono text-base tracking-[0.3em] uppercase`}
      />
      <SubmitButton variant="primary">Send code</SubmitButton>
    </ActionForm>
  );
}

export interface GapSkillView {
  skill: string;
  jobs: number;
  mustHave: number;
  example: string;
  companies: string[];
}

/** One row per skill: "I have this" + where + one line of what you did. Unticked = recorded as "no". */
export function GapInterviewForm({ action, skills, employers }: { action: Action; skills: GapSkillView[]; employers: string[] }) {
  const [has, setHas] = useState<boolean[]>(skills.map(() => false));
  return (
    <ActionForm action={action} className="space-y-3">
      <ul className="divide-y divide-zinc-100 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
        {skills.map((s, i) => (
          <li key={s.skill} className="space-y-2 p-3">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                name={`has:${i}`}
                className="mt-1 size-4 accent-sky-600"
                checked={has[i]}
                onChange={(e) => setHas((h) => h.map((v, k) => (k === i ? e.target.checked : v)))}
              />
              <span className="min-w-0">
                <span className="font-medium">{s.skill}</span>
                <span className="ml-2 text-xs text-zinc-500">
                  asked by {s.jobs} job{s.jobs === 1 ? '' : 's'}
                  {s.mustHave > 0 ? `, required in ${s.mustHave}` : ''} ({s.companies.join(', ')})
                </span>
                <span className="block text-xs text-zinc-500">e.g. &ldquo;{s.example}&rdquo;</span>
              </span>
            </label>
            {has[i] && (
              <div className="flex flex-col gap-2 pl-7 sm:flex-row">
                <select name={`where:${i}`} className={`${inputCls} sm:w-64`} defaultValue={employers[0] ?? 'general'}>
                  {employers.map((e) => (
                    <option key={e} value={e}>{e}</option>
                  ))}
                  <option value="general">Personal project / other</option>
                </select>
                <input name={`detail:${i}`} required placeholder="What you did with it, in one line (true facts only)" className={`${inputCls} flex-1`} maxLength={600} />
              </div>
            )}
          </li>
        ))}
      </ul>
      <SubmitButton variant="primary">Save answers</SubmitButton>
    </ActionForm>
  );
}
