import { type GitRun } from './merge-git.js';
export declare const CLOSEOUT_LOCK_NAME = "dsh-swarm-closeout.lock";
export interface CloseoutLockOwner {
    pid: number;
    hostname: string;
    acquiredAt: number;
}
/**
 * 仓库级收尾锁：跨进程互斥。
 * 锁目录内写持有者身份（pid/host/时间）；只有能确认持锁进程已退出时才回收。
 * 无法判断时保持停止，不删除他人锁。
 */
export declare function acquireCloseoutLock(repoDir: string, git?: GitRun): () => void;
/**
 * 收尾目标必须是 Git 仓库根。子目录或指向外部 Git 目录的路径都不能进入收尾，
 * 否则仓库级锁会落在未获授权的仓库里。
 */
export declare function resolveApprovedRepoRoot(repoDir: string, git?: GitRun): string;
