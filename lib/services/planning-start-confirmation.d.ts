import { type ArtifactRef, type ContractArtifactStore, type PolicyBody, type PlanningPolicyReceipt } from '../domain/execution-contract.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import type { V2AcceptanceRequestBinding } from '../domain/execution-contract-version.js';
import { type UserQuestionsLike } from './tdd-plan-confirmation.js';
export interface PlanningStartProof {
    sessionId: string;
    repoDir: string;
    checklistRef: string;
    checklistDigest: string;
    policyDigest: string;
    approvalDigest: string;
    artifactIdentity: string;
    answeredAt: number;
    worktreeMoves?: Readonly<Record<string, string>>;
    workspaceDir?: string;
}
/** A model-supplied object cannot authorize a second approval scope. */
export declare function matchesPlanningStart(proof: PlanningStartProof | undefined, binding: V2AcceptanceRequestBinding): boolean;
export declare function planningDraftSnapshot(checklist: PlanningChecklist): PlanningChecklist;
export declare function requestPlanningStart(input: {
    checklist: PlanningChecklist;
    checklistRef: string;
    sessionId: string;
    policyCandidate: PolicyBody;
    impact: unknown;
    workspaceDir?: string;
    store: ContractArtifactStore;
    userQuestions?: UserQuestionsLike;
    execution?: {
        agent?: unknown;
        signal?: AbortSignal;
    };
}): Promise<{
    ok: true;
    checklist: PlanningChecklist;
    startRef: ArtifactRef;
    receipt: PlanningPolicyReceipt;
} | {
    ok: false;
    reason: string;
    userFeedback?: string;
}>;
/** Reconstruct trusted in-memory start evidence only after immutable approval readback. */
interface PlanningStartInput {
    store: ContractArtifactStore;
    startRef: ArtifactRef;
    checklist: PlanningChecklist;
    checklistRef: string;
    sessionId: string;
}
export declare function verifyPlanningStart(input: PlanningStartInput): Promise<PlanningStartProof | null>;
/** Only successful checks issue a proof. Failure labels never contain storage errors or approval data. */
export declare function inspectPlanningStart(input: PlanningStartInput): Promise<PlanningStartProof | {
    failure: string;
}>;
export {};
