import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@mnada/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
      '@mnada/domain': fileURLToPath(new URL('./packages/domain/src/index.ts', import.meta.url)),
      '@mnada/ledger': fileURLToPath(new URL('./packages/ledger/src/index.ts', import.meta.url)),
    },
  },
  test: { include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'], testTimeout: 20_000 },
});
