export type PlanningRepoTarget = {
    kind: 'resolved';
    targetDir: string;
    repoSlug: string;
    targetType: 'git' | 'greenfield';
} | {
    kind: 'rejected';
    code: string;
    reason: string;
    expectedPath?: string;
    actualPath?: string;
};
/** Bind a model-supplied repository path to the repository (or greenfield directory) captured by /plan:. */
export declare function resolvePlanningRepoTarget(workspaceDir: string | null, requestedPath?: string): PlanningRepoTarget;
