import { describe, expect, it } from 'vitest';
import type { GreenFailureEntry } from '../../src/domain/execution-contract.js';
import { countTrueGreenFailures, greenBudgetDecision } from '../../src/domain/contract-budget.js';

type TaskScopedEntry = GreenFailureEntry & { taskId: string };

function debit(id: string, runId: string, obligationId = 'obligation-a', taskId = 'task-a', chainId = 'chain-a'): TaskScopedEntry {
  return {
    id,
    chainId,
    obligationId,
    runId,
    taskId,
    action: 'debit',
    debitId: null,
    assessmentId: `assessment-${id}`,
    basisRefs: [`evidence-${id}`],
    correctionApprovalId: null,
  };
}

function correction(
  targetDebit: GreenFailureEntry,
  id: string,
  overrides: Partial<GreenFailureEntry> = {},
): GreenFailureEntry {
  return {
    ...targetDebit,
    id,
    action: 'void',
    debitId: targetDebit.id,
    basisRefs: [`correction-basis-${id}`],
    correctionApprovalId: null,
    ...overrides,
  };
}

describe('contract green-failure budget', () => {
  it('deduplicates one run across tasks and scopes by chain and obligation', () => {
    const entries = [
      debit('debit-1', 'run-shared', 'obligation-a', 'task-original'),
      debit('debit-2', 'run-shared', 'obligation-a', 'task-rebound'),
      debit('debit-3', 'run-next', 'obligation-a'),
      debit('debit-4', 'run-shared', 'obligation-b'),
      debit('debit-5', 'run-shared', 'obligation-a', 'task-other-chain', 'chain-b'),
    ];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(2);
    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-b')).toBe(1);
    expect(countTrueGreenFailures(entries, 'chain-b', 'obligation-a')).toBe(1);
  });

  it('continues below the limit and requires a human decision at the limit', () => {
    const entries = Array.from({ length: 5 }, (_, index) => debit(`debit-${index}`, `run-${index}`));

    expect(countTrueGreenFailures(entries.slice(0, 4), 'chain-a', 'obligation-a')).toBe(4);
    expect(greenBudgetDecision(4, 5)).toBe('continue');
    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(5);
    expect(greenBudgetDecision(5, 5)).toBe('human-decision-required');
  });

  it('voids only the exact existing debit in the same scope with evidence', () => {
    const original = debit('debit-1', 'run-1');
    const originalSnapshot = { ...original, basisRefs: [...original.basisRefs] };
    const voidEntry = correction(original, 'void-1');
    const entries: GreenFailureEntry[] = [original, voidEntry];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(0);
    expect(entries).toHaveLength(2);
    expect(original).toEqual(originalSnapshot);
    expect(original.action).toBe('debit');
    expect(voidEntry).toMatchObject({
      chainId: original.chainId,
      obligationId: original.obligationId,
      runId: original.runId,
      assessmentId: original.assessmentId,
    });
  });

  it('accepts a basis-backed deterministic correction without user approval', () => {
    const original = debit('debit-system-fix', 'run-system-fix');
    const entries: GreenFailureEntry[] = [
      original,
      correction(original, 'void-system-fix', { correctionApprovalId: null }),
    ];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(0);
  });

  it('ignores missing and cross-obligation debit targets', () => {
    const targetDebit = debit('debit-a', 'run-a');
    const otherObligationDebit = debit('debit-b', 'run-b', 'obligation-b');
    const entries: GreenFailureEntry[] = [
      targetDebit,
      otherObligationDebit,
      correction(targetDebit, 'void-missing', { debitId: 'no-such-debit' }),
      correction(otherObligationDebit, 'void-cross-obligation', { obligationId: 'obligation-a' }),
    ];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(1);
    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-b')).toBe(1);
  });

  it('does not let an unsupported correction erase a debit', () => {
    const entry = debit('debit-1', 'run-1');
    const entries: GreenFailureEntry[] = [
      entry,
      correction(entry, 'void-without-basis', { basisRefs: [] }),
    ];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(1);
  });

  it('applies a repeated valid void only once and preserves debit history', () => {
    const first = debit('debit-1', 'run-1');
    const second = debit('debit-2', 'run-2');
    const entries: GreenFailureEntry[] = [
      first,
      second,
      correction(first, 'void-1'),
      correction(first, 'void-2'),
    ];

    expect(countTrueGreenFailures(entries, 'chain-a', 'obligation-a')).toBe(1);
    expect(entries.filter((entry) => entry.action === 'debit')).toEqual([first, second]);
  });

  it('rejects invalid counts and non-positive or non-integer limits', () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => greenBudgetDecision(0, limit)).toThrow(RangeError);
    }

    for (const count of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => greenBudgetDecision(count, 5)).toThrow(RangeError);
    }
  });
});
