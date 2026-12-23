/**
 * The shared runtime view of one task.
 *
 * The HTTP route, the main conversation and the board all read this one
 * projection, so the three surfaces can never disagree about what a card is
 * doing, why it stopped, what the role already delivered and what the user
 * can actually do next.
 *
 * The rules it encodes:
 * - an interrupted card offers "continue working"; a really blocked card
 *   offers the four dispositions;
 * - a failure never looks like a success, and a ready or starting card never
 *   claims the model already ran;
 * - a done card only shows its review relation and the rework it can trace;
 * - a historical scope shows its historical state and is never given the new
 *   protocol.
 */
import type { BoardState, Task } from '../domain/types.js';
import type { RuntimeFailureCategory, RuntimeIdentity, RuntimeTarget } from '../domain/runtime-execution.js';
export type RuntimeViewLifecycle = 'todo' | 'ready' | 'running' | 'interrupted' | 'blocked' | 'done' | 'failed' | 'archived';
export type RuntimeViewStopReason = {
    /** The machine-readable interruption code. */
    code: string;
    /** The failure category of the stop. */
    category: RuntimeFailureCategory;
    /** How sure the system is about the stop. */
    confidence: 'verified' | 'reported' | 'unknown';
    /** The human-readable detail. */
    detail: string;
    /** The evidence references of the stop. */
    evidenceRefs: readonly string[];
} | null;
export type RuntimeViewAction = {
    kind: 'continue';
    target: RuntimeTarget;
    interruptionId: string;
    noteOptional: boolean;
    /** True only when continuation grants a fresh finite quality window. */
    grantsWindow?: boolean;
} | {
    kind: 'rotate-session';
    target: RuntimeTarget;
    interruptionId: string;
    sessionId: string;
    requestId?: string;
} | {
    kind: 'disposition';
    target: RuntimeTarget;
    dispositions: readonly string[];
    reasonRequired: true;
} | {
    kind: 'comment';
    target: RuntimeTarget;
} | {
    kind: 'none';
};
export interface RuntimeView {
    chainId: string;
    taskId: string;
    /** The lifecycle of the card. */
    lifecycle: RuntimeViewLifecycle;
    /** A short activity label for the board. */
    activity: string;
    /** The current stop reason, when the card is not running. */
    stop: RuntimeViewStopReason;
    /** What the user can do with the card right now. */
    actions: readonly RuntimeViewAction[];
    /** The role's delivery state, when the card carries one. */
    delivery: {
        role: string;
        mode: string;
        delivered: boolean;
        reviewStatus: string;
    } | null;
    /** True when the chain is under the new V2 protocol. */
    v2: boolean;
    /** The live execution identity, when the card has one. */
    identity: RuntimeIdentity | null;
    /**
     * The upstream card this card waits for, when it waits for a really blocked
     * or interrupted upstream card.
     *
     * A phase that waits for a blocked upstream does not become blocked itself:
     * the chain keeps its own state and no extra phase card is created. The view
     * only derives the upstream card, so the user sees the real obstacle and the
     * single place where it can be disposed.
     */
    waitingFor: RuntimeUpstreamWait | null;
}
export interface RuntimeUpstreamWait {
    /** The blocked upstream card. */
    taskId: string;
    /** Its lifecycle. */
    lifecycle: RuntimeViewLifecycle;
    /** Its real stop reason, when it has one. */
    stop: RuntimeViewStopReason;
}
/**
 * Build the shared runtime view of one task.
 *
 * A chain that never adopted the V2 protocol keeps its historical state: the
 * view reports the historical lifecycle and offers no new-protocol action.
 */
export declare function buildRuntimeView(state: BoardState, task: Task): RuntimeView;
