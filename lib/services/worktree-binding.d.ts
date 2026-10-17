export interface WorktreeBindingInput {
    targetRepoDir: string;
    worktreeDir: unknown;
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
/** Bind an execution directory to the declared repository, including linked worktrees. */
export declare function checkWorktreeBinding(input: WorktreeBindingInput): Promise<WorktreeBindingResult>;
