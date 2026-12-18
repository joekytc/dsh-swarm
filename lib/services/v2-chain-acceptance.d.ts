import { type ArtifactRef, type ContractArtifactStore } from '../domain/execution-contract.js';
import { type V2AcceptanceBinding, type V2AcceptanceRequestBinding, type V2ChainAcceptanceReceipt } from '../domain/execution-contract-version.js';
import type { V2AcceptanceJournalRecord } from '../domain/planning-journal.js';
import { type PlanningStartProof } from './planning-start-confirmation.js';
export interface V2AcceptanceJournal {
    readV2AcceptanceRequest(requestId: string): Promise<V2AcceptanceJournalRecord | null>;
    registerV2AcceptanceRequest(requestId: string, binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord>;
    recordV2AcceptanceDecision(requestId: string, receipt: V2ChainAcceptanceReceipt): Promise<V2AcceptanceJournalRecord>;
    latestV2AcceptanceRequest(binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord | null>;
    isV2AcceptanceConsumed(requestId: string): boolean;
}
export interface V2AcceptanceUserQuestions {
    ask(request: {
        agent?: unknown;
        signal?: AbortSignal;
        questions: Array<{
            id: 'v2-chain-acceptance';
            header: string;
            question: string;
            detail: string;
            options: Array<{
                label: string;
            }>;
        }>;
    }): Promise<{
        answers?: Array<{
            id: string;
            selected?: string[];
            custom?: unknown;
        }>;
    }>;
}
export type V2ChainAcceptanceResult = {
    ok: true;
    binding: V2AcceptanceBinding;
    receipt: V2ChainAcceptanceReceipt;
} | {
    ok: false;
    reason: 'service-unavailable' | 'declined' | 'invalid-answer' | 'timeout' | 'cancelled' | 'journal-unavailable' | 'journal-invalid' | 'artifact-store-unavailable' | 'artifact-store-failed' | 'start-approval-expired';
} | {
    ok: false;
    reason: 'custom';
    userFeedback: string;
};
/** Re-read and bind an acceptance artifact to the exact persisted request. */
export declare function verifyV2ChainAcceptanceArtifact(store: ContractArtifactStore | undefined, ref: unknown, binding: V2AcceptanceRequestBinding, requestId: string): Promise<{
    ok: true;
    ref: ArtifactRef;
    receipt: V2ChainAcceptanceReceipt;
} | {
    ok: false;
    reason: 'store-unavailable' | 'artifact-unavailable' | 'invalid-artifact';
}>;
/** Ask the actual main-session user, durably record the decision, then write and verify its immutable artifact. */
export declare function requestV2ChainAcceptance(input: {
    journal: V2AcceptanceJournal;
    artifactStore?: ContractArtifactStore;
    userQuestions?: V2AcceptanceUserQuestions;
    binding: V2AcceptanceRequestBinding;
    execution?: {
        agent?: unknown;
        signal?: AbortSignal;
    };
    /** Human-readable per-repository display for the approval card; never persisted in the binding or receipt. */
    repositoryDetails?: readonly string[];
    /** Issued only after an actual combined checklist/start decision is read-back verified. */
    startApproval?: PlanningStartProof;
}): Promise<V2ChainAcceptanceResult>;
