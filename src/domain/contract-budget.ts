import type { GreenFailureEntry } from './execution-contract.js';

function hasEvidence(refs: readonly string[]): boolean {
  return Array.isArray(refs) && refs.some((ref) => typeof ref === 'string' && ref.trim().length > 0);
}

function hasValue(value: string | null): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Count distinct run IDs in one chain and obligation from an already service-validated ledger.
 * This pure function does not authenticate run origin, assessment producer, evidence contents,
 * or the approval's provenance; those remain reducer/service responsibilities. A void only
 * suppresses an exact in-scope debit when its basis reference exists. Whether a correction
 * requires user approval is checked when the ledger event is admitted, not inferred here.
 */
export function countTrueGreenFailures(
  entries: readonly GreenFailureEntry[],
  chainId: string,
  obligationId: string,
): number {
  const scoped = entries.filter((entry) =>
    entry.chainId === chainId && entry.obligationId === obligationId,
  );
  const debitById = new Map<string, GreenFailureEntry>();
  const conflictingDebitIds = new Set<string>();

  for (const entry of scoped) {
    if (entry.action !== 'debit' || !hasValue(entry.id) || !hasValue(entry.runId)) continue;
    const existing = debitById.get(entry.id);
    if (!existing) {
      debitById.set(entry.id, entry);
    } else if (existing.runId !== entry.runId) {
      conflictingDebitIds.add(entry.id);
    }
  }

  const voidedDebitIds = new Set<string>();
  for (const entry of scoped) {
    if (entry.action !== 'void'
      || !hasValue(entry.debitId)
      || !hasEvidence(entry.basisRefs)
      || conflictingDebitIds.has(entry.debitId)) continue;

    if (debitById.has(entry.debitId)) voidedDebitIds.add(entry.debitId);
  }

  const activeRunIds = new Set<string>();
  for (const [debitId, entry] of debitById) {
    if (!voidedDebitIds.has(debitId)) activeRunIds.add(entry.runId);
  }

  return activeRunIds.size;
}

/**
 * Decide whether another true GREEN failure is within budget. Counts are non-negative safe
 * integers and the configured limit is a positive safe integer; invalid inputs throw RangeError.
 */
export function greenBudgetDecision(
  count: number,
  limit: number,
): 'continue' | 'human-decision-required' {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('limit must be a positive safe integer');
  }

  return count < limit ? 'continue' : 'human-decision-required';
}
