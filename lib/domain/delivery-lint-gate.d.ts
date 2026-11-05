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
export type DeliveryLintVerdict = {
    kind: 'not-applicable';
    reason: string;
} | {
    kind: 'fail';
    reason: string;
    result: DeliveryLintResult;
};
/** Only source-like changed files can carry lint findings; docs and assets are out of scope. */
export declare function lintableChangedFiles(changedFiles: readonly string[]): string[];
/** Parse lint problem counts from common runner output shapes. */
export declare function parseLintCounts(output: string): {
    errors: number | null;
    warnings: number | null;
};
/**
 * Judge one lint execution against the changed-file scope.
 *
 * A generic script's output cannot prove which files were checked. Until a
 * verified runner adapter supplies per-file evidence, a non-empty scope cannot
 * pass even when its exit and reported counts are zero.
 */
export declare function judgeDeliveryLint(scope: DeliveryLintScope, result: DeliveryLintResult): DeliveryLintVerdict;
/** Whether the lint output names problems without reporting structured counts. */
export declare function namesLintProblems(output: string): boolean;
