import type { RuntimeReviewConclusionVoidCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';
/** The blocker a review conclusion raises when it asks for a controlled method revision. */
export declare const METHOD_REVISION_BLOCK_REASON: RegExp;
/**
 * Legacy completion failures that were misclassified as a review-conclusion
 * blocker. Only this exact text is recoverable through the void-review path;
 * near matches and new completion failures stay fail-closed.
 */
export declare const LEGACY_REVIEW_CONCLUSION_BLOCK_REASON = "contract-v2 active references or GREEN evidence changed before completed";
export declare function isReviewConclusionVoidBlockReason(reason: string): boolean;
export declare function isTerminalReviewKind(kind: string): boolean;
/**
 * Validate the persisted facts of a void review-conclusion condition.
 *
 * A method-revision blocker only holds the reviewer card while its recorded
 * conclusion still satisfies the current acceptance rules. The binding names
 * the exact block epoch the void conclusion belongs to, so a later
 * disposition cannot claim the resolution for different facts.
 */
export declare function matchesPersistedReviewConclusionCondition(task: Task, block: KanbanEvent, condition: RuntimeReviewConclusionVoidCondition): boolean;
export declare function currentReviewEvents(events: readonly KanbanEvent[], chainId: string, taskId: string): readonly KanbanEvent[];
