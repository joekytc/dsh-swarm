import type { BoardState, Task } from './types.js';
/** Resolve only the completed delivery directly reviewed by this DT task. */
export declare function resolveDtDeliveryTask(state: BoardState, reviewer: Task): Task | null;
/** DT reviews every repository anchored by its completed delivery. The session
 *  cwd remains the chain workspace; these paths are the protected review roots. */
export declare function resolveDtReviewRepoRoots(state: BoardState, reviewer: Task, fallback: string | readonly string[]): readonly string[];
