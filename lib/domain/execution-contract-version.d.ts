/** Every writable chain runs the V2 execution contract; there is no second mode. */
export type V2AdmissionMode = 'closed' | 'acceptance' | 'open';
export declare const V2_ACCEPTANCE_TTL_MS: number;
export declare const V2_READINESS_MAX_AGE_MS: number;
export interface V2PolicyRef {
    id: string;
    revision: number;
    digest: string;
}
export interface V2ChecklistIdentity {
    ref: string;
    digest: string;
}
export interface V2AcceptanceRequestBinding {
    sessionId: string;
    repoDir: string;
    workspaceDir: string;
    checklistIdentity: V2ChecklistIdentity;
    requestText: string;
    policyRef: V2PolicyRef;
    policyDigest: string;
    approvalDigest: string;
    artifactIdentity: string;
}
export interface V2ChainAcceptanceReceipt {
    version: 1;
    kind: 'v2-chain-acceptance';
    requestId: string;
    binding: V2AcceptanceRequestBinding;
    decision: 'approved';
    source: 'userQuestions';
    answeredAt: number;
}
export interface V2AcceptanceBinding extends V2AcceptanceRequestBinding {
    requestId: string;
    receiptDigest: string;
    receiptRef: {
        path: string;
        sha256: string;
        mediaType: string;
        complete: boolean;
    };
    expiresAt: number;
}
export interface V2ReadinessBinding {
    policyDigest: string;
    approvalDigest: string;
    artifactIdentity: string;
    currentArtifactDigest: string;
    checkedAt: number;
    expiresAt: number;
    complete: boolean;
    missingCapabilities: readonly string[];
}
export interface V2AdmissionContext {
    mode: V2AdmissionMode;
    ownerSessionId: string;
    acceptance: V2AcceptanceBinding | null;
    readiness: V2ReadinessBinding | null;
    expectedRepoDir: string;
    expectedPolicyDigest: string;
    expectedPolicyRefDigest: string;
    expectedApprovalDigest: string;
    expectedArtifactIdentity: string;
    expectedChecklistIdentityDigest: string | null;
    expectedAcceptanceRequestId: string | null;
}
export interface V2ReadinessRequest {
    ownerSessionId: string;
    repoDir: string;
    policyDigest: string;
    approvalDigest: string;
    artifactIdentity: string;
    requestedAt: number;
}
export type V2AdmissionDecision = {
    ok: true;
    mode: Exclude<V2AdmissionMode, 'closed'>;
} | {
    ok: false;
    kind: 'technical-fault';
    code: 'execution-contract-v2-closed' | 'execution-contract-v2-acceptance-required' | 'execution-contract-v2-readiness-required';
};
/** Issue an immutable, in-memory context only after its trusted evidence source has been checked. */
export declare function createV2AdmissionContext(context: V2AdmissionContext): V2AdmissionContext;
/** Plain caller JSON cannot stand in for a route-issued admission context. */
export declare function isTrustedV2AdmissionContext(value: unknown): value is V2AdmissionContext;
/** Read paths (projection, audit) must tolerate historical chains; action paths must not. */
export declare function isV2ExecutionContract(marker: unknown): boolean;
/**
 * The single writability predicate: a chain without the V2 execution contract is
 * replayable history. Every gate that refuses a write, a dispatch or a role tool
 * asks this function instead of comparing the marker itself, so the rule cannot
 * drift between the domain, the dispatcher and the HTTP bridge.
 */
export declare function isHistoricalChain(chain: {
    executionContractVersion?: 2 | null;
} | null | undefined): boolean;
export declare function v2AcceptanceRequestId(binding: V2AcceptanceRequestBinding, previousRequestId?: string): string;
export declare function isV2AcceptanceBinding(value: unknown): value is V2AcceptanceBinding;
export declare function decideV2Admission(context: V2AdmissionContext, now?: number): V2AdmissionDecision;
