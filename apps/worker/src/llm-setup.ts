// Build the LLM client for `settings.models.provider`, or explain (as a human task) why it can't run.
// Shared by the long-running worker (`main.ts`) and the one-URL CLI (`apply-url.ts`).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentSettings } from '@career-ops/core';
import { getSettings, type Db } from '@career-ops/db';
import { createAnthropicProvider, createClaudeCliProvider, createLlmClient, createOllamaProvider, type LlmClient } from '@career-ops/llm';

export type LlmSetup = { llm: LlmClient } | { llm: null; problem: { title: string; reason: string; key: string } };

export async function buildLlm(db: Db, settings: AgentSettings): Promise<LlmSetup> {
  const getS = () => getSettings(db);
  if (settings.models.provider === 'local') {
    // Free mode: every model call (resume, cover letter, form answers, mail, gap check) goes to the local Ollama model.
    // Nothing here can reach Claude. No response cache: local calls cost nothing and a resume that fails QA must regenerate.
    const o = settings.models.documents.ollama;
    try {
      const res = await fetch(`${o.endpoint.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      return {
        llm: null,
        problem: {
          key: 'setup:ollama',
          title: 'Local model (Ollama) is not reachable',
          reason: `Could not reach Ollama at ${o.endpoint} (${err instanceof Error ? err.message : String(err)}). Start Ollama and pull the model ("ollama pull ${o.model}"). Jobs queue safely until then.`,
        },
      };
    }
    return {
      llm: createLlmClient({
        db,
        provider: createOllamaProvider({ endpoint: o.endpoint, numCtx: o.numCtx, keepAlive: o.keepAlive }),
        getSettings: async () => {
          const s = await getSettings(db);
          const m = s.models.documents.ollama.model;
          return { ...s, models: { ...s.models, fast: m, reasoning: m } };
        },
      }),
    };
  }
  if (settings.models.provider === 'anthropic-api') {
    if (!process.env.ANTHROPIC_API_KEY) {
      return {
        llm: null,
        problem: {
          key: 'setup:anthropic_api_key',
          title: 'Add your Anthropic API key (provider is anthropic-api)',
          reason: 'Set ANTHROPIC_API_KEY in .env, or switch settings.models.provider back to claude-cli to use your Claude subscription. Jobs queue safely until then.',
        },
      };
    }
    return { llm: createLlmClient({ db, provider: createAnthropicProvider(), getSettings: getS, cache: true }) };
  }
  // claude-cli: the user's Claude subscription through headless Claude Code.
  const command = process.env.CLAUDE_CLI_PATH ?? 'claude';
  try {
    await promisify(execFile)(command, ['--version'], { timeout: 20_000, windowsHide: true });
  } catch (err) {
    return {
      llm: null,
      problem: {
        key: 'setup:claude_cli',
        title: 'Claude Code CLI not found for the worker',
        reason: `Could not run "${command} --version" (${err instanceof Error ? err.message : String(err)}). Install Claude Code and log in, or set CLAUDE_CLI_PATH. Jobs queue safely until then.`,
      },
    };
  }
  return { llm: createLlmClient({ db, provider: createClaudeCliProvider({ command }), getSettings: getS, cache: true }) };
}

export const unavailableLlm: LlmClient = {
  structured: () => Promise.reject(new Error('LLM unavailable (see the SETUP task in the dashboard)')),
  spentTodayUsd: () => Promise.resolve(0),
};
