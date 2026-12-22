import type { RuntimeDeliveryAnchor, RuntimeDeliveryAnchorInput } from '../domain/runtime-execution.js';
export type DeliveryWorktreeFields = Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'>;
/** Stable digest of the untracked files present when the delivery anchor was first bound. */
export declare function deliveryAnchorInitialDigest(files: readonly RuntimeDeliveryAnchorInput[]): string;
/** Return the recorded untracked files that are byte-for-byte unchanged now. */
export declare function unmodifiedInitialDeliveryFiles(files: readonly RuntimeDeliveryAnchorInput[] | undefined, currentHashes: ReadonlyMap<string, string>): string[];
export interface ReworkDeliverySource {
    /** The system-recorded source delivery directory. */
    directory: string;
    /** The source delivery branch, as reported by the source D handoff. */
    branch: string;
    /** The source D delivery commit, which is the rework base commit. */
    commit: string;
}
/**
 * Resolve the source delivery facts of a rework D attempt.
 *
 * The source anchor records the source delivery directory; the source handoff
 * records the delivered commit and branch. The anchor's own `baseSha` is the
 * source baseline, not the delivered commit, so the two are never compared for
 * equality. The model-reported `worktree_dir` may only confirm the recorded
 * directory.
 */
export declare function resolveReworkDeliverySource(input: {
    anchor?: Pick<RuntimeDeliveryAnchor, 'worktreeDir' | 'baseSha'> | undefined;
    handoffMetadata?: Record<string, unknown> | undefined;
}): ReworkDeliverySource;
export interface PrepareDeliveryWorktreeInput {
    chainId: string;
    taskId: string;
    repoDir: string;
    targetBranch?: string;
    executionMode?: 'checkout' | 'in-repo-worktree';
    storageDir: string;
    /**
     * The chain workspace directory (the main agent workspace the chain was
     * started from). Every delivery execution directory — the approved checkout,
     * a linked worktree, or a rework's source delivery directory — must stay
     * inside it.
     */
    chainWorkspaceDir: string;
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
