export interface GitRun {
    (args: string[], cwd: string): string;
}
export interface WorktreeEntry {
    path: string;
    head?: string;
    branch?: string;
}
/** 真实 Git 执行器：不经 shell，所有命令最多运行 60 秒。 */
export declare function realGitRun(args: string[], cwd: string): string;
/** 日志与用户评论不保留 URL userinfo、token、密码或授权头。 */
export declare function redactGitError(error: unknown): string;
export declare function safeRun(git: GitRun, args: string[], cwd: string): string;
export declare function branchIsSafe(git: GitRun, branch: string, cwd: string): boolean;
export declare function worktreeEntries(output: string): WorktreeEntry[];
export declare function branchCheckedOut(git: GitRun, repoDir: string, branch: string): boolean;
export declare function remoteBranchExists(git: GitRun, repoDir: string, branch: string, remote: string): boolean;
export declare function canonical(path: string): string;
export declare function samePath(left: string, right: string): boolean;
export declare function commonGitDir(path: string, git: GitRun): string;
/** 解析 porcelain 输出中的路径与状态条目（重命名/复制条目同时给出原路径）。 */
export declare function statusPaths(status: string): string[];
/** 两个仓库相对路径是否互相覆盖（含父子目录）。 */
export declare function pathOverlaps(a: string, b: string): boolean;
