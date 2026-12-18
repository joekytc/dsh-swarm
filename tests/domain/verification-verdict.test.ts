import { describe, expect, it } from 'vitest';
import {
  decideVerificationVerdict,
  parseRunnerSummary,
  parseStructuredReport,
} from '../../src/domain/verification-verdict.js';

describe('Task 7A three-state verification verdict', () => {
  it('reports a passing suite only when the runner summary shows executed passing cases', () => {
    const report = parseRunnerSummary('Tests  3 passed (3)');

    expect(report.parsed).toBe(true);
    expect(decideVerificationVerdict(report)).toMatchObject({
      kind: 'pass',
      code: 'verification-passed',
    });
  });

  it('treats an all-skipped suite as unknown rather than a pass', () => {
    const report = parseRunnerSummary('Tests  4 skipped (4)');

    expect(report.parsed).toBe(true);
    const verdict = decideVerificationVerdict({
      ...report,
      cases: { ...report.cases!, requested: ['obligation-tests'] },
    });
    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-all-skipped');
    expect(verdict.nextAction).not.toBe('');
  });

  it('treats a zero-case runner report as unknown rather than a pass', () => {
    const report = parseRunnerSummary('Tests  0 total');

    expect(report.parsed).toBe(true);
    expect(report.cases?.total).toBe(0);
    const verdict = decideVerificationVerdict(report);
    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-zero-tests');
  });

  it('reports a contradictory report as a conflict instead of counting it as zero tests', () => {
    const verdict = decideVerificationVerdict({
      parsed: true,
      parseError: null,
      cases: { passed: 2, failed: 0, skipped: 0, total: 1, requested: ['obligation-tests'], observed: ['a', 'b'] },
    });

    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-report-conflict');
    expect(verdict.conflicting).toBe(true);
  });

  it('reports a total larger than the accounted cases as a conflict in the other direction', () => {
    // The report states 10 total cases but accounts for only 3 of them: that
    // is a contradiction, not a pass.
    const verdict = decideVerificationVerdict({
      parsed: true,
      parseError: null,
      cases: { passed: 3, failed: 0, skipped: 0, total: 10, requested: ['obligation-tests'], observed: ['a', 'b', 'c'] },
    });

    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-report-conflict');
    expect(verdict.conflicting).toBe(true);
  });

  it('accepts a total that counts the skipped cases', () => {
    // Some runners state a total that excludes the skipped cases; a total
    // that accounts for the executed and the skipped cases is consistent.
    const verdict = decideVerificationVerdict({
      parsed: true,
      parseError: null,
      cases: { passed: 3, failed: 0, skipped: 2, total: 5, requested: ['obligation-tests'], observed: ['a', 'b', 'c'] },
    });

    expect(verdict.kind).toBe('pass');
  });

  it('never lets generic FAIL or Error prose decide the verdict on its own', () => {
    const report = parseRunnerSummary('FAIL something happened\nError: could not connect\n');

    expect(report.parsed).toBe(false);
    const verdict = decideVerificationVerdict(report);
    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-report-unavailable');
  });

  it('keeps a real runner failure as a fail verdict with the failing count', () => {
    const report = parseRunnerSummary('Tests  2 failed | 3 passed | 1 skipped (6)');

    expect(report.cases).toMatchObject({ failed: 2, passed: 3, skipped: 1 });
    const verdict = decideVerificationVerdict(report);
    expect(verdict.kind).toBe('fail');
    expect(verdict.code).toBe('verification-failed');
    expect(verdict.reason).toContain('2');
  });

  it('reads a structured vitest report for executed, failed and skipped cases', () => {
    const output = JSON.stringify({
      numTotalTests: 3,
      testResults: [{
        name: 'tests/a.test.ts',
        numTotalTests: 3,
        assertionResults: [
          { title: 'works', fullName: 'works', status: 'passed' },
          { title: 'breaks', fullName: 'breaks', status: 'failed' },
          { title: 'waits', fullName: 'waits', status: 'pending' },
        ],
      }],
    });

    const report = parseStructuredReport(output, 'vitest-json');

    expect(report.parsed).toBe(true);
    expect(report.cases).toMatchObject({ passed: 1, failed: 1, skipped: 1, total: 3 });
    expect(decideVerificationVerdict(report)).toMatchObject({ kind: 'fail' });
  });

  it('reports a missing structured report as unavailable instead of parsing it as a pass', () => {
    const report = parseStructuredReport('nothing structured here', 'vitest-json');

    expect(report.parsed).toBe(false);
    expect(report.parseError).toContain('JSON');
    expect(decideVerificationVerdict(report).code).toBe('verification-report-unavailable');
  });

  it('reads a JUnit XML report by content without relying on the runner name', () => {
    const output = '<?xml version="1.0"?><testsuite name="backend" tests="3" failures="1" errors="0" skipped="1">'
      + '<testcase classname="suite" name="works"/><testcase classname="suite" name="breaks"><failure message="x"/></testcase>'
      + '<testcase classname="suite" name="waits"><skipped/></testcase></testsuite>';
    const report = parseStructuredReport(output, 'junit-xml');

    expect(report.parsed).toBe(true);
    expect(report.cases).toMatchObject({ passed: 1, failed: 1, skipped: 1, total: 3 });
    expect(decideVerificationVerdict(report)).toMatchObject({ kind: 'fail' });
  });

  it('keeps malformed or contradictory JUnit XML unknown', () => {
    for (const output of [
      '<testsuite tests="2"><testcase name="one"/></testsuite>',
      '<testsuite tests="1" failures="1"><testcase name="one"/></testsuite>',
      '<testsuite tests="1"><testcase name="one"></testsuite>',
      '<testsuite tests="0"></testsuite>',
    ]) {
      const report = parseStructuredReport(output, 'junit-xml');
      const verdict = decideVerificationVerdict(report);
      expect(report.parsed && verdict.kind === 'pass', output).toBe(false);
    }
  });

  it('reads a TAP plan and counts its cases', () => {
    const report = parseStructuredReport('TAP version 13\nok 1 - first\nnot ok 2 - second\n', 'tap');

    expect(report.parsed).toBe(true);
    expect(report.cases).toMatchObject({ passed: 1, failed: 1 });
  });

  it.each([
    'ok 1 - unavailable # SKIP dependency missing',
    'ok 1 - pending # TODO implementation pending',
    'not ok 1 - pending # TODO implementation pending',
  ])('does not count TAP directives as executed cases: %s', (line) => {
    const report = parseStructuredReport(`TAP version 13\n${line}\n1..1\n# tests 1\n`, 'tap');

    expect(report.cases).toMatchObject({ passed: 0, failed: 0, skipped: 1, total: 1 });
    expect(decideVerificationVerdict(report).kind).toBe('unknown');
  });

  it('reads the real vitest two-line summary and not the Test Files line', () => {
    const report = parseRunnerSummary([
      ' Test Files  1 passed (1)',
      '      Tests  4 skipped (4)',
    ].join('\n'));

    expect(report.parsed).toBe(true);
    expect(report.cases).toMatchObject({ passed: 0, failed: 0, skipped: 4 });
    const verdict = decideVerificationVerdict({
      ...report,
      cases: { ...report.cases!, requested: ['obligation-tests'] },
    });
    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-all-skipped');
  });

  it('reads the real vitest failing summary without counting the Test Files line', () => {
    const report = parseRunnerSummary([
      ' Test Files  1 failed (1)',
      '      Tests  8 failed | 32 passed (40)',
    ].join('\n'));

    expect(report.cases).toMatchObject({ failed: 8, passed: 32 });
    expect(decideVerificationVerdict(report)).toMatchObject({ kind: 'fail' });
  });

  it('keeps a failure report with contradictory totals unknown', () => {
    const verdict = decideVerificationVerdict({
      parsed: true,
      parseError: null,
      cases: { passed: 2, failed: 1, skipped: 0, total: 2, requested: ['obligation-tests'], observed: ['a', 'b', 'c'] },
    });

    expect(verdict.kind).toBe('unknown');
    expect(verdict.code).toBe('verification-report-conflict');
    expect(verdict.conflicting).toBe(true);
  });

  it('does not call a jest-style total that excludes skipped cases a conflict', () => {
    const verdict = decideVerificationVerdict({
      parsed: true,
      parseError: null,
      cases: { passed: 2, failed: 0, skipped: 1, total: 2, requested: ['obligation-tests'], observed: ['a', 'b'] },
    });

    expect(verdict.kind).toBe('pass');
    expect(verdict.conflicting).toBe(false);
  });

  it('counts a TAP not ok line as a failure', () => {
    const report = parseRunnerSummary('TAP version 13\nok 1 - first\nnot ok 2 - second\n');

    expect(report.cases).toMatchObject({ passed: 1, failed: 1 });
    expect(decideVerificationVerdict(report)).toMatchObject({ kind: 'fail' });
  });
});

