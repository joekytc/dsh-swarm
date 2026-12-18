/**
 * Structured test-result verdicts for the V2 delivery gate.
 *
 * The approved rules (unified-rules R15-R18) require that an exit code of 0 is
 * never enough on its own: zero relevant tests, an entirely skipped suite and a
 * conflicting report are all "cannot confirm" outcomes, and plain FAIL/Error
 * text must not decide the quality conclusion by itself.
 *
 * This module reads the structured report a runner actually produced. It never
 * infers a verdict from generic failure prose, and it never promotes a missing
 * report to a pass.
 */
export type VerificationVerdictKind = 'pass' | 'fail' | 'unknown';
export interface VerificationCaseFacts {
    /** Cases the runner reported as executed and passing. */
    passed: number;
    /** Cases the runner reported as executed and failing. */
    failed: number;
    /** Cases the runner reported as skipped or todo. */
    skipped: number;
    /** Total cases the runner reported, when the report states a total. */
    total: number | null;
    /**
     * The selection the runner was asked to execute, already expanded to the
     * concrete case or file identities that the report should cover.
     */
    requested: readonly string[];
    /** Identities the report claims it executed. */
    observed: readonly string[];
}
export interface VerificationVerdict {
    kind: VerificationVerdictKind;
    /** Stable machine reason; used by the provider to pick the gate outcome. */
    code: string;
    reason: string;
    /** Actionable next step for the role that owns the gap. */
    nextAction: string;
    executed: readonly string[];
    skipped: readonly string[];
    failed: readonly string[];
    /** True when the runner report contradicts itself. */
    conflicting: boolean;
}
export interface StructuredReportFacts {
    /** Whether the runner produced a parseable structured report at all. */
    parsed: boolean;
    /** Verbatim parse failure or protocol gap, when `parsed` is false. */
    parseError: string | null;
    cases: VerificationCaseFacts | null;
}
/**
 * Parse the runner's own summary line.
 *
 * A runner that printed no summary line produced no report; that is an
 * "unknown" outcome, never a pass.
 */
export declare function hasTapEnvelope(output: string): boolean;
export declare function parseRunnerSummary(output: string): StructuredReportFacts;
/**
 * Decide the verdict for one structured verification report.
 *
 * The order matters: a contradictory report is reported as a conflict before
 * it is counted as zero tests, because a conflict needs a human/tool fix, not
 * a "the suite is empty" fix.
 */
export declare function decideVerificationVerdict(report: StructuredReportFacts): VerificationVerdict;
/**
 * Parse a runner report into structured facts.
 *
 * Only the runner's own report format is trusted here; generic FAIL/Error
 * prose is deliberately not part of the parse, so ordinary output text can
 * never decide the verdict on its own.
 */
export declare function parseStructuredReport(output: string, protocol: 'vitest-json' | 'jest-json' | 'tap' | 'junit-xml'): StructuredReportFacts;
