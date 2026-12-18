import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, Task } from '../domain/types.js';
import { type GitRun } from './merge-git.js';
/** 合入输入：repoDir=目标仓库；branch=分支名；worktreeDir=可选的 D feature worktree。 */
export interface MergeInput {
    repoDir: string;
    targetBranch: string;
    mergeTarget: string | null;
    featureBranch: string;
    deliveryCommit?: string;
    originDigest?: string;
    greenfield: boolean;
    worktreeDir?: string;
}
export declare const MERGE_DONE_PREFIX = "[merge-done]";
export declare const MERGE_SKIP_PREFIX = "[merge-skip]";
export declare const MERGE_FAILED_PREFIX = "[merge-failed]";
export declare const MERGE_CLEANUP_FAILED_PREFIX = "[merge-cleanup-failed]";
export declare const FF_CONFLICT_PREFIX = "[ff-conflict]";
/** Explain marker conflicts using the approved policy, never the card body as authority. */
export declare function resolveMergeInputDetailed(dTask: Task, state: BoardState): {
    input: MergeInput;
} | {
    problem: string;
};
export declare function resolveMergeInput(dTask: Task, state: BoardState): MergeInput | null;
export type CloseoutInputsResolution = {
    kind: 'resolved';
    inputs: readonly MergeInput[];
} | {
    kind: 'rejected';
    reason: string;
};
/**
 * Ordered closeout inputs: the primary input stays on the existing resolver;
 * additional repositories are read only from T5 validated D handoff entries
 * and must match an approved binding index by index.
 */
export declare function resolveCloseoutInputs(dTask: Task, state: BoardState): CloseoutInputsResolution;
/** Close out each approved repository independently; one failure never hides the others. */
export declare function runRepoCloseouts(kanban: KanbanService, state: BoardState, dTask: Task, resolution: CloseoutInputsResolution, executeMerge: typeof runMergeGate, git?: GitRun, verifyWorktreeIdle?: (task: Task, worktreeDir: string) => Promise<boolean>): Promise<'merged' | 'failed' | 'skipped'>;
export declare function isCheckoutBoundDelivery(input: MergeInput): boolean;
/** 幂等判定只信刚从 origin 获取的远端祖先关系；本地祖先关系不算已合入。 */
export declare function isAlreadyMerged(repoDir: string, targetBranch: string, featureBranch: string, git: GitRun): boolean;
/**
 * 临时 worktree 合并 feature，推送 origin 并以远端祖先关系验收；
 * repo/target/feature 元数据或合并、推送、远端验收失败时保持 awaiting，不自动重试；D worktree 清理失败只留警告。
 */
export declare function runMergeGate(kanban: KanbanService, state: BoardState, dTask: Task, rawInput: MergeInput | Omit<MergeInput, 'mergeTarget'>, git?: GitRun, verifyWorktreeIdle?: (task: Task, worktreeDir: string) => Promise<boolean>, finalizeChain?: boolean): Promise<'merged' | 'failed' | 'skipped'>;
export declare function mergeDAfterReview(kanban: KanbanService, chainId: string, verifyWorktreeIdle: (task: Task, worktreeDir: string) => Promise<boolean>, executeMerge?: typeof runMergeGate): Promise<'merged' | 'failed' | 'skipped'>;
/** 启动时回报等待收尾的链；是否重放收尾由收尾阶段留痕决定。 */
export declare function reconcilePendingMerges(_kanban: KanbanService, state: BoardState, logFile: string): Promise<string[]>;
