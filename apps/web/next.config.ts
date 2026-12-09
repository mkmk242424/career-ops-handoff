import type { NextConfig } from 'next';
import path from 'node:path';

const config: NextConfig = {
  // Backend packages export raw .ts (Node native type stripping, explicit `.ts` relative imports).
  transpilePackages: ['@career-ops/core', '@career-ops/db'],
  serverExternalPackages: ['pg'],
  turbopack: { root: path.resolve(import.meta.dirname, '../..') },
  outputFileTracingRoot: path.resolve(import.meta.dirname, '../..'),
  poweredByHeader: false,
  // Don't write apps/web/AGENTS.md on every dev start; the repo's agent rules live in CLAUDE.md.
  agentRules: false,
};
export default config;
