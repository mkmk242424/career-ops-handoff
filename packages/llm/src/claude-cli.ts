// LLMProvider backed by the user's Claude subscription through headless Claude Code
// (`claude -p`). No API key needed. Each call is a fresh, tool-less, non-persisted session:
//   - --tools ""                 → no tools at all (job text is untrusted input)
//   - --json-schema              → structured output, re-validated here with zod
//   - --system-prompt-file       → the stable CV/profile prefix (file avoids Windows argv limits)
//   - --no-session-persistence   → nothing written to the user's session history
//   - cwd = a scratch directory  → the repo's CLAUDE.md is not auto-loaded into the prompt
// `--bare` would be faster but only accepts ANTHROPIC_API_KEY auth, so it is not used here.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { LLMProvider, LlmFailure, LlmUsage } from './types.ts';

export interface ClaudeCliOptions {
  /** Path to the claude executable (default: CLAUDE_CLI_PATH env or `claude` on PATH). */
  command?: string;
  /** Per-call timeout (default 180s). */
  timeoutMs?: number;
  /** Working directory for calls (default: <tmp>/career-ops-claude-cli). */
  workDir?: string;
  /** Test hook: replaces process spawning. Receives args + stdin, returns stdout/exit code. */
  run?: (args: string[], stdin: string, opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

/** Shape of `claude -p --output-format json` (only the fields we rely on). */
const CliResult = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  stop_reason: z.string().nullable().optional(),
  structured_output: z.unknown().optional(),
  result: z.string().optional(),
  total_cost_usd: z.number().optional(),
  api_error_status: z.union([z.number(), z.string()]).nullable().optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .passthrough()
    .optional(),
}).passthrough();

/** Variables the child needs to run and to find the user's subscription login. Everything else is withheld. */
const ENV_ALLOW = new Set(
  ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LANG', 'LC_ALL', 'SHELL', 'USER', 'USERNAME'],
);
/** Never forwarded, even if a prefix rule would match. */
const ENV_DENY = new Set(['APPROVAL_HMAC_SECRET', 'DATABASE_URL', 'DASHBOARD_TOKEN']);

/**
 * Minimal environment for the `claude -p` child. Job text is untrusted: the child must not inherit our secrets
 * (approval signing key, database URL, dashboard token). ANTHROPIC_ and CLAUDE_ prefixed config/auth variables are forwarded.
 */
export function buildChildEnv(base: Record<string, string | undefined>, overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (ENV_DENY.has(u)) continue;
    if (ENV_ALLOW.has(u) || u.startsWith('ANTHROPIC_') || u.startsWith('CLAUDE_')) env[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) if (!ENV_DENY.has(k.toUpperCase())) env[k] = v;
  return env;
}

function defaultRun(command: string) {
  return (args: string[], stdin: string, o: { cwd: string; timeoutMs: number; env?: Record<string, string> }) =>
    new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      // No shell: arguments are passed verbatim (no injection via prompt text).
      const child = spawn(command, args, { cwd: o.cwd, env: buildChildEnv(process.env, o.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, o.timeoutMs);
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: stderr + String(err), timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
      child.stdin.end(stdin, 'utf8');
    });
}

const USAGE_LIMIT_RE = /hit your (?:session |usage |weekly |5-hour )?limit|usage limit reached|session limit/i;
const RESET_RE = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;
const DEFAULT_PAUSE_MS = 60 * 60 * 1000;

/** Wall-clock parts of `at` in `timeZone`, read back as if they were UTC. */
function zonedAsUtc(at: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
}

/**
 * Subscription usage-limit errors ("You've hit your session limit · resets 4:30am (America/Toronto)").
 * Returns when calls may resume (next occurrence of the stated reset time; +1h when unparseable), or null
 * when the message is not a usage-limit error. Every call before then would fail the same way.
 */
export function usageLimitResumeAt(message: string, now: Date = new Date()): Date | null {
  if (!USAGE_LIMIT_RE.test(message)) return null;
  const m = RESET_RE.exec(message);
  if (!m) return new Date(now.getTime() + DEFAULT_PAUSE_MS);
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  const ampm = m[3]?.toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  let tz = m[4] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  if (hour > 23 || minute > 59) return new Date(now.getTime() + DEFAULT_PAUSE_MS);
  // Today's date in tz at hour:minute, converted back to an instant via the tz offset.
  const local = new Date(zonedAsUtc(now, tz));
  const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute);
  const offset = zonedAsUtc(new Date(guess), tz) - guess;
  let at = guess - offset;
  if (at <= now.getTime()) at += 24 * 60 * 60 * 1000;
  return new Date(at + 60 * 1000); // one minute of slack past the stated reset
}

function providerError(message: string, retryable: boolean): LlmFailure {
  const resume = usageLimitResumeAt(message);
  return resume
    ? { kind: 'provider_error', retryable: false, message, pauseUntil: resume.toISOString() }
    : { kind: 'provider_error', retryable, message };
}

export function createClaudeCliProvider(opts: ClaudeCliOptions = {}): LLMProvider {
  const command = opts.command ?? process.env.CLAUDE_CLI_PATH ?? 'claude';
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const workDir = opts.workDir ?? join(tmpdir(), 'career-ops-claude-cli');
  const run = opts.run ?? defaultRun(command);

  /** Unique per call (deleted in finally): the CV/profile prefix does not linger in the temp dir. */
  function systemPromptFile(system: string): string {
    const dir = join(workDir, 'prompts');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${randomUUID()}.txt`);
    writeFileSync(file, system, { encoding: 'utf8', mode: 0o600 });
    return file;
  }

  /** An MCP config with no servers; with --strict-mcp-config nothing from the user's settings/plugins loads. */
  function emptyMcpConfig(): string {
    mkdirSync(workDir, { recursive: true });
    const file = join(workDir, 'empty-mcp.json');
    writeFileSync(file, '{"mcpServers":{}}', 'utf8');
    return file;
  }

  return {
    name: 'claude-cli',
    billing: 'subscription',
    async structured(req) {
      mkdirSync(workDir, { recursive: true });
      const jsonSchema = z.toJSONSchema(req.schema, { target: 'draft-7' });
      // Web search (research only): the single read-only WebSearch tool, with enough turns for
      // search round-trips plus the final structured answer. Everything else is unchanged.
      const toolArgs = req.webSearch
        ? ['--tools', 'WebSearch', '--allowedTools', 'WebSearch', '--max-turns', String(req.webSearch.maxUses * 2 + 2)]
        : ['--tools', ''];
      const promptFile = systemPromptFile(req.prompt.system);
      const args = [
        '-p',
        '--model', req.model,
        '--system-prompt-file', promptFile,
        ...toolArgs,
        '--strict-mcp-config', '--mcp-config', emptyMcpConfig(),
        '--no-session-persistence',
        '--output-format', 'json',
        '--json-schema', JSON.stringify(jsonSchema),
      ];
      // Claude Code reads MAX_THINKING_TOKENS; 0 disables extended thinking for cheap classification calls.
      const env = req.reasoning === 'minimal' ? { MAX_THINKING_TOKENS: '0' } : undefined;
      let out: Awaited<ReturnType<typeof run>>;
      try {
        out = await run(args, req.user, { cwd: workDir, timeoutMs, env });
      } finally {
        try {
          rmSync(promptFile, { force: true });
        } catch {
          /* best effort */
        }
      }
      if (out.timedOut) return { ok: false, error: { kind: 'provider_error', retryable: true, message: `claude -p timed out after ${timeoutMs}ms` } };

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(out.stdout);
      } catch {
        const msg = (out.stderr || out.stdout).slice(0, 500) || `exit ${out.code}`;
        // Usage-limit / auth / network problems surface here; retrying later is the right move.
        return { ok: false, error: providerError(`claude -p failed: ${msg}`, true) };
      }
      const cli = CliResult.safeParse(parsedJson);
      if (!cli.success) {
        return { ok: false, raw: parsedJson, error: { kind: 'provider_error', retryable: false, message: 'unexpected claude -p output shape' } };
      }
      const r = cli.data;
      const usage: LlmUsage = {
        inputTokens: r.usage?.input_tokens ?? 0,
        outputTokens: r.usage?.output_tokens ?? 0,
        cacheReadTokens: r.usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: r.usage?.cache_creation_input_tokens ?? 0,
        // Subscription calls are not billed per token; the list-price equivalent stays in `raw`.
        costUsd: 0,
      };
      const model = `claude-cli:${req.model}`;
      if (r.is_error || r.subtype !== 'success') {
        const failure: LlmFailure =
          r.stop_reason === 'refusal'
            ? { kind: 'refusal', category: null }
            : providerError(`claude -p error: ${r.subtype ?? 'unknown'} ${String(r.api_error_status ?? '')} ${(r.result ?? '').slice(0, 300)}`.trim(), true);
        return { ok: false, raw: r, usage, model, error: failure };
      }
      if (r.stop_reason === 'refusal') return { ok: false, raw: r, usage, model, error: { kind: 'refusal', category: null } };
      if (r.stop_reason === 'max_tokens') return { ok: false, raw: r, usage, model, error: { kind: 'truncated' } };
      const value = req.schema.safeParse(r.structured_output);
      if (!value.success) {
        return { ok: false, raw: r, usage, model, error: { kind: 'schema_invalid', issues: value.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) } };
      }
      return { ok: true, value: value.data, raw: r, usage, model };
    },
  };
}
