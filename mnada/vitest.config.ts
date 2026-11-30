import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@mnada/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
      '@mnada/domain': fileURLToPath(new URL('./packages/domain/src/index.ts', import.meta.url)),
      '@mnada/policy': fileURLToPath(new URL('./packages/policy/src/index.ts', import.meta.url)),
      '@mnada/adapters': fileURLToPath(new URL('./packages/adapters/src/index.ts', import.meta.url)),
      '@mnada/simulators': fileURLToPath(new URL('./packages/simulators/src/index.ts', import.meta.url)),
      '@mnada/netting': fileURLToPath(new URL('./packages/netting/src/index.ts', import.meta.url)),
      '@mnada/insights': fileURLToPath(new URL('./packages/insights/src/index.ts', import.meta.url)),
      '@mnada/ledger': fileURLToPath(new URL('./packages/ledger/src/index.ts', import.meta.url)),
    },
  },
  // The database lives on the same machine as the tests. Leave it a core: with every core busy, DB-heavy tests (the ledger property test, the restore drill)
  // slowed past their timeouts in about one full run in ten (audit finding F8). Fewer workers cost a few seconds and removed the contention.
  test: { include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'], testTimeout: 30_000, maxWorkers: Math.max(1, (Number(process.env.VITEST_WORKERS) || 0) || Math.max(1, (availableParallelism()) - 1)) },
});
