import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Float-money guard (plan M0 acceptance): money is bigint minor units. Fractional literals and
// float parsing are banned everywhere; a deliberate exception needs an eslint-disable comment
// with a reason, which shows up in review.
const noFloat = [
  { selector: "Literal[raw=/^\\d+\\.\\d+$/]", message: 'Fractional number literals are banned: money is bigint minor units. Use bps/ratios (bigint).' },
  { selector: "Literal[raw=/^\\d+(\\.\\d+)?[eE]/]", message: 'Exponent number literals are banned. Use bigint.' },
  { selector: "CallExpression[callee.name='parseFloat']", message: 'parseFloat is banned. Use parseDecimal from @mnada/shared.' },
  { selector: "CallExpression[callee.property.name='parseFloat']", message: 'parseFloat is banned. Use parseDecimal from @mnada/shared.' },
  { selector: "CallExpression[callee.name='Number'][arguments.0.type='MemberExpression'][arguments.0.property.name=/amount/i]", message: 'Do not convert amounts to Number.' },
  { selector: "MemberExpression[object.name='Math'][property.name=/^(round|floor|ceil|trunc)$/]", message: 'Math rounding is banned. Use mulRatio with an explicit rounding mode.' },
];

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/.next/**', 'coverage/**', '**/next-env.d.ts'] },
  js.configs.recommended,
  { files: ['**/*.mjs'], languageOptions: { globals: { process: 'readonly', URL: 'readonly' } } },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...noFloat],
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },
  {
    // Files that do arithmetic on time, rates and statistics, never on money (no amounts pass through them).
    // Money files keep every rule. A new file added here needs a reason in review.
    files: [
      'apps/api/src/alerts.ts', 'apps/api/src/metrics.ts', 'apps/api/src/rate-limit.ts', 'apps/api/src/rate-limit.test.ts',
      'packages/insights/src/explain.ts', 'packages/insights/src/monitoring.ts', 'packages/insights/src/triage.ts', 'packages/insights/src/quality.ts',   // durations, ratios and similarity scores; amounts there are bigint and are never rounded
      'apps/api/src/ops-observability.db.test.ts', 'apps/api/src/ops/backup.db.test.ts', 'tests/load/payments.load.test.ts',
    ],
    rules: { 'no-restricted-syntax': 'off' },
  },
);
