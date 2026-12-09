export interface WorktreeBindingInput {
    targetRepoDir: string;
    worktreeDir: unknown;
    signal?: AbortSignal;
}
export type WorktreeBindingResult = {
    kind: 'bound';
    workdir: string;
    commonDir: string;
} | {
    kind: 'bounce';
    reason: string;
} | {
    kind: 'alarm-skip';
    reason: string;
};
export type RegisteredWorktreeResult = {
    kind: 'registered';
    workdir: string;
    branch: string;
} | {
    kind: 'bounce';
    reason: string;
} | {
    kind: 'alarm-skip';
    reason: string;
};
/** Bind an execution directory to the declared repository, including linked worktrees. */
export declare function checkWorktreeBinding(input: WorktreeBindingInput): Promise<WorktreeBindingResult>;
/** Require a registered linked worktree of the approved repository, never its root or another branch root. */
export declare function checkRegisteredWorktree(input: WorktreeBindingInput & {
    targetBranch?: string | null;
    executionMode?: 'checkout' | 'in-repo-worktree';
    worktreeName?: string;
    signal?: AbortSignal;
}): Promise<RegisteredWorktreeResult>;
