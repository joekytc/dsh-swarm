import type { RuntimeAuthorDispositionCondition, RuntimeBudgetWindowCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';
/**
 * Validate the persisted facts of an agent-authored release condition.
 *
 * The block carries no system fact, so the proof is the block itself plus the
 * human disposition that asks for the release. The binding keeps the release
 * bound to the exact block epoch it answered.
 */
export declare function matchesPersistedAuthorDispositionCondition(task: Task, block: KanbanEvent, condition: RuntimeAuthorDispositionCondition): boolean;
/**
 * Validate the persisted facts of a budget-window release condition.
 *
 * The block is an exhausted retry or gate budget. Renewing that window is a
 * human decision, and the release opens the next finite window; the quality
 * budget and the completion gate stay untouched.
 */
export declare function matchesPersistedBudgetWindowCondition(task: Task, block: KanbanEvent, condition: RuntimeBudgetWindowCondition): boolean;
