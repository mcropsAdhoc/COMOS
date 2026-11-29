import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Browser tests: they build and start the real portal and drive it with Chromium. Run with `npm run e2e`.
export default defineConfig({
  resolve: { alias: {
    '@mnada/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
    '@mnada/domain': fileURLToPath(new URL('./packages/domain/src/index.ts', import.meta.url)),
    '@mnada/policy': fileURLToPath(new URL('./packages/policy/src/index.ts', import.meta.url)),
    '@mnada/adapters': fileURLToPath(new URL('./packages/adapters/src/index.ts', import.meta.url)),
    '@mnada/simulators': fileURLToPath(new URL('./packages/simulators/src/index.ts', import.meta.url)),
    '@mnada/netting': fileURLToPath(new URL('./packages/netting/src/index.ts', import.meta.url)),
    '@mnada/ledger': fileURLToPath(new URL('./packages/ledger/src/index.ts', import.meta.url)),
  } },
  test: { include: ['tests/e2e/**/*.e2e.test.ts'], testTimeout: 120_000, hookTimeout: 240_000, fileParallelism: false, pool: 'forks' },
});
