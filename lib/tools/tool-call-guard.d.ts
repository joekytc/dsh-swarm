import { type ToolDefinition } from '@deepseek-ai/dsh-tools';
export interface ToolCallLimitOutcome {
    blocked: boolean;
    message: string;
}
export interface ToolCallGuardOptions {
    /** New V2 executions are counted by the persisted runtime round at tools/execute. */
    runtimeManaged?: boolean;
    /** Blocks a still-running bound task after a call limit is exceeded. */
    taskId?: string;
    /** Reads the durable task recovery epoch so unblock resets budgets even while the session is idle. */
    getTaskUnblockSeq?: () => Promise<number>;
    onLimit?: (reason: string) => Promise<ToolCallLimitOutcome>;
}
export declare function toolArgsDigest(args: unknown): string;
export declare function clearToolCallSession(sessionId: string): void;
/** Wrap a dsh-swarm-owned definition so all execution paths share session-local limits. */
export declare function guardToolDefinition(definition: ToolDefinition, options?: ToolCallGuardOptions): ToolDefinition;
