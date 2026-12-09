export interface WorktreeActivityAgent {
    readonly id: string;
    readonly status: string;
    readonly session?: {
        header?: {
            cwd?: string;
        };
    };
}
/**
 * 只读地判断某个交付工作区当前是否仍被使用。
 * 两个信号：交付会话本身仍非 idle；或任一会话的工作目录落在该工作区内。
 * 不取消、不结束任何会话：无法证明空闲时返回 false，收尾侧据此保留工作区。
 */
export declare function verifyWorktreeHasNoLiveActivity(taskId: string, worktreeDir: string, agents: readonly WorktreeActivityAgent[]): boolean;
/**
 * 生产收尾用的工作区活动核验器：把宿主活体会话清单交给唯一判定源。
 * 清单不可读 → 无法证明空闲 → false（保持合并），不猜测放行。
 */
export declare function buildWorktreeIdleVerifier(agents: {
    list?(): readonly WorktreeActivityAgent[];
} | undefined): (task: {
    id: string;
}, worktreeDir: string) => Promise<boolean>;
