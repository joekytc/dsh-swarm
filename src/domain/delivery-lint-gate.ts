// src/domain/delivery-lint-gate.ts
/** Task 7A delivery lint gate: zero error/warning on the files this round changed.
 *
 * The scope comes from the persisted delivery evidence, never from the model text:
 * the changed-file list is the diff base the run bound, and the lint command is
 * the one declared by the repository manifest. Generic scripts do not prove
 * whether they respect that scope; they cannot satisfy the gate.
 */

export interface DeliveryLintScope {
  /** Repo-relative paths this round changed. */
  changedFiles: readonly string[];
  /** Lint command argv, one token per element. */
  command: readonly string[];
  /** Lint runner id, for the evidence record. */
  runner: string;
}

export interface DeliveryLintResult {
  exitCode: number | null;
  /** Counted lint problems, when the runner reports structured counts. */
  errors: number | null;
  warnings: number | null;
  /** Trusted structured result for every requested repo-relative file. */
  files?: readonly { path: string; errors: number; warnings: number; ignored?: boolean; suppressed?: number }[];
  /** True when the runner could not be applied (missing tool, no lint scope). */
  unavailable: boolean;
  /** True only when both host output streams were collected in full. */
  outputComplete: boolean;
  /** Raw output tail for the evidence record. */
  outputTail: string;
}

export interface DeliveryLintFileResult {
  path: string;
  errors: number;
  warnings: number;
  ignored?: boolean;
  suppressed?: number;
}

export type DeliveryLintVerdict =
  | { kind: 'not-applicable'; reason: string }
  | { kind: 'pass'; reason: string; result: DeliveryLintResult }
  | { kind: 'fail'; code: 'not-clean' | 'coverage-unverified' | 'runner-unavailable'; reason: string; result: DeliveryLintResult };

const LINTABLE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|dart|scala|swift|c|h|cc|cpp|cs|php|rb|sh|sql|vue|svelte|css|scss)$/i;

/** Only source-like changed files can carry lint findings; docs and assets are out of scope. */
export function lintableChangedFiles(changedFiles: readonly string[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const file of changedFiles) {
    if (!file || file.split('/').includes('..')) continue;
    if (!LINTABLE_EXTENSIONS.test(file)) continue;
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
  }
  return files;
}

/** Parse lint problem counts from common runner output shapes. */
export function parseLintCounts(output: string): { errors: number | null; warnings: number | null } {
  const count = (patterns: RegExp[]): number | null => {
    const values = patterns.flatMap(pattern => [...output.matchAll(pattern)].map(match => Number(match[1])));
    return values.length ? Math.max(...values) : null;
  };
  return {
    errors: count([/\b(\d+)\s+errors?\b/gi, /\berror(?:s|Count)?["']?\s*[:=]\s*(\d+)/gi]),
    warnings: count([/\b(\d+)\s+warnings?\b/gi, /\bwarning(?:s|Count)?["']?\s*[:=]\s*(\d+)/gi]),
  };
}

/**
 * Judge one lint execution against the changed-file scope.
 *
 * Generic script output cannot prove which files were checked. A pass requires
 * a structured result that covers each requested file exactly once.
 */
export function judgeDeliveryLint(
  scope: DeliveryLintScope,
  result: DeliveryLintResult,
): DeliveryLintVerdict {
  if (!scope.changedFiles.length) {
    return { kind: 'not-applicable', reason: 'no lintable changed file in this round' };
  }
  if (result.unavailable) {
    return {
      kind: 'fail', code: 'runner-unavailable',
      reason: 'required lint did not execute for the changed files: ' + (result.outputTail || 'lint runner unavailable'),
      result,
    };
  }
  if (!result.outputComplete) {
    return {
      kind: 'fail', code: 'coverage-unverified',
      reason: 'delivery-lint-coverage-unverified: required lint output is incomplete',
      result,
    };
  }
  const expected = [...new Set(scope.changedFiles)].sort();
  const files = result.files;
  if (!files || files.length !== expected.length
    || new Set(files.map(file => file.path)).size !== files.length
    || files.some(file => !file.path || !Number.isSafeInteger(file.errors) || file.errors < 0
      || !Number.isSafeInteger(file.warnings) || file.warnings < 0
      || (file.suppressed !== undefined && (!Number.isSafeInteger(file.suppressed) || file.suppressed < 0))
      || file.ignored === true)
    || files.map(file => file.path).sort().some((path, index) => path !== expected[index])) {
    return {
      kind: 'fail',
      code: 'coverage-unverified',
      reason: 'delivery-lint-coverage-unverified: verified per-file results do not cover the trusted changed-file scope',
      result,
    };
  }
  const errors = files.reduce((total, file) => total + file.errors, 0);
  const warnings = files.reduce((total, file) => total + file.warnings, 0);
  const suppressed = files.reduce((total, file) => total + (file.suppressed ?? 0), 0);
  if (result.errors !== errors || result.warnings !== warnings) {
    return {
      kind: 'fail',
      code: 'coverage-unverified',
      reason: 'delivery-lint-coverage-unverified: aggregate counts do not match per-file results',
      result,
    };
  }
  if (namesLintProblems(result.outputTail)) {
    return {
      kind: 'fail', code: 'not-clean',
      reason: 'lint output reports problems on the changed files',
      result,
    };
  }
  if (result.exitCode !== 0 || errors !== 0 || warnings !== 0 || suppressed !== 0) {
    return {
      kind: 'fail', code: 'not-clean',
      reason: 'delivery-lint-not-clean: lint reported errors=' + errors + ', warnings=' + warnings
        + ', suppressed=' + suppressed + ', exit=' + String(result.exitCode),
      result,
    };
  }
  return { kind: 'pass', reason: 'verified per-file lint completed with zero errors and warnings', result };
}

/** Whether the lint output names problems without reporting structured counts. */
export function namesLintProblems(output: string): boolean {
  return /(^|\n)\s*(error|warning|problem)\b[^\n]*[:：]/i.test(output)
    || /(^|\n)\s*\d+:\d+\s+(?:error|warning)\b/i.test(output);
}
