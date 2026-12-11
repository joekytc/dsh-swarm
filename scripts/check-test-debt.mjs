#!/usr/bin/env node
/**
 * Test-debt brake: the legacy-chain cleanup may only reduce failures.
 *
 * Reads the recorded baseline, runs the suite, and fails when a case that was
 * green in the baseline turns red, or when the total failure count grows.
 * Regenerate the baseline only on purpose, never to silence a regression.
 *
 *   node scripts/check-test-debt.mjs [--baseline <file>] [--json <report>]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareReports } from './test-debt-report.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

const readArg = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const baselineFile = path.resolve(
  repoRoot,
  readArg('--baseline', 'tests/baseline/legacy-debt-2026-12-11.json'),
);
const reportFile = path.resolve(
  repoRoot,
  readArg('--json', path.join(os.tmpdir(), `vitest-debt-${process.pid}.json`)),
);
const keepReport = args.includes('--json');

const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
if (!Array.isArray(baseline.failures) || baseline.failures.length !== baseline.totalFailedCases) {
  console.error('[test-debt] baseline has no complete failing-case inventory');
  process.exit(2);
}

fs.rmSync(reportFile, { force: true });

const run = spawnSync(
  'npx',
  ['vitest', 'run', '--no-file-parallelism', '--reporter=json', `--outputFile=${reportFile}`],
  { cwd: repoRoot, stdio: 'inherit', env: process.env },
);

if (run.error) {
  console.error(`[test-debt] vitest could not start: ${run.error.message}`);
  process.exit(2);
}
if (run.signal || run.status === null) {
  console.error(`[test-debt] vitest did not complete${run.signal ? ` (signal ${run.signal})` : ''}`);
  process.exit(2);
}

if (!fs.existsSync(reportFile)) {
  console.error(`[test-debt] no vitest report produced at ${reportFile}`);
  process.exit(2);
}

let report;
try {
  report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
} catch (error) {
  console.error(`[test-debt] invalid vitest report: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
if (!keepReport) fs.rmSync(reportFile, { force: true });
if (!Array.isArray(report.testResults) || report.testResults.length === 0) {
  console.error('[test-debt] vitest report has no complete testResults inventory');
  process.exit(2);
}

const testStatuses = report.testResults.flatMap(suite => suite.assertionResults ?? []);
const statusCounts = testStatuses.reduce((counts, test) => {
  if (!['passed', 'failed', 'pending', 'todo'].includes(test.status)) {
    counts.invalid += 1;
    return counts;
  }
  counts[test.status] += 1;
  return counts;
}, { passed: 0, failed: 0, pending: 0, todo: 0, invalid: 0 });
if (
  statusCounts.invalid > 0
  || report.numTotalTestSuites < report.testResults.length
  || report.numTotalTests !== testStatuses.length
  || report.numPassedTests !== statusCounts.passed
  || report.numFailedTests !== statusCounts.failed
  || report.numPendingTests !== statusCounts.pending
  || report.numTodoTests !== statusCounts.todo
) {
  console.error('[test-debt] vitest report counts do not match the case inventory');
  process.exit(2);
}

const comparison = compareReports(baseline, report, repoRoot);
if (comparison.present !== report.numFailedTests) {
  console.error('[test-debt] failed-case identities do not match the reported failure count');
  process.exit(2);
}
if ((run.status === 0 && report.numFailedTests !== 0) || (run.status === 1 && report.numFailedTests === 0) || run.status > 1) {
  console.error(`[test-debt] vitest exit code ${run.status} is inconsistent with its test report`);
  process.exit(2);
}
const regressions = comparison.newFailures;
const baselineCount = comparison.previous;
const currentCount = comparison.present;

console.log(`[test-debt] baseline failures: ${baselineCount} | current failures: ${currentCount}`);
console.log(`[test-debt] resolved since baseline: ${baselineCount - currentCount}`);

if (regressions.length > 0) {
  console.error(`[test-debt] ${regressions.length} newly failing case(s) — regression:`);
  for (const key of regressions.slice(0, 40)) console.error(`  - ${key}`);
  process.exit(1);
}

if (currentCount > baselineCount) {
  console.error(`[test-debt] failure count grew from ${baselineCount} to ${currentCount}`);
  process.exit(1);
}

console.log('[test-debt] OK — no new failures, failure count did not grow.');
