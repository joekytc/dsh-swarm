// src/domain/historical-failure.ts
/**
 * Historical baseline failures.
 *
 * The approved rule is that a trusted baseline failure is verified per case
 * identity and per corresponding input, the original failure stays recorded,
 * and it is never rewritten as a pass. A failure count alone never offsets a
 * regression, and a pre-existing warning never gets this exception.
 */
/**
 * Decide whether the failing cases of this round are pre-existing.
 *
 * A case counts as pre-existing only when the baseline recorded the same case
 * identity against the same input. The same count with different cases, or
 * the same case against a different input, is a new failure: a count never
 * offsets a regression.
 */
export function decideHistoricalFailure(input) {
    const baselineByKey = new Map(input.baselineCases.map((entry) => [
        `${entry.caseId}@${entry.inputDigest}`, entry,
    ]));
    const reproduced = [];
    const newFailures = [];
    for (const entry of input.currentCases) {
        const key = `${entry.caseId}@${entry.inputDigest}`;
        if (baselineByKey.has(key))
            reproduced.push(entry.caseId);
        else
            newFailures.push(entry.caseId);
    }
    if (newFailures.length > 0) {
        return {
            preExisting: false,
            reproduced,
            newFailures,
            reason: 'the round introduced failing cases the trusted baseline does not contain: '
                + newFailures.join(', '),
        };
    }
    if (reproduced.length === 0) {
        return {
            preExisting: false,
            reproduced,
            newFailures,
            reason: 'the round reported no failing case, so there is no baseline failure to reuse',
        };
    }
    return {
        preExisting: true,
        reproduced,
        newFailures,
        reason: 'every failing case of this round matches a trusted baseline failure by case identity and input',
    };
}
/**
 * The baseline failures that still stand, keyed by case identity.
 *
 * The original failure detail stays attached: a verified historical failure is
 * never rewritten as a pass, it only keeps its own record.
 */
export function historicalFailureRecord(input) {
    const byKey = new Map(input.baselineCases.map((entry) => [
        `${entry.caseId}@${entry.inputDigest}`, entry,
    ]));
    const records = [];
    for (const caseId of input.verdict.reproduced) {
        for (const entry of input.baselineCases) {
            if (entry.caseId !== caseId)
                continue;
            records.push({
                caseId: entry.caseId,
                inputDigest: entry.inputDigest,
                failureDetail: entry.failureDetail,
                status: 'historical',
            });
            break;
        }
    }
    void byKey;
    return records;
}
