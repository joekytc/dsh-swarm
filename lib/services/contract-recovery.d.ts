import type { ApprovalReceipt, PlanBody, PolicyBody, RecoveryCheckpoint, Ref, RevisionCandidateRecord, TechnicalRecoveryRecord, Versioned } from '../domain/execution-contract.js';
import type { OperationResult } from '../domain/execution-contract.js';
export interface RecoveryRequest {
    requestId: string;
    chainId: string;
    taskId: string;
    candidate: RevisionCandidateRecord;
    oldRefs: {
        policyRef: Ref;
        planRef: Ref;
    };
    codeDigest: string;
}
export interface CandidateAmendment {
    candidateDigest: string;
    policy: Versioned<PolicyBody>;
    plan: Versioned<PlanBody>;
}
export interface RecoveryActivation {
    requestId: string;
    chainId: string;
    taskId: string;
    candidateRef: Ref;
    policyRef: Ref;
    planRef: Ref;
}
export type ActivationObservation = {
    kind: 'not-claimed';
} | {
    kind: 'claimed';
    activation: RecoveryActivation;
} | {
    kind: 'unknown';
    evidenceRef: string | null;
};
export interface RecoverySnapshot {
    revision: number;
    chainId: string;
    caller: {
        chainId: string;
        taskId: string;
        role: 'd' | 'dt' | 'user';
    } | null;
    taskStatus: 'running' | 'blocked' | 'ready' | 'done';
    active: {
        policyRef: Ref;
        planRef: Ref;
    };
    codeDigest: string;
    candidates: Map<string, RevisionCandidateRecord>;
    requests: Map<string, RecoveryRequest>;
    amendments: Map<string, CandidateAmendment>;
    approvals: Map<string, ApprovalReceipt>;
    /** Approval id -> canonical digest of the exact consumed ApprovalReceipt. */
    consumedApprovals: Map<string, string>;
    checkpoints: Map<string, RecoveryCheckpoint>;
    technicalRecoveries: Map<string, TechnicalRecoveryRecord>;
    budgetCount: number;
}
export type RecoveryMutation = {
    kind: 'request';
    request: RecoveryRequest;
    checkpoint: RecoveryCheckpoint;
} | {
    kind: 'approval';
    requestId: string;
    approval: ApprovalReceipt;
    amendment: CandidateAmendment;
    checkpoint: RecoveryCheckpoint;
} | {
    kind: 'rebound';
    requestId: string;
    policyRef: Ref;
    planRef: Ref;
    checkpoint: RecoveryCheckpoint;
} | {
    kind: 'ready';
    requestId: string;
    checkpoint: RecoveryCheckpoint;
} | {
    kind: 'activated';
    requestId: string;
    checkpoint: RecoveryCheckpoint;
} | {
    kind: 'activation-failed';
    requestId: string;
    checkpoint: RecoveryCheckpoint;
};
export interface ContractRecoveryPorts {
    load(): Promise<RecoverySnapshot>;
    resolveAmendment(candidate: RevisionCandidateRecord): Promise<CandidateAmendment | null>;
    compareAndSwap(expectedRevision: number, mutation: RecoveryMutation): Promise<boolean>;
    recordTechnicalRecovery(expectedRevision: number, record: TechnicalRecoveryRecord): Promise<boolean>;
    readActivationStatus(request: RecoveryActivation): Promise<ActivationObservation>;
    /** The host adapter must use requestId as its durable activation idempotency key. */
    activate(request: RecoveryActivation, signal?: AbortSignal): Promise<RecoveryActivationResult>;
}
export type RecoveryActivationResult = {
    claimed: true;
} | {
    claimed: false;
    errorRef?: string;
    pending?: boolean;
};
type RecoveryService = {
    requestFromD(candidate: RevisionCandidateRecord): Promise<OperationResult<RecoveryCheckpoint>>;
    approveAndResume(candidateId: string, receipt: ApprovalReceipt | null, signal?: AbortSignal): Promise<OperationResult<RecoveryCheckpoint>>;
    checkpoint(candidateId: string): Promise<RecoveryCheckpoint | null>;
    recordTechnicalFailure(record: TechnicalRecoveryRecord): Promise<OperationResult<TechnicalRecoveryRecord>>;
};
export declare function createContractRecovery(ports: ContractRecoveryPorts): RecoveryService;
export {};
