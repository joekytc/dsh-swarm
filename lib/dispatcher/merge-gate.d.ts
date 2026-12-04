import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, Task } from '../domain/types.js';
import { type GitRun } from './merge-git.js';
/** 合入输入：repoDir=目标仓库；branch=分支名；worktreeDir=可选的 D feature worktree。 */
export interface MergeInput {
    repoDir: string;
    targetBranch: string;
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
/**
 * 从 D(execute) 终态卡解析合入输入；不完整输入不能被当成免合入链。
 * V2 是唯一分支权威：目标分支只来自已批准 policy，greenfield 只来自已批准规格卡事实；
 * 规格卡字段是规划期值、D 卡正文是模型自报，都不能成为第二个来源。
 */
export declare function resolveMergeInput(dTask: Task, state: BoardState): MergeInput | null;
/** 幂等判定只信刚从 origin 获取的远端祖先关系；本地祖先关系不算已合入。 */
export declare function isAlreadyMerged(repoDir: string, targetBranch: string, featureBranch: string, git: GitRun): boolean;
/**
 * 临时 worktree 合并 feature，推送 origin 并以远端祖先关系验收；
 * repo/target/feature 元数据或合并、推送、远端验收失败时保持 awaiting，不自动重试；D worktree 清理失败只留警告。
 */
export declare function runMergeGate(kanban: KanbanService, state: BoardState, dTask: Task, input: MergeInput, git?: GitRun, verifyWorktreeIdle?: (task: Task, worktreeDir: string) => Promise<boolean>): Promise<'merged' | 'failed' | 'skipped'>;
export declare function mergeDAfterReview(kanban: KanbanService, chainId: string, executeMerge?: typeof runMergeGate, verifyWorktreeIdle?: (task: Task, worktreeDir: string) => Promise<boolean>): Promise<'merged' | 'failed' | 'skipped'>;
/** 启动时回报等待收尾的链；是否重放收尾由收尾阶段留痕决定。 */
export declare function reconcilePendingMerges(_kanban: KanbanService, state: BoardState, logFile: string): Promise<string[]>;
