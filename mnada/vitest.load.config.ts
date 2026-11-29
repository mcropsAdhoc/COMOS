import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Load test: real HTTP, many organisations, the worker loop, simulators. Run with `npm run load`. Takes about a minute.
const src = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url));
export default defineConfig({
  resolve: { alias: { '@mnada/shared': src('shared'), '@mnada/domain': src('domain'), '@mnada/policy': src('policy'), '@mnada/adapters': src('adapters'), '@mnada/simulators': src('simulators'), '@mnada/netting': src('netting'), '@mnada/ledger': src('ledger') } },
  test: { include: ['tests/load/**/*.load.test.ts'], testTimeout: 600_000, hookTimeout: 300_000, fileParallelism: false, pool: 'forks' },
});
