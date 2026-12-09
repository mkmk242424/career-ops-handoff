'use client';
import { useState } from 'react';
import { approveApplication, revokeApproval, setOutcome } from '@/app/apply-actions';
import { OUTCOME_VALUES } from '@/lib/outcomes';
import { ActionForm, SubmitButton } from './action-form';
import { inputCls } from './ui';

export function ApproveForm({ applicationId, packageHash, blockers }: { applicationId: string; packageHash: string; blockers: string[] }) {
  const [reviewed, setReviewed] = useState(false);
  const blocked = blockers.length > 0;
  return (
    <ActionForm action={approveApplication} className="space-y-2">
      <input type="hidden" name="applicationId" value={applicationId} />
      <input type="hidden" name="shownHash" value={packageHash} />
      {blocked && (
        <ul className="list-disc pl-4 text-xs text-amber-700 dark:text-amber-400">
          {blockers.map((b) => <li key={b}>{b}</li>)}
        </ul>
      )}
      <label className="flex items-center gap-1.5 text-xs">
        <input type="checkbox" name="reviewed" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
        I have reviewed this application (field values and documents above)
      </label>
      <SubmitButton variant="default" disabled={!reviewed || blocked}>Approve for submission</SubmitButton>
    </ActionForm>
  );
}

export function RevokeForm({ applicationId }: { applicationId: string }) {
  return (
    <ActionForm action={revokeApproval}>
      <input type="hidden" name="applicationId" value={applicationId} />
      <SubmitButton variant="danger">Revoke approval</SubmitButton>
    </ActionForm>
  );
}

export function OutcomeForm({ applicationId, current }: { applicationId: string; current: string }) {
  return (
    <ActionForm action={setOutcome} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="applicationId" value={applicationId} />
      <select name="outcome" defaultValue={current} className={inputCls}>
        {OUTCOME_VALUES.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
      <SubmitButton>Update outcome</SubmitButton>
    </ActionForm>
  );
}
