import type { RuntimeChecklistRecheckCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';
/**
 * Validate the persisted facts of a checklist-recheck condition.
 *
 * A correctable-exhausted blocker carries no external probe: the only proof
 * that the condition was resolved is that the same completion preflight now
 * passes. The binding records which preflight ran and on which delivery, so a
 * later disposition cannot claim a resolution for different facts.
 */
export declare function matchesPersistedChecklistCondition(state: BoardState, task: Task, block: KanbanEvent, condition: RuntimeChecklistRecheckCondition): boolean;
