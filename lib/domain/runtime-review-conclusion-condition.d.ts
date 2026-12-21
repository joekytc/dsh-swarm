import type { RuntimeReviewConclusionVoidCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';
/** The blocker a review conclusion raises when it asks for a controlled method revision. */
export declare const METHOD_REVISION_BLOCK_REASON: RegExp;
/**
 * Validate the persisted facts of a void review-conclusion condition.
 *
 * A method-revision blocker only holds the reviewer card while its recorded
 * conclusion still satisfies the current acceptance rules. The binding names
 * the exact block epoch the void conclusion belongs to, so a later
 * disposition cannot claim the resolution for different facts.
 */
export declare function matchesPersistedReviewConclusionCondition(task: Task, block: KanbanEvent, condition: RuntimeReviewConclusionVoidCondition): boolean;
