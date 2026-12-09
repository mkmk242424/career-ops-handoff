import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/`, import.meta.url));

export default defineConfig({
  // Mirror apps/web/tsconfig.json path aliases so web helpers can be unit-tested.
  resolve: {
    alias: [
      { find: /^@db\/(.*)$/, replacement: `${pkg('db')}$1` },
      { find: /^@apply\/(.*)$/, replacement: `${pkg('apply')}$1` },
    ],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/worker/test/**/*.test.ts', 'apps/web/test/**/*.test.ts'],
    testTimeout: 30000,
  },
});
