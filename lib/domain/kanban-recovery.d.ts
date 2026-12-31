import type { PendingPublicationRecord } from './execution-contract.js';
import type { BoardState, Task } from './types.js';
import type { FailureFact } from './failure-fact.js';
/** Carry the exact event fact across the tool boundary without re-reading an unrelated rejection. */
export declare class CompletionRejected extends Error {
    readonly fact: FailureFact;
    constructor(message: string, fact: FailureFact);
}
/** Observation only. Never use a partial observation as permission to skip a gate. */
export declare function failureFingerprint(taskId: string, code: string, contract: unknown, blockers: readonly string[]): string | null;
export declare function stableFailureCode(value: unknown): string | null;
export interface Recovery {
    code: string;
    state: string;
    owner: string;
    nextAction: string;
    retryWhen: string;
    doNot: string;
}
export declare function writtenPublicationOf(state: BoardState, taskId: string, requestId: string): PendingPublicationRecord | null;
export declare function recoverablePublication(state: BoardState, taskId: string): PendingPublicationRecord | undefined;
/** A destination is an output, never an input binding on a first publication. */
export declare function publicationAction(state: BoardState, task: Task): string;
export declare function completionAction(code: string, fields: readonly string[]): string;
export declare function recoveryFor(tool: string, task?: Task, reason?: string, fact?: Pick<FailureFact, 'code' | 'nextAction'> & Partial<Pick<FailureFact, 'owner'>>): Recovery;
export declare function recoveryText(r: Recovery): string;
