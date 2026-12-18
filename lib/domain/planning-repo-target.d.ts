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
/** Before a checklist is read, its URL may name any direct repository in the container. */
export declare function planningRepoSlugs(workspaceDir: string): string[];
/**
 * Bind a model-supplied repository path to one repository captured by /plan:.
 * When the captured workspace is greenfield, an explicit path wins if it resolves
 * to an immediate child Git repository; the alphabetically first child is only
 * the deterministic fallback. One chain still has exactly one primary repo.
 */
export declare function resolvePlanningRepoTarget(workspaceDir: string | null, requestedPath?: string): PlanningRepoTarget;
