import type { RuntimeDeliveryAnchor } from '../domain/runtime-execution.js';
export type DeliveryWorktreeFields = Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'>;
export interface PrepareDeliveryWorktreeInput {
    chainId: string;
    taskId: string;
    repoDir: string;
    targetBranch?: string;
    executionMode?: 'checkout' | 'in-repo-worktree';
    storageDir: string;
    baseSha: string;
    sourceTaskId: string | null;
    /**
     * The checkout that holds `baseSha`.
     *
     * An initial D delivery starts from the approved repository baseline, so the
     * approved checkout is that baseline. A rework D delivery starts from the
     * completed source D commit, which lives on the source delivery branch and
     * not at the approved checkout's HEAD — so the source delivery directory is
     * the only checkout that can be at the approved base commit.
     */
    executionDirectory?: string;
    existingAnchor?: RuntimeDeliveryAnchor;
    signal?: AbortSignal;
}
/** Bind the approved checkout as this D attempt's execution directory. */
export declare function prepareDeliveryWorktree(input: PrepareDeliveryWorktreeInput): Promise<DeliveryWorktreeFields>;
