import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, Task } from '../domain/types.js';
/** 合入输入：repoDir=目标仓库；branch=分支名；worktreeDir=可选的 D feature worktree。 */
export interface MergeInput {
    repoDir: string;
    targetBranch: string;
    featureBranch: string;
    greenfield: boolean;
    worktreeDir?: string;
}
export declare const MERGE_DONE_PREFIX = "[merge-done]";
export declare const MERGE_SKIP_PREFIX = "[merge-skip]";
export declare const MERGE_FAILED_PREFIX = "[merge-failed]";
export declare const MERGE_CLEANUP_FAILED_PREFIX = "[merge-cleanup-failed]";
export declare const FF_CONFLICT_PREFIX = "[ff-conflict]";
export interface GitRun {
    (args: string[], cwd: string): string;
}
/** 真实 Git 执行器：不经 shell，所有命令最多运行 60 秒。 */
export declare function realGitRun(args: string[], cwd: string): string;
/** 日志与用户评论不保留 URL userinfo、token、密码或授权头。 */
export declare function redactGitError(error: unknown): string;
/** 从 D(execute) 终态卡解析合入输入；不完整输入不能被当成免合入链。 */
export declare function resolveMergeInput(dTask: Task, state: BoardState, _fallbackRepo: string): MergeInput | null;
/** 幂等判定只信可信 [merge-done] 留痕或刚从 origin 获取的远端祖先关系。 */
export declare function isAlreadyMerged(state: BoardState, dTaskId: string, repoDir: string, targetBranch: string, featureBranch: string, git: GitRun): boolean;
/**
 * 仅在人工确认后调用。临时 worktree 合并 feature，推送 origin 并以远端祖先关系验收；
 * repo/target/feature 元数据或合并、推送、远端验收失败时保持 awaiting，不自动重试；D worktree 清理失败只留警告。
 */
export declare function runMergeGate(kanban: KanbanService, state: BoardState, dTask: Task, input: MergeInput, git?: GitRun): Promise<'merged' | 'failed' | 'skipped'>;
/** 人工 confirm-merge handler：输入有误时明确失败，绝不把解析失败当作 merge-skip。 */
export declare function mergeDAfterReview(kanban: KanbanService, chainId: string, fallbackRepo: string, executeMerge?: typeof runMergeGate): Promise<'merged' | 'failed' | 'skipped'>;
/** 启动只回报 awaiting 链；重启后仍由人类确认，不补跑历史 completed 链。 */
export declare function reconcilePendingMerges(_kanban: KanbanService, state: BoardState, _fallbackRepo: string, logFile: string): Promise<string[]>;
