export interface GitDefaultBranchRun {
    (args: string[], cwd: string): string;
}
/** Probe origin/HEAD locally first; make one bounded read-only remote probe if the local symbolic ref is absent. */
export declare function detectDefaultBranch(repoDir: string, git?: GitDefaultBranchRun): string | null;
