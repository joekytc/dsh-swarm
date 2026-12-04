/**
 * Historical baseline failures.
 *
 * The approved rule is that a trusted baseline failure is verified per case
 * identity and per corresponding input, the original failure stays recorded,
 * and it is never rewritten as a pass. A failure count alone never offsets a
 * regression, and a pre-existing warning never gets this exception.
 */
export interface HistoricalFailureCase {
    /** The stable case identity the runner reported. */
    caseId: string;
    /** The input the case ran against. */
    inputDigest: string;
    /** The failure message the baseline recorded. */
    failureDetail: string;
}
export interface HistoricalFailureVerdict {
    /** True when the case is a verified pre-existing failure. */
    preExisting: boolean;
    /** The baseline cases this round reproduced. */
    reproduced: readonly string[];
    /** The failing cases of this round that the baseline does not contain. */
    newFailures: readonly string[];
    /** The reason the verdict came out this way. */
    reason: string;
}
/**
 * Decide whether the failing cases of this round are pre-existing.
 *
 * A case counts as pre-existing only when the baseline recorded the same case
 * identity against the same input. The same count with different cases, or
 * the same case against a different input, is a new failure: a count never
 * offsets a regression.
 */
export declare function decideHistoricalFailure(input: {
    baselineCases: readonly HistoricalFailureCase[];
    currentCases: readonly HistoricalFailureCase[];
}): HistoricalFailureVerdict;
/**
 * The baseline failures that still stand, keyed by case identity.
 *
 * The original failure detail stays attached: a verified historical failure is
 * never rewritten as a pass, it only keeps its own record.
 */
export declare function historicalFailureRecord(input: {
    baselineCases: readonly HistoricalFailureCase[];
    verdict: HistoricalFailureVerdict;
}): {
    caseId: string;
    inputDigest: string;
    failureDetail: string;
    status: 'historical';
}[];
