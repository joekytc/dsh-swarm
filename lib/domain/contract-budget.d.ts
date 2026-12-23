import type { ContractIndex, GreenFailureEntry, PendingRunRecord } from './execution-contract.js';
export declare class UnresolvedGreen extends Error {
    readonly code = "green-request-unresolved";
    readonly nextAction = "Call kanban_verify for the affected items to close an interrupted request as unknown and obtain fresh evidence; do not resubmit kanban_complete until every item is satisfied.";
    readonly paths: string[];
    readonly evidenceRefs: string[];
    constructor(requests: PendingRunRecord[]);
}
export declare function unresolvedGreenRequests(contracts: ContractIndex, task: {
    id: string;
    chainId: string;
}, itemId?: string): UnresolvedGreen | null;
export declare function pendingGreenRecords(contracts: ContractIndex, task: {
    id: string;
    chainId: string;
}, itemId?: string): PendingRunRecord[];
/**
 * Count distinct run IDs in one chain and obligation from an already service-validated ledger.
 * This pure function does not authenticate run origin, assessment producer, evidence contents,
 * or the approval's provenance; those remain reducer/service responsibilities. A void only
 * suppresses an exact in-scope debit when its basis reference exists. Whether a correction
 * requires user approval is checked when the ledger event is admitted, not inferred here.
 */
export declare function countTrueGreenFailures(entries: readonly GreenFailureEntry[], chainId: string, obligationId: string): number;
/** Count true failures for one GREEN window by restricting the ledger to its bound runs.
 *  Voids remain attached to their original debit's run, even when authored by a later correction. */
export declare function countGreenWindowTrueFailures(entries: readonly GreenFailureEntry[], chainId: string, obligationId: string, windowRunIds: ReadonlySet<string>): number;
/**
 * Decide whether another true GREEN failure is within budget. Counts are non-negative safe
 * integers and the configured limit is a positive safe integer; invalid inputs throw RangeError.
 */
export declare function greenBudgetDecision(count: number, limit: number): 'continue' | 'human-decision-required';
