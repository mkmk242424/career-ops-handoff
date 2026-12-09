export type LivenessResult = 'active' | 'expired' | 'uncertain';

export const EXPIRED_PATTERNS: readonly RegExp[] = [
  /job (is )?no longer available/i,
  /job.*no longer open/i, // Greenhouse: "The job you are looking for is no longer open."
  /position has been filled/i,
  /this job has expired/i,
  /job posting has expired/i,
  /no longer accepting applications/i,
  /this (position|role|job) (is )?no longer/i,
  /this job (listing )?is closed/i,
  /job (listing )?not found/i,
  /the page you are looking for doesn.t exist/i, // Workday /job/ 404
  /\d+\s+jobs?\s+found/i, // Workday: landed on listing page instead of a specific job
  /search for jobs page is loaded/i, // Workday SPA indicator for listing page
  /diese stelle (ist )?(nicht mehr|bereits) besetzt/i,
  /offre (expirée|n'est plus disponible)/i,
];

/** URL patterns that indicate an ATS redirected away from the job (closed/expired). */
export const EXPIRED_URL_PATTERNS: readonly RegExp[] = [/[?&]error=true/i];

export const APPLY_PATTERNS: readonly RegExp[] = [
  /\bapply\b/i,
  /\bsolicitar\b/i,
  /\bbewerben\b/i,
  /\bpostuler\b/i,
  /submit application/i,
  /easy apply/i,
  /start application/i, // Ashby
  /ich bewerbe mich/i, // German Greenhouse
];

/** Below this length the page is probably just nav/footer (closed ATS page). */
export const MIN_CONTENT_CHARS = 300;

export interface LivenessInput {
  httpStatus?: number;
  finalUrl?: string;
  bodyText?: string;
  /** True when the caller detected an apply button/link in the DOM (e.g. aria label). */
  hasApplyControl?: boolean;
}

/**
 * Rule order (identical to check-liveness.mjs):
 *  1. HTTP 404/410 -> expired
 *  2. final URL matches an expired-redirect pattern -> expired
 *  3. apply control / apply text present -> active (strongest signal; beats expired text)
 *  4. expired text pattern -> expired
 *  5. body shorter than 300 chars -> expired
 *  6. otherwise -> uncertain
 */
export function classifyLiveness(input: LivenessInput): { result: LivenessResult; reason: string } {
  const { httpStatus, finalUrl = '', bodyText = '', hasApplyControl = false } = input;

  if (httpStatus === 404 || httpStatus === 410) return { result: 'expired', reason: `HTTP ${httpStatus}` };

  for (const p of EXPIRED_URL_PATTERNS) {
    if (p.test(finalUrl)) return { result: 'expired', reason: `redirect to ${finalUrl}` };
  }

  if (hasApplyControl || APPLY_PATTERNS.some((p) => p.test(bodyText))) {
    return { result: 'active', reason: 'apply button detected' };
  }

  for (const p of EXPIRED_PATTERNS) {
    if (p.test(bodyText)) return { result: 'expired', reason: `pattern matched: ${p.source}` };
  }

  if (bodyText.trim().length < MIN_CONTENT_CHARS) {
    return { result: 'expired', reason: 'insufficient content — likely nav/footer only' };
  }

  return { result: 'uncertain', reason: 'content present but no apply button found' };
}
