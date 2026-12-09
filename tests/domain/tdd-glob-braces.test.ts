import { describe, expect, it } from 'vitest';
import { matchesTddTestPattern, validateTddPlan } from '../../src/domain/tdd-plan.js';

describe('verification glob alternatives', () => {
  it('matches real files instead of the literal brace expression', () => {
    const patterns = ['**/*.{js,jsx,vue,cjs,mjs}'];
    expect(matchesTddTestPattern('src/utils/common.js', patterns)).toBe(true);
    expect(matchesTddTestPattern('src/App.vue', patterns)).toBe(true);
    expect(matchesTddTestPattern('src/ignored.ts', patterns)).toBe(false);
    expect(matchesTddTestPattern('lint-selection.{js,jsx,vue,cjs,mjs}', patterns)).toBe(false);
  });

  it('supports multiple independent alternatives in a test pattern', () => {
    const patterns = ['tests/**/*.{test,spec}.{js,jsx}'];
    expect(matchesTddTestPattern('tests/a.test.js', patterns)).toBe(true);
    expect(matchesTddTestPattern('tests/unit/b.spec.jsx', patterns)).toBe(true);
    expect(matchesTddTestPattern('tests/a.test.ts', patterns)).toBe(false);
    expect(matchesTddTestPattern('other/a.test.js', patterns)).toBe(false);
  });

  it('accepts ordinary brace alternatives in an approved TDD test pattern', () => {
    const result = validateTddPlan({
      version: 1, mode: 'tdd', existingRunner: {
        runner: 'vitest', command: ['pnpm', 'test', '{testFile}'],
        source: 'package.json#scripts.test', testPattern: ['tests/**/*.{test,spec}.{js,jsx}'],
        evidence: ['package.json#scripts.test'],
      },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it('rejects parent-directory alternatives', () => {
    const pattern = 'tests/{..,unit}/*.test.js';
    expect(matchesTddTestPattern('tests/../private.test.js', [pattern])).toBe(false);
    expect(validateTddPlan({
      version: 1, mode: 'tdd', existingRunner: {
        runner: 'vitest', command: ['pnpm', 'test', '{testFile}'],
        source: 'package.json#scripts.test', testPattern: [pattern],
        evidence: ['package.json#scripts.test'],
      },
    }).ok).toBe(false);
  });
});
