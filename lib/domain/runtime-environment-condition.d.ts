import type { RuntimeEnvironmentContinuationCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';
export declare function matchesPersistedEnvironmentCondition(task: Task, block: KanbanEvent, condition: RuntimeEnvironmentContinuationCondition): boolean;
