import fs from 'node:fs';
import path from 'node:path';

export function failedCases(report, repoRoot = process.cwd()) {
  if (Array.isArray(report.failures)) return new Map(report.failures.map(key => [key, true]));
  const cases = new Map();
  for (const suite of report.testResults ?? []) {
    const file = path.relative(repoRoot, suite.name).replaceAll(path.sep, '/');
    for (const test of suite.assertionResults ?? []) {
      if (test.status === 'failed') cases.set(`${file} :: ${test.fullName ?? test.title}`, true);
    }
  }
  return cases;
}

export function compareReports(baseline, current, repoRoot = process.cwd()) {
  const previous = failedCases(baseline, repoRoot);
  const present = failedCases(current, repoRoot);
  const newFailures = [...present.keys()].filter(key => !previous.has(key));
  return { previous: previous.size, present: present.size, newFailures };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const baseline = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const current = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const result = compareReports(baseline, current);
  console.log(`baseline=${result.previous} current=${result.present} new=${result.newFailures.length}`);
  for (const failure of result.newFailures) console.error(failure);
  if (result.newFailures.length || result.present > result.previous) process.exitCode = 1;
}
