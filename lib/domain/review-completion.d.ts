import type { ArtifactRef, ContractArtifactStore, ContractReviewRecord, ContractReviewResult, OperationResult, RunRecord } from './execution-contract.js';
import type { BoardState, Handoff, Task } from './types.js';
import type { RoleDeliveryContext } from './role-contract.js';
export interface ReviewCompletionInput {
    task: Task;
    state: BoardState;
    handoff: Handoff;
    artifacts: ContractArtifactStore | null;
    resolveContext(task: Task, state: BoardState): RoleDeliveryContext | null;
    resolveTarget(state: BoardState, task: Task): unknown;
}
export interface PreparedReviewCompletion {
    review: ContractReviewResult;
    result: ArtifactRef;
    record: ContractReviewRecord;
}
/** A referenced DT recheck remains evidence only while its output is readable and intact. */
export declare function verifyReferencedRecheckOutputs(state: BoardState, reviewTaskId: string, evidenceRefs: readonly string[], artifacts: ContractArtifactStore | null): Promise<boolean>;
export declare function availableReviewReferences(state: BoardState, task: Task, context: RoleDeliveryContext, verdict: unknown): OperationResult<{
    evidenceRefs: readonly string[];
    approvedGapIds: readonly string[];
    requirementRefs: readonly string[];
}>;
export declare function validateCurrentReviewCodeState(run: RunRecord, expectedDigest: string): string[];
/**
 * Validates one DT completion against persisted contract facts and stores its immutable result.
 * Artifact persistence occurs before event admission; this function never emits events itself.
 */
export declare function prepareContractReviewCompletion(input: ReviewCompletionInput): Promise<OperationResult<PreparedReviewCompletion>>;
