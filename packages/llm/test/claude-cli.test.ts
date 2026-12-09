import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChildEnv, createClaudeCliProvider } from '../src/claude-cli.ts';

const Schema = z.object({ relevance: z.number().int(), reason: z.string() });
const prompt = { id: 'triage', version: 't1', system: 'You classify.' };

function fakeRun(result: unknown, extra: Partial<{ code: number; stderr: string; timedOut: boolean; raw: string }> = {}) {
  const calls: Array<{ args: string[]; stdin: string; cwd: string; env?: Record<string, string> }> = [];
  const run = async (args: string[], stdin: string, o: { cwd: string; env?: Record<string, string> }) => {
    calls.push({ args, stdin, cwd: o.cwd, env: o.env });
    return { code: extra.code ?? 0, stdout: extra.raw ?? JSON.stringify(result), stderr: extra.stderr ?? '', timedOut: extra.timedOut ?? false };
  };
  return { run, calls };
}

const ok = {
  is_error: false,
  subtype: 'success',
  stop_reason: 'tool_use',
  structured_output: { relevance: 90, reason: 'fits' },
  total_cost_usd: 0.011,
  usage: { input_tokens: 9, output_tokens: 397, cache_read_input_tokens: 0, cache_creation_input_tokens: 4598 },
};

describe('claude-cli provider', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'co-cli-test-'));

  it('runs a tool-less, non-persisted structured call and validates the output', async () => {
    const { run, calls } = fakeRun(ok);
    const p = createClaudeCliProvider({ run, workDir });
    expect(p.billing).toBe('subscription');
    const res = await p.structured({ model: 'claude-haiku-4-5', prompt, user: 'JOB TEXT', schema: Schema });
    expect(res).toMatchObject({ ok: true, value: { relevance: 90, reason: 'fits' }, model: 'claude-cli:claude-haiku-4-5' });
    if (res.ok) expect(res.usage.costUsd).toBe(0);
    const args = calls[0]!.args;
    expect(args).toContain('-p');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('--no-session-persistence');
    expect(args).not.toContain('--bare');
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1]!)).toMatchObject({ type: 'object' });
    expect(calls[0]!.stdin).toBe('JOB TEXT'); // untrusted text goes via stdin, never argv
    expect(calls[0]!.cwd).toBe(workDir);
  });

  it('turns extended thinking off only for minimal-reasoning calls', async () => {
    const { run, calls } = fakeRun(ok);
    const p = createClaudeCliProvider({ run, workDir });
    await p.structured({ model: 'm', prompt, user: 'x', schema: Schema, reasoning: 'minimal' });
    await p.structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(calls[0]!.env).toEqual({ MAX_THINKING_TOKENS: '0' });
    expect(calls[1]!.env).toBeUndefined();
  });

  it('rejects output that does not match the schema', async () => {
    const { run } = fakeRun({ ...ok, structured_output: { relevance: 'high' } });
    const res = await createClaudeCliProvider({ run, workDir }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(res).toMatchObject({ ok: false, error: { kind: 'schema_invalid' } });
  });

  it('maps refusal, truncation, CLI errors, garbage output and timeouts', async () => {
    const call = (r: ReturnType<typeof fakeRun>) => createClaudeCliProvider({ run: r.run, workDir }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(await call(fakeRun({ ...ok, stop_reason: 'refusal' }))).toMatchObject({ ok: false, error: { kind: 'refusal' } });
    expect(await call(fakeRun({ ...ok, stop_reason: 'max_tokens' }))).toMatchObject({ ok: false, error: { kind: 'truncated' } });
    expect(await call(fakeRun({ ...ok, is_error: true, subtype: 'error_during_execution' }))).toMatchObject({
      ok: false,
      error: { kind: 'provider_error', retryable: true },
    });
    // Usage limit: not retried; carries the time calls may resume so the client pauses all LLM work.
    const limited = await call(fakeRun(null, { raw: 'You have hit your usage limit', code: 1 }));
    expect(limited).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: false } });
    expect(!limited.ok && limited.error.kind === 'provider_error' && limited.error.pauseUntil).toBeTruthy();
    expect(await call(fakeRun({ ...ok, is_error: true, subtype: 'success', api_error_status: 429, result: "You've hit your session limit · resets 4:30am (America/Toronto)" }))).toMatchObject({
      ok: false,
      error: { kind: 'provider_error', retryable: false, pauseUntil: expect.any(String) },
    });
    expect(await call(fakeRun(null, { raw: '', timedOut: true }))).toMatchObject({ ok: false, error: { kind: 'provider_error', retryable: true } });
  });

  it('web search enables only the read-only WebSearch tool with a turn budget', async () => {
    const { run, calls } = fakeRun(ok);
    const res = await createClaudeCliProvider({ run, workDir }).structured({ model: 'm', prompt, user: 'x', schema: Schema, webSearch: { maxUses: 3 } });
    expect(res.ok).toBe(true);
    const args = calls[0]!.args;
    expect(args[args.indexOf('--tools') + 1]).toBe('WebSearch');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('WebSearch');
    expect(args[args.indexOf('--max-turns') + 1]).toBe('8');
    expect(args).toContain('--no-session-persistence');
  });

  it('F3: loads no MCP servers (strict empty config) and never leaves the system prompt file behind', async () => {
    let promptPath = '';
    let existedDuringCall = false;
    const run = async (args: string[]) => {
      expect(args).toContain('--strict-mcp-config');
      const cfg = args[args.indexOf('--mcp-config') + 1]!;
      expect(JSON.parse(readFileSync(cfg, 'utf8'))).toEqual({ mcpServers: {} });
      promptPath = args[args.indexOf('--system-prompt-file') + 1]!;
      existedDuringCall = existsSync(promptPath) && readFileSync(promptPath, 'utf8') === 'You classify.';
      return { code: 0, stdout: JSON.stringify(ok), stderr: '', timedOut: false };
    };
    const dir = mkdtempSync(join(tmpdir(), 'co-cli-prompts-'));
    await createClaudeCliProvider({ run, workDir: dir }).structured({ model: 'm', prompt, user: 'x', schema: Schema });
    expect(existedDuringCall).toBe(true);
    expect(existsSync(promptPath)).toBe(false);
    expect(readdirSync(join(dir, 'prompts'))).toEqual([]);
  });

  it('F3: the child env is minimal and never carries our secrets', () => {
    const env = buildChildEnv(
      {
        PATH: '/bin', Path: undefined, SystemRoot: 'WIN', HOME: '/h', USERPROFILE: 'UP', APPDATA: 'a', TEMP: 't',
        ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'tok',
        APPROVAL_HMAC_SECRET: 'secret', DATABASE_URL: 'postgres://x', DASHBOARD_TOKEN: 'd', AWS_SECRET_ACCESS_KEY: 'aws', GITHUB_TOKEN: 'gh', NODE_OPTIONS: '--x',
      },
      { MAX_THINKING_TOKENS: '0', DATABASE_URL: 'sneaky' },
    );
    expect(env).toMatchObject({ PATH: '/bin', SystemRoot: 'WIN', HOME: '/h', ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'tok', MAX_THINKING_TOKENS: '0' });
    for (const k of ['APPROVAL_HMAC_SECRET', 'DATABASE_URL', 'DASHBOARD_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'NODE_OPTIONS']) expect(env).not.toHaveProperty(k);
  });
});
