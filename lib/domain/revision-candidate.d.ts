import { type PlanBody, type PolicyBody, type Versioned } from './execution-contract.js';
export interface RevisionCandidateProposal {
    version: 1;
    planBody: PlanBody;
    policyBody?: PolicyBody;
}
export interface ResolvedRevisionCandidate {
    candidateDigest: string;
    policy: Versioned<PolicyBody>;
    plan: Versioned<PlanBody>;
}
export type RevisionCandidateResolution = {
    ok: true;
    value: ResolvedRevisionCandidate;
} | {
    ok: false;
    reason: string;
};
export declare function isRunnerOnlyPlanChange(current: PlanBody, candidate: PlanBody): boolean;
/** Only classify a complete policy/plan amendment as runner-only when every changed constraint is an explicit project recommendation. */
export declare function isRunnerOnlyAmendment(currentPolicy: Versioned<PolicyBody>, currentPlan: PlanBody, candidatePolicy: Versioned<PolicyBody>, candidatePlan: PlanBody): boolean;
/** Resolve a complete method proposal against the exact active policy and plan. */
export declare function resolveRevisionCandidateProposal(raw: unknown, currentPolicy: Versioned<PolicyBody>, currentPlan: Versioned<PlanBody>, artifactSha256?: string): RevisionCandidateResolution;
