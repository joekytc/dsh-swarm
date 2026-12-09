import { type ArtifactRef, type ContractArtifactStore } from '../domain/execution-contract.js';
import { type PrefetchManifest } from '../domain/prefetch-manifest.js';
export interface PlanningFactsScope {
    sessionId: string;
    generation: string;
    repoDir: string;
}
export interface PlanningPrefetchFacts {
    ok: true;
    manifest: PrefetchManifest;
    tasks: unknown[];
    partial?: boolean;
    failedTasks?: Array<{
        scope: string;
        attempts: number;
        error: string;
    }>;
    degraded?: string[];
}
/** Internal service: callers must derive scope and result from trusted runtime state. */
export declare class PlanningFactsStore {
    private readonly artifacts;
    constructor(artifacts: ContractArtifactStore);
    save(scope: PlanningFactsScope, result: PlanningPrefetchFacts): Promise<ArtifactRef>;
    load(scope: PlanningFactsScope, ref: ArtifactRef): Promise<PlanningPrefetchFacts>;
}
