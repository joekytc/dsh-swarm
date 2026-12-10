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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

const readArg = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const baselineFile = path.resolve(
  repoRoot,
  readArg('--baseline', 'tests/baseline/legacy-debt-2026-12-10.json'),
);
const reportFile = path.resolve(
  repoRoot,
  readArg('--json', path.join(os.tmpdir(), `vitest-debt-${process.pid}.json`)),
);

const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
const baselineCases = new Map();
for (const entry of baseline.files ?? []) {
  for (const testCase of entry.cases ?? []) {
    baselineCases.set(`${entry.file} :: ${testCase.title}`, testCase.signature);
  }
}

const run = spawnSync(
  'npx',
  ['vitest', 'run', '--no-file-parallelism', '--reporter=json', `--outputFile=${reportFile}`],
  { cwd: repoRoot, stdio: 'inherit', env: process.env },
);

if (!fs.existsSync(reportFile)) {
  console.error(`[test-debt] no vitest report produced at ${reportFile}`);
  process.exit(2);
}

const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
fs.rmSync(reportFile, { force: true });

const currentCases = new Map();
for (const suite of report.testResults ?? []) {
  const file = suite.name.replace(/^.*\/dsh-swarm\//, '');
  for (const testCase of suite.assertionResults) {
    if (testCase.status !== 'failed') continue;
    const message = (testCase.failureMessages ?? []).join('\n');
    const first = message.split('\n').find((line) => line.trim().length > 0) ?? '';
    currentCases.set(`${file} :: ${testCase.title}`, first.replace(/\/Users\/[^\s'"]+/g, '<path>').replace(/\d+/g, 'N').slice(0, 140));
  }
}

const regressions = [...currentCases.keys()].filter((key) => !baselineCases.has(key));
const baselineCount = baselineCases.size;
const currentCount = currentCases.size;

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

if (run.status !== 0 && currentCount <= baselineCount) {
  console.error('[test-debt] vitest exited non-zero outside the recorded baseline; inspect the run output above');
  process.exit(run.status ?? 1);
}

console.log('[test-debt] OK — no new failures, failure count did not grow.');
