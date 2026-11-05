import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'node',
    globals: true,
    // The default stays at the 5s budget so a hanging unit test still fails
    // fast. The integration tests that drive real git worktrees and real
    // subprocess gates carry their own explicit `{ timeout }` budget.
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
