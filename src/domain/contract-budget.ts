import type { ContractIndex, GreenFailureEntry, PendingRunRecord } from './execution-contract.js';

export class UnresolvedGreen extends Error {
  readonly code = 'green-request-unresolved';
  readonly nextAction = 'Call kanban_verify for the affected items to close an interrupted request as unknown and obtain fresh evidence; do not resubmit kanban_complete until every item is satisfied.';
  readonly paths: string[];
  readonly evidenceRefs: string[];

  constructor(requests: PendingRunRecord[]) {
    super('An unresolved GREEN request must be reconciled before another run or delivery');
    this.paths = [...new Set(requests.map(pending => pending.request.request.itemId))];
    this.evidenceRefs = requests.map(pending => `request:${pending.request.request.requestId}`);
  }
}

export function unresolvedGreenRequests(
  contracts: ContractIndex, task: { id: string; chainId: string }, itemId?: string,
): UnresolvedGreen | null {
  const pending = pendingGreenRecords(contracts, task, itemId);
  return pending.length ? new UnresolvedGreen(pending) : null;
}

export function pendingGreenRecords(
  contracts: ContractIndex, task: { id: string; chainId: string }, itemId?: string,
): PendingRunRecord[] {
  const requests = new Map<string, PendingRunRecord>();
  for (const pending of contracts.pendingRuns.values()) {
    const request = pending.request.request;
    if (request.origin === 'd-gate' && request.taskId === task.id && request.chainId === task.chainId
      && (itemId === undefined || request.itemId === itemId)) {
      requests.set(request.requestId, pending);
    }
  }
  if (!requests.size) return [];
  for (const assessment of contracts.assessments.values()) {
    if (assessment.producer !== 'system-adapter') continue;
    const run = contracts.runs.get(assessment.runId);
    if (run && run.sessionId === assessment.authorSessionId) requests.delete(run.requestId);
  }
  return [...requests.values()];
}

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

/** Count true failures for one GREEN window by restricting the ledger to its bound runs.
 *  Voids remain attached to their original debit's run, even when authored by a later correction. */
export function countGreenWindowTrueFailures(
  entries: readonly GreenFailureEntry[],
  chainId: string,
  obligationId: string,
  windowRunIds: ReadonlySet<string>,
): number {
  const debits = new Map(entries
    .filter(entry => entry.action === 'debit' && hasValue(entry.id))
    .map(entry => [entry.id, entry]));
  const scoped = entries.filter(entry => {
    if (entry.chainId !== chainId || entry.obligationId !== obligationId) return false;
    if (entry.action === 'debit') return windowRunIds.has(entry.runId);
    const debit = debits.get(entry.debitId ?? '');
    return !!debit && windowRunIds.has(debit.runId);
  });
  return countTrueGreenFailures(scoped, chainId, obligationId);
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
