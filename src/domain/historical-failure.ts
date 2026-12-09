// src/domain/historical-failure.ts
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
export function decideHistoricalFailure(input: {
  baselineCases: readonly HistoricalFailureCase[];
  currentCases: readonly HistoricalFailureCase[];
}): HistoricalFailureVerdict {
  const baselineByKey = new Map(input.baselineCases.map((entry) => [
    `${entry.caseId}@${entry.inputDigest}`, entry,
  ]));
  const reproduced: string[] = [];
  const newFailures: string[] = [];
  for (const entry of input.currentCases) {
    const key = `${entry.caseId}@${entry.inputDigest}`;
    if (baselineByKey.has(key)) reproduced.push(entry.caseId);
    else newFailures.push(entry.caseId);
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
export function historicalFailureRecord(input: {
  baselineCases: readonly HistoricalFailureCase[];
  verdict: HistoricalFailureVerdict;
}): { caseId: string; inputDigest: string; failureDetail: string; status: 'historical' }[] {
  const byKey = new Map(input.baselineCases.map((entry) => [
    `${entry.caseId}@${entry.inputDigest}`, entry,
  ]));
  const records: { caseId: string; inputDigest: string; failureDetail: string; status: 'historical' }[] = [];
  for (const caseId of input.verdict.reproduced) {
    for (const entry of input.baselineCases) {
      if (entry.caseId !== caseId) continue;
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

