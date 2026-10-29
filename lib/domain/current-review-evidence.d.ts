import type { Ref, RunAssessment, RunRecord } from './execution-contract.js';
import type { BoardState } from './types.js';
/**
 * Selects the latest applicable assessment for each active automated item.
 * Historical failures remain durable, but only current execution evidence may
 * define the delivery target.
 */
export declare function selectCurrentReviewEvidence(state: BoardState, chainId: string, taskId: string, policyRef: Ref, planRef: Ref): {
    runs: readonly RunRecord[];
    assessments: readonly RunAssessment[];
} | null;
export declare function currentReviewEvidenceDigests(selected: ReturnType<typeof selectCurrentReviewEvidence>): readonly string[];
