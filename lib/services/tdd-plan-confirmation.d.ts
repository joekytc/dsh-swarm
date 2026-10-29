import { type TddPlanV1 } from '../domain/tdd-plan.js';
import { type ApprovalReceipt, type ArtifactRef, type ContractArtifactStore, type PolicyBody, type Versioned } from '../domain/execution-contract.js';
import { type RunnerScanArtifactRecord } from './tdd-plan-preflight.js';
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
    /** Impact facts shown with the exact candidate; they do not change the candidate digest. */
    impact?: unknown;
    execution?: {
        agent?: unknown;
        signal?: AbortSignal;
    };
}
export type PlanningPolicyApprovalResult = {
    ok: true;
    policy: Versioned<PolicyBody>;
    receipt: ApprovalReceipt;
    approvalRef: string;
} | {
    ok: false;
    reason: 'service-unavailable' | 'artifact-store-unavailable' | 'caller-unresolved' | 'invalid-candidate' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' | 'store-failed';
};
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
}): Promise<{
    ok: true;
    policy: Versioned<PolicyBody>;
    receipt: ApprovalReceipt;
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
