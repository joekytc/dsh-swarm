import type { BoardState, Task } from './types.js';
/** A superseded delivery cannot be treated as the final reviewed delivery. */
export declare function hasDeliverySuccessor(state: BoardState, chainId: string, parent: Task): boolean;
/**
 * Select the single final D for a W3 task.
 *
 * A D rework chain leaves the root D and the rework D both terminal, so the
 * plain parent resolver returns two D parents and the publication gate refuses
 * the W3. The final D is the one that carries an accepted delivery review for
 * the current policy and plan. No accepted review, or more than one candidate,
 * fails closed instead of guessing.
 */
export declare function selectFinalDParent(state: BoardState, chainId: string, candidateDTaskIds?: readonly string[]): {
    ok: true;
    finalD: Task;
} | {
    ok: false;
    reason: string;
};
/** Replace the W3 D parents with only the accepted final D; other parents are kept. */
export declare function w3ParentsWithFinalD(state: BoardState, chainId: string, candidateDTaskIds: readonly string[]): {
    ok: true;
    parents: string[];
} | {
    ok: false;
    reason: string;
};
