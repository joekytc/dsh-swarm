import { type ArtifactRef, type ContractArtifactStore } from './execution-contract.js';
import { type PrefetchManifest } from './prefetch-manifest.js';
import type { PlanningFactsScope } from './planning-journal.js';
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
export declare function validPlanningFactsResult(raw: unknown, scope: PlanningFactsScope): raw is PlanningPrefetchFacts;
export declare function readPlanningFactsArtifact(store: ContractArtifactStore, scope: PlanningFactsScope, ref: ArtifactRef): Promise<PlanningPrefetchFacts>;
