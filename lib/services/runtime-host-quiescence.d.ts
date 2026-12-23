import type { RuntimeHostQuiescenceEvidence, RuntimeIdentity } from '../domain/runtime-execution.js';
export type { RuntimeHostQuiescenceEvidence } from '../domain/runtime-execution.js';
export interface RuntimeQuiescenceAgent {
    readonly id: string;
    readonly status: string;
    cancel(cause: {
        kind: 'hook';
        reason: string;
    }, options?: {
        keepInbox?: boolean;
    }): void;
    whenIdle(): Promise<void>;
}
export interface RuntimeQuiescenceTerminal {
    sessionId: string;
}
export type RuntimeQuiescenceDescendant = {
    kind: 'child';
    id: string;
    mode: 'one-shot' | 'continuable';
    activity: 'running' | 'inactive';
    hasChildren: boolean;
    parentId: string;
    depth: number;
} | {
    kind: 'diagnostic';
    id: string;
    reason: 'corrupt' | 'unsupported' | 'unavailable';
};
export interface RuntimeQuiescenceHost {
    agents: {
        get(id: string): RuntimeQuiescenceAgent | undefined;
        list(): RuntimeQuiescenceAgent[];
        /** Hosts before subagents.rootOf; optional while the current API is present. */
        isOwnedBy?(id: string, owner: RuntimeQuiescenceAgent): boolean;
    };
    terminals?: {
        list(owner: RuntimeQuiescenceAgent): RuntimeQuiescenceTerminal[];
        kill(owner: RuntimeQuiescenceAgent, id: string, reason: string): Promise<boolean>;
        hasOwnerActivity(owner: RuntimeQuiescenceAgent): boolean;
    };
    jobs?: {
        list(owner: string): ReadonlyArray<{
            id: string;
            owner?: string;
            status: string;
        }>;
        kill(id: string, owner: string, reason?: string): 'requested' | 'already-finished';
        wait(id: string, timeoutMs: number, owner: string): Promise<{
            id: string;
            owner?: string;
            status: string;
        }>;
    };
    subagents: {
        drainChildren?(parent: RuntimeQuiescenceAgent, childIds: readonly string[]): Promise<void>;
        drainContinuableChildren?(parent: RuntimeQuiescenceAgent, childIds: readonly string[]): Promise<void>;
        listDescendants(rootSessionId: string): Promise<RuntimeQuiescenceDescendant[]>;
        /** Current Host API: top-level live tree root, or UNAUTHORIZED for an inaccessible candidate. */
        rootOf?(agent: RuntimeQuiescenceAgent): RuntimeQuiescenceAgent;
    };
}
export interface RuntimeHostQuiescenceOptions {
    reason: string;
    timeoutMs?: number;
    identity?: RuntimeIdentity;
    /**
     * The runtime persisted that this attempt already settled as a failure and
     * the Agent is no longer live. The Agent was stopped by the system, so its
     * terminals are no longer owned by a running Agent and cannot hold activity.
     */
    settledFailure?: boolean;
    /**
     * Durable session storage proved the session absent, so no terminal, job
     * or descendant can still be owned by it even without a live Agent object.
     */
    absentSession?: boolean;
}
/** Read-only: a job or child without a verified owner must never be stopped here. */
export declare function emptyHostHistory(sessionId: string, host: RuntimeQuiescenceHost): Promise<boolean>;
/** Verify a vanished Agent's jobs and descendant catalog before recording quiescence. */
export declare function quiesceMissingRuntimeAgent(sessionId: string, host: RuntimeQuiescenceHost, options: RuntimeHostQuiescenceOptions): Promise<RuntimeHostQuiescenceEvidence>;
/** Stop one live V2 task Agent and owned PTYs before any recovery round can be created. */
export declare function quiesceRuntimeAgent(sessionId: string, host: RuntimeQuiescenceHost, options: RuntimeHostQuiescenceOptions): Promise<RuntimeHostQuiescenceEvidence>;
