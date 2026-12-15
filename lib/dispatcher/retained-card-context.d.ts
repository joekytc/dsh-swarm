export interface RetainedCardContextInput {
    role: string;
    taskId: string;
    attemptKey: string;
    /** Complete, immutable production L2 facts, including runner-added evidence. */
    text: string;
}
/**
 * Register one required, agent-scoped Host runtime context and update its frozen
 * current-card snapshot. The Host's RuntimeContextProjection decides whether
 * that snapshot is still retained or must be reintroduced after compaction.
 */
export declare function registerRetainedCardContext(agent: object, input: RetainedCardContextInput): Promise<boolean>;
/** Preflight uses the derived message surface, never raw events shadowed by compaction.
 * The stream guard checks again on each frozen request, including retries. */
export declare function hasRetainedCardFacts(agent: object, input: RetainedCardContextInput): boolean;
/** Clear only the snapshot owned by the attempt that just finished. */
export declare function clearRetainedCardContext(agent: object, attemptKey: string): void;
