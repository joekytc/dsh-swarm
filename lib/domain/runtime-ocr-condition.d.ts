import type { RuntimeOcrCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';
/** Validate persisted facts without consulting the filesystem during replay. */
export declare function matchesPersistedOcrCondition(state: BoardState, task: Task, block: KanbanEvent, condition: RuntimeOcrCondition): boolean;
