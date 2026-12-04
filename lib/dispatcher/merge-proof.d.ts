import { type ArtifactRef, type ContractReviewRecord } from '../domain/execution-contract.js';
import type { BoardState } from '../domain/types.js';
export interface CloseoutAuditProof {
    chainId: string;
    taskId: string;
    publicationTaskId: string;
    evidenceDigest: string;
    binding: {
        repoDir: string;
        targetBranch: string;
        featureBranch: string;
        worktreeDir: string;
        deliveryCommit: string;
        originDigest: string;
    };
}
export declare function closeoutAuditProof(state: BoardState, chainId: string): CloseoutAuditProof | null;
export declare function verifyCloseoutAuditRecovery(state: BoardState, taskId: string, readPage: (pagePath: string) => Promise<{
    path: string;
    rawMd: string;
}>, readReview: (ref: ArtifactRef) => Promise<unknown>): Promise<boolean>;
export declare function verifyCloseoutReviewArtifact(review: ContractReviewRecord, readReview: (ref: ArtifactRef) => Promise<unknown>): Promise<boolean>;
