import type { ContractIndex, GreenFailureEntry, RunRequest } from './execution-contract.js';
export declare class UnresolvedGreen extends Error {
    readonly code = "green-request-unresolved";
    readonly nextAction = "Wait for the original GREEN results or reconcile missing host facts and assessments. Do not restart or resubmit while unresolved.";
    readonly paths: string[];
    readonly evidenceRefs: string[];
    constructor(requests: RunRequest[]);
}
export declare function unresolvedGreenRequests(contracts: ContractIndex, task: {
    id: string;
    chainId: string;
}, itemId?: string): UnresolvedGreen | null;
/**
 * Count distinct run IDs in one chain and obligation from an already service-validated ledger.
 * This pure function does not authenticate run origin, assessment producer, evidence contents,
 * or the approval's provenance; those remain reducer/service responsibilities. A void only
 * suppresses an exact in-scope debit when its basis reference exists. Whether a correction
 * requires user approval is checked when the ledger event is admitted, not inferred here.
 */
export declare function countTrueGreenFailures(entries: readonly GreenFailureEntry[], chainId: string, obligationId: string): number;
/**
 * Decide whether another true GREEN failure is within budget. Counts are non-negative safe
 * integers and the configured limit is a positive safe integer; invalid inputs throw RangeError.
 */
export declare function greenBudgetDecision(count: number, limit: number): 'continue' | 'human-decision-required';
