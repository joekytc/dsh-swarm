import type { RuntimeTarget } from '../domain/runtime-execution.js';
export interface RuntimeContinueCommand {
    target: RuntimeTarget;
    expectedInterruptionId: string;
    continuationNote?: string;
}
export interface RuntimeUserInputProof extends RuntimeContinueCommand {
    sessionId: string;
    rpcId: string;
    messageId: string;
    callId: string;
    toolName: string;
}
/** Exact raw user RPC evidence bound to the following host-recorded tool call. */
export interface RuntimeUserMessageProof {
    sessionId: string;
    rpcId: string;
    messageId: string;
    callId: string;
    toolName: string;
    userSeq: number;
    callSeq: number;
    text: string;
}
/** Only a complete, explicit command in the current user RPC can authorize recovery. */
export declare function parseRuntimeContinueCommand(text: string): RuntimeContinueCommand | null;
/** Retired: role task sessions resume through the scoped `/resume` command instead. */
export declare function parseRoleRuntimeContinueCommand(_text: string): {
    continuationNote?: string;
} | null;
/** Retired: natural-language continuation is deliberately not an authority proof. */
export declare function parseRoleRuntimeNaturalContinue(_text: string): {
    continuationNote: string;
} | null;
export declare function userMessageText(message: unknown): string | null;
/**
 * Captures post-commit session events. Missing/raced events fail closed; tool
 * arguments never supply the target, interruption, or authorization text.
 */
export declare class RuntimeUserInputEvidence {
    private readonly users;
    private readonly calls;
    observe(sessionId: string, event: unknown): void;
    resolveMessage(sessionId: string, callId: string, toolName: string): RuntimeUserMessageProof | null;
    resolve(sessionId: string, callId: string, toolName: string): RuntimeUserInputProof | null;
    resolveNaturalMessage(sessionId: string, callId: string, toolName: string): RuntimeUserMessageProof | null;
    clear(sessionId: string): void;
    clearAll(): void;
}
