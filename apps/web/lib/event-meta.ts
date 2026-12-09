// Client-safe event metadata (no DB imports).
export const ACTION_GROUPS = {
  discovery: [
    'RUN_STARTED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED',
    'SOURCE_SCANNED', 'SOURCE_BLOCKED', 'SOURCE_ERROR',
    'JOB_DISCOVERED', 'JOB_UPDATED', 'JOB_NORMALIZED', 'JOB_DEDUPLICATED', 'JOB_VERIFIED', 'JOB_EXPIRED',
  ],
  judgment: [
    'JOB_RULE_REJECTED', 'JOB_TRIAGED', 'JOB_EVALUATED', 'JOB_SHORTLISTED', 'JOB_ARCHIVED',
    'REPORT_CREATED', 'LLM_CALL', 'LLM_OUTPUT_REJECTED', 'BUDGET_EXCEEDED',
  ],
} as const;
export type ActionGroup = 'discovery' | 'judgment' | 'errors';

/** Wire format of an event (dates as ISO strings). */
export interface EventDTO {
  id: number;
  ts: string;
  runId: string | null;
  jobId: string | null;
  actor: string;
  action: string;
  result: string;
  summary: string;
}

export interface EventFilterSpec {
  group?: string;
  result?: string;
  runId?: string;
}

export function matchesFilter(e: EventDTO, f: EventFilterSpec): boolean {
  if (f.result && e.result !== f.result) return false;
  if (f.runId && e.runId !== f.runId) return false;
  if (f.group === 'discovery') return (ACTION_GROUPS.discovery as readonly string[]).includes(e.action);
  if (f.group === 'judgment') return (ACTION_GROUPS.judgment as readonly string[]).includes(e.action);
  if (f.group === 'errors') return e.result === 'error' || e.result === 'blocked' || e.action === 'ERROR';
  return true;
}

export function toDTO(r: { id: number; ts: Date; runId: string | null; jobId: string | null; actor: string; action: string; result: string; summary: string }): EventDTO {
  return { id: r.id, ts: r.ts.toISOString(), runId: r.runId, jobId: r.jobId, actor: r.actor, action: r.action, result: r.result, summary: r.summary };
}
