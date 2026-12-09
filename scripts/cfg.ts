#!/usr/bin/env node
// Read (and optionally set) the career-ops runtime settings relevant to local-tailoring auto-apply.
//   node --env-file-if-exists=.env scripts/cfg.ts            # print current
//   node --env-file-if-exists=.env scripts/cfg.ts --set-safe # local tailoring + applications ON, submit stays OFF
//   npm run free-mode [-- --submit]                          # zero Claude: local model only, apply to every rule-passing job
import { createDb, getSettings, updateSettings } from '@career-ops/db';

const db = createDb(process.env.DATABASE_URL!);
const show = (s: any) => ({
  'models.provider': s.models?.provider,
  jobSelection: s.jobSelection,
  'models.documents.provider': s.models?.documents?.provider,
  'models.documents.ollama.model': s.models?.documents?.ollama?.model,
  'stages.applications': s.stages?.applications,
  'stages.discovery': s.stages?.discovery,
  'stages.evaluation': s.stages?.evaluation,
  autoApprove: s.autoApprove,
  submitEnabled: s.submitEnabled,
  'schedule.mode': s.schedule?.mode,
  submissions: s.submissions,
  paused: s.paused,
});

const cur = await getSettings(db);
console.log('CURRENT:', JSON.stringify(show(cur), null, 2));

if (process.argv.includes('--set-safe')) {
  // Local tailoring + human-volume caps. Does NOT touch submitEnabled (handled separately by choice).
  const next = await updateSettings(db, {
    models: { documents: { provider: 'ollama', ollama: { model: 'mistral:7b' } } },
    stages: { applications: true },
    submissions: { maxPerDay: 6, maxPerCompanyPer30Days: 1, boardAppliesPerDay: 10 },
  } as any, 'agent:setup-local-apply');
  console.log('\nAFTER --set-safe:', JSON.stringify(show(next), null, 2));
}
if (process.argv.includes('--free')) {
  // Zero Claude: every model call goes to the local Ollama model, and every found job that passes the rules is applied
  // to (no AI sorting/scoring). Submitting stays as it was unless --submit is also given.
  const submit = process.argv.includes('--submit');
  const next = await updateSettings(db, {
    models: { provider: 'local', documents: { provider: 'ollama' } },
    jobSelection: 'all',
    stages: { applications: true },
    ...(submit ? { autoApprove: true, submitEnabled: true } : {}),
  } as any, 'agent:free-mode');
  console.log('\nAFTER --free:', JSON.stringify(show(next), null, 2));
  console.log('\nRestart the worker (npm start) so it picks up the local model.');
}
if (process.argv.includes('--submit-off')) {
  const next = await updateSettings(db, { submitEnabled: false } as any, 'agent:preview-mode');
  console.log('\nsubmitEnabled now:', next.submitEnabled);
}
process.exit(0);
