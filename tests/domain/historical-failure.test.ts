import { describe, expect, it } from 'vitest';
import {
  decideHistoricalFailure, historicalFailureRecord,
} from '../../src/domain/historical-failure.js';

const caseA = { caseId: 'a.test.ts::works', inputDigest: 'i1', failureDetail: 'expected 1 to equal 2' };
const caseB = { caseId: 'b.test.ts::works', inputDigest: 'i1', failureDetail: 'expected 3 to equal 4' };

describe('historical baseline failure verification', () => {
  it('verifies a pre-existing failure by case identity and input', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [caseA],
    });

    expect(verdict.preExisting).toBe(true);
    expect(verdict.reproduced).toEqual(['a.test.ts::works']);
    expect(verdict.newFailures).toEqual([]);
  });

  it('keeps the original failure detail instead of rewriting it as a pass', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [caseA],
    });
    const records = historicalFailureRecord({ baselineCases: [caseA], verdict });

    expect(records).toEqual([{
      caseId: 'a.test.ts::works',
      inputDigest: 'i1',
      failureDetail: 'expected 1 to equal 2',
      status: 'historical',
    }]);
  });

  it('does not offset a regression with an equal failure count', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [caseB],
    });

    expect(verdict.preExisting).toBe(false);
    expect(verdict.newFailures).toEqual(['b.test.ts::works']);
  });

  it('does not reuse a baseline failure for a different input', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [{ ...caseA, inputDigest: 'i2' }],
    });

    expect(verdict.preExisting).toBe(false);
    expect(verdict.newFailures).toEqual(['a.test.ts::works']);
  });

  it('reports a new failure even when the baseline failures were reproduced too', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [caseA, caseB],
    });

    expect(verdict.preExisting).toBe(false);
    expect(verdict.reproduced).toEqual(['a.test.ts::works']);
    expect(verdict.newFailures).toEqual(['b.test.ts::works']);
  });

  it('does not claim a historical failure when the round reported none', () => {
    const verdict = decideHistoricalFailure({
      baselineCases: [caseA],
      currentCases: [],
    });

    expect(verdict.preExisting).toBe(false);
    expect(verdict.reproduced).toEqual([]);
  });
});

