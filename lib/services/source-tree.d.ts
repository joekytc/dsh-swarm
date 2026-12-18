export interface SourceTreeCheckInput {
    worktreeDir: string;
    baselineSha: string;
    commit: string;
    signal?: AbortSignal;
}
/**
 * Verify that the delivery commit descends from the approved baseline and that
 * neither committed nor uncommitted worktree changes alter source-like files.
 * Runs as a bounded asynchronous child process; callers own final revalidation.
 */
export declare function unchangedSourceTree(input: SourceTreeCheckInput): Promise<boolean>;
