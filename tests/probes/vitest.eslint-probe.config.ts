import { defineConfig } from 'vitest/config';

// Run explicitly with isolated DSH_HOME and TMPDIR:
// rtk proxy env DSH_HOME=/path/to/home TMPDIR=/path/to/tmp \
//   DSH_R009_ESLINT_BIN=/path/to/eslint.js ./node_modules/.bin/vitest run \
//   --config tests/probes/vitest.eslint-probe.config.ts
export default defineConfig({
  test: {
    include: ['tests/probes/delivery-lint-eslint-entry.probe.ts'],
    environment: 'node',
    globals: true,
    testTimeout: 30_000,
    hookTimeout: 10_000,
  },
});
