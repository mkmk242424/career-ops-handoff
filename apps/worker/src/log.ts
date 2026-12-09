import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Adapter for StageContext.log. */
  stage(msg: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  /** Repo root; logs go to <rootDir>/data/logs/worker-YYYY-MM-DD.jsonl. Omit to disable file output. */
  rootDir?: string;
  stdout?: boolean;
}

/** JSON-lines logger: one object per line with {ts, level, msg, ...fields}. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const stdout = opts.stdout ?? true;
  let dirReady = false;
  const logDir = opts.rootDir ? join(opts.rootDir, 'data', 'logs') : null;

  function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
    const now = new Date();
    const line = JSON.stringify({ ts: now.toISOString(), level, msg, ...fields });
    if (stdout) process.stdout.write(line + '\n');
    if (logDir) {
      try {
        if (!dirReady) {
          mkdirSync(logDir, { recursive: true });
          dirReady = true;
        }
        appendFileSync(join(logDir, `worker-${now.toISOString().slice(0, 10)}.jsonl`), line + '\n');
      } catch {
        // logging must never take the worker down
      }
    }
  }

  return {
    log,
    info: (m, f) => log('info', m, f),
    warn: (m, f) => log('warn', m, f),
    error: (m, f) => log('error', m, f),
    stage: (m, f) => log('info', m, f),
  };
}
