import { type PlanBody, type PolicyBody, type Ref, type Versioned } from './execution-contract.js';
export interface PPlanProposalFacts {
    policyRef: Ref;
    activePlanRef: Ref | null;
    activePlanBody: PlanBody | null;
    activePlanProducerTaskId: string | null;
    priorProposalRequiresPt: boolean;
    reworkRequiresPt: boolean;
    hasPtCard: boolean;
}
export interface PPlanProposalInput {
    taskId: string;
    policy: Versioned<PolicyBody>;
    policyRef: Ref;
    facts: PPlanProposalFacts;
    metadata: Record<string, unknown>;
}
export interface PPlanProposalDecision {
    body: PlanBody;
    planRef: Ref;
    sourceRefs: string[];
    ptNeeded: boolean;
    adoptsImmediately: boolean;
    unchangedAdoption: boolean;
}
export interface PPlanProposalIssue {
    path: string;
    message: string;
}
export type PPlanProposalResult = {
    ok: true;
    value: PPlanProposalDecision;
} | {
    ok: false;
    kind: 'correctable' | 'needs-evidence';
    code: 'p-plan-invalid';
    paths: string[];
    issues: PPlanProposalIssue[];
    nextAction: string;
};
/**
 * Single pure decision for a P plan proposal. Dry-run preflight and the formal
 * receiver both consume this result; neither re-derives plan validity, risk
 * evaluation, or the rework re-review restriction.
 */
export declare function evaluatePPlanProposal(input: PPlanProposalInput): PPlanProposalResult;
