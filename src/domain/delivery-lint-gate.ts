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
  /** True when the runner could not be applied (missing tool, no lint scope). */
  unavailable: boolean;
  /** True only when both host output streams were collected in full. */
  outputComplete: boolean;
  /** Raw output tail for the evidence record. */
  outputTail: string;
}

export type DeliveryLintVerdict =
  | { kind: 'not-applicable'; reason: string }
  | { kind: 'fail'; reason: string; result: DeliveryLintResult };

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
 * A generic script's output cannot prove which files were checked. Until a
 * verified runner adapter supplies per-file evidence, a non-empty scope cannot
 * pass even when its exit and reported counts are zero.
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
      kind: 'fail',
      reason: 'required lint did not execute for the changed files: ' + (result.outputTail || 'lint runner unavailable'),
      result,
    };
  }
  if (!result.outputComplete) {
    return { kind: 'fail', reason: 'required lint output is incomplete', result };
  }
  if (result.exitCode !== 0) {
    return {
      kind: 'fail',
      reason: 'lint reported problems on the changed files (exit=' + String(result.exitCode) + ')',
      result,
    };
  }
  const { errors, warnings } = result;
  if ((errors !== null && errors !== 0) || (warnings !== null && warnings !== 0)) {
    return {
      kind: 'fail',
      reason: 'lint must report zero errors and zero warnings on the changed files (errors='
        + String(errors) + ', warnings=' + String(warnings) + ')',
      result,
    };
  }
  if (namesLintProblems(result.outputTail)) {
    return {
      kind: 'fail',
      reason: 'lint output reports problems on the changed files',
      result,
    };
  }
  if (errors === null || warnings === null) {
    return {
      kind: 'fail',
      reason: 'delivery-lint-coverage-unverified: the runner did not establish per-file coverage or zero errors and warnings',
      result,
    };
  }
  return {
    kind: 'fail',
    reason: 'delivery-lint-coverage-unverified: the lint runner did not provide trusted per-file coverage; a verified runner adapter is required',
    result,
  };
}

/** Whether the lint output names problems without reporting structured counts. */
export function namesLintProblems(output: string): boolean {
  return /(^|\n)\s*(error|warning|problem)\b[^\n]*[:：]/i.test(output)
    || /(^|\n)\s*\d+:\d+\s+(?:error|warning)\b/i.test(output);
}
