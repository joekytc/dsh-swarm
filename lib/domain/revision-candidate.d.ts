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
/** Resolve a complete method proposal against the exact active policy and plan. */
export declare function resolveRevisionCandidateProposal(raw: unknown, currentPolicy: Versioned<PolicyBody>, currentPlan: Versioned<PlanBody>, artifactSha256?: string): RevisionCandidateResolution;
