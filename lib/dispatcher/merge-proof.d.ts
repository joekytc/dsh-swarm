import { type ArtifactRef, type ContractReviewRecord } from '../domain/execution-contract.js';
import { closeoutBinding } from '../domain/contract-policy.js';
import type { BoardState } from '../domain/types.js';
interface RepoProof {
    chainId: string;
    taskId: string;
    publicationTaskId: string;
    evidenceDigest: string;
    binding: ReturnType<typeof closeoutBinding>;
}
export interface CloseoutAuditProof extends RepoProof {
    additional?: readonly RepoProof[];
}
export declare function closeoutAuditProof(state: BoardState, chainId: string): CloseoutAuditProof | null;
export declare function verifyCloseoutAuditRecovery(state: BoardState, taskId: string, readPage: (pagePath: string) => Promise<{
    path: string;
    rawMd: string;
}>, readReview: (ref: ArtifactRef) => Promise<unknown>): Promise<boolean>;
export declare function verifyCloseoutReviewArtifact(review: ContractReviewRecord, readReview: (ref: ArtifactRef) => Promise<unknown>): Promise<boolean>;
export {};
