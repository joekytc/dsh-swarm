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
    mode: 'one-shot' | 'external' | 'continuable';
    activity: 'running' | 'inactive';
} | {
    kind: 'diagnostic';
    id: string;
    reason: 'corrupt' | 'unsupported' | 'unavailable';
};
export interface RuntimeQuiescenceHost {
    agents: {
        get(id: string): RuntimeQuiescenceAgent | undefined;
        list(): RuntimeQuiescenceAgent[];
        isOwnedBy(id: string, owner: RuntimeQuiescenceAgent): boolean;
    };
    terminals: {
        list(owner: RuntimeQuiescenceAgent): RuntimeQuiescenceTerminal[];
        kill(owner: RuntimeQuiescenceAgent, id: string, reason: string): Promise<boolean>;
        hasOwnerActivity(owner: RuntimeQuiescenceAgent): boolean;
    };
    subagents: {
        waitForChildren(owner: RuntimeQuiescenceAgent): Promise<boolean>;
        listDescendants(rootSessionId: string): Promise<RuntimeQuiescenceDescendant[]>;
    };
}
export interface RuntimeHostQuiescenceOptions {
    reason: string;
    timeoutMs?: number;
    identity?: RuntimeIdentity;
}
/** Stop one live V2 task Agent and owned PTYs before any recovery round can be created. */
export declare function quiesceRuntimeAgent(sessionId: string, host: RuntimeQuiescenceHost, options: RuntimeHostQuiescenceOptions): Promise<RuntimeHostQuiescenceEvidence>;
