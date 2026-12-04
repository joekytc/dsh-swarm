import type { BoardState, Task } from './types.js';
/** Resolve only the completed delivery directly reviewed by this DT task. */
export declare function resolveDtDeliveryTask(state: BoardState, reviewer: Task): Task | null;
