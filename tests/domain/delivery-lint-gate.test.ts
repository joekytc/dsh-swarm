import { describe, expect, it } from 'vitest';
import { judgeDeliveryLint, lintableChangedFiles, parseLintCounts, type DeliveryLintResult, type DeliveryLintScope } from '../../src/domain/delivery-lint-gate.js';

const scope: DeliveryLintScope = {
  changedFiles: ['src/changed.ts'],
  command: ['npm', 'run', 'lint', '--', 'src/changed.ts'],
  runner: 'npm-run-lint',
};

describe('delivery lint gate', () => {
  it('preserves literal Git filenames when selecting lintable paths', () => {
    const paths = [' source.ts', 'src/name\\part.ts', 'docs/readme.md'];
    expect(lintableChangedFiles(paths)).toEqual([' source.ts', 'src/name\\part.ts']);
  });

  it.each([
    '0 errors\nwarning: unused variable',
    'src/a.ts\n  3:0  warning  unused variable  no-unused-vars\n0 errors, 0 warnings',
    '[{"errorCount":0,"warningCount":1}]',
    'lint runner completed',
  ])('does not accept an unproven zero-warning result: %s', outputTail => {
    const counts = parseLintCounts(outputTail);
    expect(judgeDeliveryLint(scope, {
      exitCode: 0, ...counts,
      unavailable: false, outputComplete: true, outputTail,
    })).toMatchObject({ kind: 'fail' });
  });

  it('refuses a complete zero-count report when per-file coverage is unknown', () => {
    const outputTail = '0 errors, 0 warnings';
    expect(judgeDeliveryLint(scope, {
      exitCode: 0, ...parseLintCounts(outputTail),
      unavailable: false, outputComplete: true, outputTail,
    })).toMatchObject({ kind: 'fail', reason: expect.stringContaining('delivery-lint-coverage-unverified') });
  });

  it('identifies coverage as unverified when a successful script reports no counts', () => {
    const outputTail = 'lint runner completed';
    expect(judgeDeliveryLint(scope, {
      exitCode: 0, ...parseLintCounts(outputTail),
      unavailable: false, outputComplete: true, outputTail,
    })).toMatchObject({ kind: 'fail', reason: expect.stringContaining('delivery-lint-coverage-unverified') });
  });

  it('refuses zero counts from a truncated report', () => {
    const outputTail = '0 errors, 0 warnings';
    expect(judgeDeliveryLint(scope, {
      exitCode: 0, ...parseLintCounts(outputTail),
      unavailable: false, outputTail, outputComplete: false,
    })).toMatchObject({ kind: 'fail' });
  });

  it('passes only when JSON coverage names every changed file with zero findings', () => {
    expect(judgeDeliveryLint({
      changedFiles: ['src/a.ts', 'src/b.ts'],
      command: ['npm', 'run', 'lint'],
      runner: 'eslint-json',
    }, {
      exitCode: 0,
      errors: 0,
      warnings: 0,
      unavailable: false,
      outputComplete: true,
      outputTail: '',
      files: [
        { path: 'src/a.ts', errors: 0, warnings: 0 },
        { path: 'src/b.ts', errors: 0, warnings: 0 },
      ],
    })).toMatchObject({ kind: 'pass' });
  });

  it('rejects incomplete per-file coverage and lint findings', () => {
    const base = {
      exitCode: 0,
      errors: 0,
      warnings: 0,
      unavailable: false,
      outputComplete: true,
      outputTail: '',
      files: [{ path: 'src/a.ts', errors: 0, warnings: 0 }],
    };
    const twoFiles = { ...scope, changedFiles: ['src/a.ts', 'src/b.ts'] };
    expect(judgeDeliveryLint(twoFiles, base)).toMatchObject({
      kind: 'fail', code: 'coverage-unverified',
    });
    expect(judgeDeliveryLint(scope, {
      ...base, errors: 1,
      files: [{ path: 'src/changed.ts', errors: 1, warnings: 0 }],
    })).toMatchObject({ kind: 'fail', code: 'not-clean' });
  });

  it('does not treat an unavailable lint run as a pass when source files changed', () => {
    const result: DeliveryLintResult = {
      exitCode: null,
      errors: null,
      warnings: null,
      unavailable: true,
      outputComplete: false,
      outputTail: 'host shell unavailable',
    };

    expect(judgeDeliveryLint(scope, result)).toMatchObject({ kind: 'fail' });
  });

  it('keeps a truly empty lint scope not-applicable', () => {
    const emptyScope: DeliveryLintScope = { ...scope, changedFiles: [] };
    const result: DeliveryLintResult = {
      exitCode: null, errors: null, warnings: null,
      unavailable: true, outputComplete: false, outputTail: '',
    };

    expect(judgeDeliveryLint(emptyScope, result)).toMatchObject({ kind: 'not-applicable' });
  });
});
