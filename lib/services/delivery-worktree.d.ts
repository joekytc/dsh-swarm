import type { RuntimeDeliveryAnchor } from '../domain/runtime-execution.js';
export type DeliveryWorktreeFields = Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'>;
export interface PrepareDeliveryWorktreeInput {
    chainId: string;
    taskId: string;
    repoDir: string;
    storageDir: string;
    baseSha: string;
    sourceTaskId: string | null;
    existingAnchor?: RuntimeDeliveryAnchor;
    signal?: AbortSignal;
}
/** Prepare an isolated branch at the approved D baseline and reject any identity drift. */
export declare function prepareDeliveryWorktree(input: PrepareDeliveryWorktreeInput): Promise<DeliveryWorktreeFields>;
