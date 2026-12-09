'use client';
import { useState } from 'react';
import { answerFieldTask } from '@/app/apply-actions';
import { ActionForm, SubmitButton } from './action-form';
import { inputCls } from './ui';

export interface AnswerFieldProps {
  taskId: string;
  label: string;
  type: string;
  options: Array<{ label: string; value: string }>;
  fieldClass: string;
  suggestion: string;
  standingKey: string;
  defaultStanding: boolean;
  reason: string | null;
}

export function AnswerForm(p: AnswerFieldProps) {
  const [standing, setStanding] = useState(p.defaultStanding);
  const isSelect = (p.type === 'select' || p.type === 'radio') && p.options.length > 0;
  const long = p.type === 'textarea' || p.suggestion.length > 90;
  return (
    <ActionForm action={answerFieldTask} className="space-y-2">
      <input type="hidden" name="taskId" value={p.taskId} />
      <input type="hidden" name="standingKey" value={p.standingKey} />
      {isSelect ? (
        <select name="answer" defaultValue={p.options.find((o) => o.value === p.suggestion || o.label === p.suggestion)?.value ?? ''} required className={`${inputCls} w-full max-w-md`}>
          <option value="" disabled>Choose...</option>
          {p.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      ) : long ? (
        <textarea name="answer" defaultValue={p.suggestion} required rows={6} maxLength={5000} className={`${inputCls} h-auto w-full py-1.5`} />
      ) : (
        <input name="answer" defaultValue={p.suggestion} required maxLength={5000} className={`${inputCls} w-full`} />
      )}
      <label className="flex items-start gap-1.5 text-xs">
        <input type="checkbox" name="saveAsStanding" checked={standing} onChange={(e) => setStanding(e.target.checked)} className="mt-0.5" />
        <span>
          Save as my standing answer for similar questions <span className="font-mono text-[11px] text-zinc-500">({p.standingKey})</span>
          <span className="block text-[11px] text-zinc-500">
            Class {p.fieldClass}{p.reason ? `: ${p.reason}` : ''}. {standing ? 'The agent will reuse this next time.' : 'Used for this application only.'}
          </span>
        </span>
      </label>
      <SubmitButton variant="default">Submit answer</SubmitButton>
    </ActionForm>
  );
}
