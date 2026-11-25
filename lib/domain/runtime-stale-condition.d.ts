import type { RuntimeStaleReclaimCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';
/** Validate a stale-reclaim disposition proof from persisted facts only. */
export declare function matchesPersistedStaleReclaimCondition(state: BoardState, task: Task, block: KanbanEvent, condition: RuntimeStaleReclaimCondition): boolean;
