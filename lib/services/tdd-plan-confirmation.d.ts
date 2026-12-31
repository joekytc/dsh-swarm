import { type TddPlanV1 } from '../domain/tdd-plan.js';
import { type ApprovalReceipt, type ArtifactRef, type ContractArtifactStore, type PlanningPolicyReceipt, type PolicyBody, type Versioned } from '../domain/execution-contract.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { type CapabilityAction, type CapabilitySnapshot } from '../domain/capability.js';
import { type RunnerScanArtifactRecord, type TddPlanPreflightResult } from './tdd-plan-preflight.js';
import type { RuntimeUserMessageProof } from './runtime-user-input.js';
export type TddPlanConfirmationContext = {
    kind: 'checklist';
    sessionId: string;
    repoDir: string;
    evidence: string[];
} | {
    kind: 'spec-card';
    chainId: string;
    specCardId: string;
    revision: number;
};
export type TddPlanConfirmationRequest = {
    plan: TddPlanV1;
    context: TddPlanConfirmationContext;
};
export type TddPlanConfirmationResult = {
    ok: true;
    planSha256: string;
    context: TddPlanConfirmationContext;
} | {
    ok: false;
    reason: 'custom';
    userFeedback: string;
} | {
    ok: false;
    reason: 'service-unavailable' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer';
};
/** Optional capability seam mirrors dsh-user-questions' agent-scoped request and cancellation contract. */
export type UserQuestionsLike = {
    ask(req: {
        agent?: unknown;
        signal?: AbortSignal;
        questions: Array<{
            id: string;
            header: string;
            question: string;
            detail?: string;
            intent?: {
                kind: 'approval';
                approve: string;
                reject: string;
            };
            options?: Array<{
                label: string;
                description?: string;
            }>;
        }>;
    }): Promise<{
        answers: Array<{
            id: string;
            selected: string[];
            custom?: string;
        }>;
    }>;
};
export interface PlanningPolicyDeltaEntry {
    kind: 'added' | 'removed' | 'changed';
    section: string;
    item: string;
    before?: string;
    after?: string;
}
export type PlanningChecklistSupplementEntry = PlanningPolicyDeltaEntry;
export interface PlanningPolicyBaseline {
    /** Set only after planning_checklist_save readback and v2 receipt/checklist verification. */
    verified: true;
    checklistRef: string;
    checklist: PlanningChecklist;
    executionContract: {
        version: 2;
        policy: Versioned<PolicyBody>;
        approvalRef: string;
    };
    receiptId: string;
    runnerScanRef?: ArtifactRef;
    runnerScanSourceRefs?: string[];
}
/** A v1 policy receipt is trusted for PolicyBody only; it has no checklist snapshot to reuse as an approved baseline. */
export interface PlanningPolicyLegacyBaseline {
    verified: true;
    executionContract: {
        version: 2;
        policy: Versioned<PolicyBody>;
        approvalRef: string;
    };
    receiptId: string;
    sourceRefs: string[];
    runnerScan?: {
        ref: ArtifactRef;
        targetBranch: string | null;
        baselineSha: string | null;
        sourceRefs: string[];
    };
}
export interface PendingPlanningPolicyApproval {
    sessionId: string;
    requestDigest: string;
    candidateDigest: string;
    confirmationPhrase: string;
    displayText: string;
    callSeq: number;
    expiresAt: number;
    basePolicyDigest?: string;
    deltaDigest?: string;
    checklistDigest?: string;
    checklistDeltaDigest?: string;
}
/** In-memory, session-scoped continuation. Expiry fails closed and session teardown clears it. */
export declare class PlanningPolicyApprovalContinuationStore {
    private readonly pending;
    private readonly ttlMs;
    private readonly maxEntries;
    constructor(ttlMs?: number, maxEntries?: number);
    put(record: PendingPlanningPolicyApproval): void;
    get(sessionId: string, now?: number): PendingPlanningPolicyApproval | null;
    take(sessionId: string, now?: number): PendingPlanningPolicyApproval | null;
    delete(sessionId: string): void;
    clear(): void;
}
export interface PlanningPolicyApprovalRequest {
    userQuestions?: UserQuestionsLike;
    artifactStore?: ContractArtifactStore;
    /** Untrusted P/user proposal. It is validated and shown verbatim before any receipt is made. */
    policyCandidate: unknown;
    context: {
        sessionId: string;
        repoDir: string;
    };
    /** Constructed by the server from the saved checklist; never supplied inside the candidate. */
    sourceRefs: readonly string[];
    /** Optional read-back-verified RunnerScan artifact; its ref is included in the stored approval bundle. */
    runnerScanRef?: ArtifactRef;
    /** Full server-generated impact snapshot; approval fails closed if absent, incomplete, or non-JSON. */
    impact?: unknown;
    /** Trusted saved baseline and deterministic policy delta, loaded by the server from restoreRef. */
    baseline?: PlanningPolicyBaseline;
    legacyBaseline?: PlanningPolicyLegacyBaseline;
    delta?: readonly PlanningPolicyDeltaEntry[];
    candidateChecklist?: PlanningChecklist;
    checklistDelta?: readonly PlanningChecklistSupplementEntry[];
    legacyChecklistRebind?: boolean;
    /** Exact raw user message proof bound to a subsequent tool call; never model-authored approval metadata. */
    continuation?: {
        proof: RuntimeUserMessageProof;
        pendingCallSeq: number;
        confirmationPhrase: string;
        candidateDigest: string;
        checklistDigest?: string;
        checklistDeltaDigest?: string;
    };
    execution?: {
        agent?: unknown;
        signal?: AbortSignal;
        callId?: string;
    };
}
export type PlanningPolicyApprovalResult = {
    ok: true;
    policy: Versioned<PolicyBody>;
    receipt: PlanningPolicyReceipt;
    approvalRef: string;
} | {
    ok: false;
    reason: 'custom';
    userFeedback: string;
} | {
    ok: false;
    reason: 'pending';
    continuation: {
        candidateDigest: string;
        confirmationPhrase: string;
        displayText: string;
        checklistDigest?: string;
        checklistDeltaDigest?: string;
    };
} | {
    ok: false;
    reason: 'invalid-candidate';
    diagnostic: {
        paths: string[];
        nextAction: string;
    };
} | {
    ok: false;
    reason: 'invalid-impact';
    diagnostic: {
        paths: string[];
        nextAction: string;
    };
} | {
    ok: false;
    reason: 'service-unavailable' | 'artifact-store-unavailable' | 'caller-unresolved' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' | 'store-failed' | 'invalid-continuation';
};
type PlanningApprovalImpact = {
    tddPlan: TddPlanV1 | null;
    tddPreflight: TddPlanPreflightResult | null;
    runnerScanArtifact: {
        ref: ArtifactRef;
        record: RunnerScanArtifactRecord;
    } | null;
    capabilities: CapabilitySnapshot;
    capabilityActions: CapabilityAction[];
    targetBranch: string | null;
};
export declare function diffPlanningPolicies(base: PolicyBody | undefined, candidate: PolicyBody): PlanningPolicyDeltaEntry[];
export declare function diffPlanningChecklistSupplements(base: PlanningChecklist | undefined, candidate: PlanningChecklist): PlanningChecklistSupplementEntry[];
export declare function formatApprovedRepoBlock(policy: PolicyBody, checklist: PlanningChecklist | undefined): string[];
export declare function formatPlanningPolicyApprovalCard(policy: PolicyBody, request: PlanningPolicyApprovalRequest, candidateDigest: string, impact: PlanningApprovalImpact): string;
/** Races stores that have no signal parameter; an abandoned write can leave only an inert receipt artifact. */
export declare function awaitUntilAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T>;
/** Creates a planning receipt only after the injected question service returns the exact affirmative answer.
 * The approval ref is an opaque serialization of the injected store's ArtifactRef; no filesystem layout is assumed. */
export declare function requestPlanningPolicyApproval(request: PlanningPolicyApprovalRequest): Promise<PlanningPolicyApprovalResult>;
/** Reads the receipt through the injected abstraction and binds it to the exact policy, session, repository and source set. */
export declare function verifyPlanningPolicyApproval(artifactStore: ContractArtifactStore | undefined, contract: unknown, context: {
    sessionId: string;
    repoDir: string;
}, allowedSourceRefs: ReadonlySet<string>, expectedRunnerScan?: {
    ref: ArtifactRef;
    context: {
        repoDir: string;
        targetBranch?: string | null;
        baselineSha?: string | null;
    };
}, depth?: number, expectedChecklist?: PlanningChecklist): Promise<{
    ok: true;
    policy: Versioned<PolicyBody>;
    receipt: ApprovalReceipt;
    approvalVersion: 1 | 2;
    deltaDigest?: string;
    runnerScanArtifact?: {
        ref: ArtifactRef;
        record: RunnerScanArtifactRecord;
    };
} | {
    ok: true;
    policy: Versioned<PolicyBody>;
    receipt: Extract<PlanningPolicyReceipt, {
        source: 'userMessage';
    }>;
    approvalVersion: 2;
    deltaDigest: string;
    runnerScanArtifact?: {
        ref: ArtifactRef;
        record: RunnerScanArtifactRecord;
    };
} | {
    ok: false;
    reason: 'store-unavailable' | 'invalid-contract' | 'receipt-unavailable';
}>;
/** One response, scoped to this immutable candidate; no approval token is retained. */
export declare function requestTddPlanConfirmation(userQuestions: UserQuestionsLike | undefined, request: TddPlanConfirmationRequest, execution?: {
    agent?: unknown;
    signal?: AbortSignal;
}): Promise<TddPlanConfirmationResult>;
export {};
