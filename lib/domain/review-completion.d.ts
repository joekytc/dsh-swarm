import type { ArtifactRef, ContractArtifactStore, ContractReviewRecord, ContractReviewResult, OperationResult, RunRecord } from './execution-contract.js';
import { type ReviewReferenceIndex } from './delivery-contract.js';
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
/**
 * The one judgment for "is this review reference inside the current evidence index?".
 *
 * Both the read-only dryRun preflight and the formal completion path resolve
 * their references through this function, so a dryRun that passes cannot be
 * refused later for a reference outside the index (2026-12-15 plan 3.2). The
 * membership rule itself lives in validateReviewReferences; no caller may
 * re-implement it.
 */
export declare function validateReviewReferenceIndex(review: {
    evidenceRefs: unknown;
    gaps: unknown;
    issues: unknown;
}, available: ReviewReferenceIndex): OperationResult<ReviewReferenceIndex>;
/**
 * The read-only review reference check: resolve the current evidence index for
 * this review and decide whether every submitted reference is inside it.
 *
 * It performs no write: no event, no task state change, no artifact. The
 * formal completion path uses the same judgment (see
 * prepareContractReviewCompletion), so both paths agree on what
 * "available" means.
 */
export declare function checkReviewReferenceIndex(input: {
    task: Task;
    state: BoardState;
    handoff: Handoff;
    context: RoleDeliveryContext | null;
}): OperationResult<ReviewReferenceIndex>;
export declare function validateCurrentReviewCodeState(run: RunRecord, expectedDigest: string): string[];
/**
 * Validates one DT completion against persisted contract facts and stores its immutable result.
 * Artifact persistence occurs before event admission; this function never emits events itself.
 */
export declare function prepareContractReviewCompletion(input: ReviewCompletionInput): Promise<OperationResult<PreparedReviewCompletion>>;
