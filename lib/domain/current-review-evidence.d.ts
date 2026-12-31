import { type CodeState, type Ref, type RunAssessment, type RunRecord } from './execution-contract.js';
import type { BoardState, Task } from './types.js';
import type { ContractIndex } from './execution-contract.js';
export type ReviewDeliveryTarget = Readonly<{
    commit: string;
    worktree: string;
    branch: string;
}>;
export declare function reviewOutputRestricted(item: {
    verificationType?: 'test' | 'command';
} | undefined): boolean;
export declare function reviewDeliveryCommit(metadata: Record<string, unknown> | undefined, repoIndex: number): string | null;
/** Resolve one repository's complete delivered checkout from the canonical D handoff. */
export declare function reviewDeliveryTarget(metadata: Record<string, unknown> | undefined, repoIndex: number): ReviewDeliveryTarget | null;
export declare function normalizedReviewCodeDigest(code: CodeState): string;
/** The latest persisted run in event order is a recorded fact, not a live filesystem proof. */
export declare function latestRecordedCodeDigest(state: BoardState, taskId: string): string | null;
/** Proven executions only. Never grant current GREEN credit or infer edit order from RED. */
export declare function redExecutionHistory(index: ContractIndex, chainId: string, taskId: string, policy: Ref, plan: Ref): {
    runId: string;
    itemId: string;
    plan: Readonly<{
        id: string;
        revision: number;
        digest: string;
    }>;
    policy: Readonly<{
        id: string;
        revision: number;
        digest: string;
    }>;
    sameContract: boolean;
}[];
export declare function redExecutionSummary(rows: ReturnType<typeof redExecutionHistory>): string;
export declare function latestGreenEvidence(contracts: ContractIndex, task: Task, policyRef: Ref, planRef: Ref): Map<string, {
    run: RunRecord;
    assessment?: RunAssessment;
    stale: boolean;
}>;
/**
 * Selects the latest applicable assessment for each active automated item.
 * Historical failures remain durable, but only current execution evidence may
 * define the delivery target.
 */
export declare function selectCurrentReviewEvidence(state: BoardState, chainId: string, taskId: string, policyRef: Ref, planRef: Ref): {
    runs: readonly RunRecord[];
    assessments: readonly RunAssessment[];
} | null;
/** Resolve the delivered commit while keeping every run's input evidence independent. */
export declare function currentReviewDeliveryCommit(state: BoardState, chainId: string, taskId: string, policyRef: Ref, planRef: Ref): string | null;
export declare function currentReviewEvidenceDigests(selected: ReturnType<typeof selectCurrentReviewEvidence>): readonly string[];
