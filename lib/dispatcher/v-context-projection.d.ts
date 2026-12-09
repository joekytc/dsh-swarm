import type { ArtifactRef, PlanBody, PolicyBody, Ref, Versioned } from '../domain/execution-contract.js';
import type { SpecCard } from '../domain/types.js';
import type { ContentEntry, RoleContractView } from '../domain/role-contract.js';
export type VContextCurrentRecord<T> = Pick<Versioned<T>, 'ref' | 'body' | 'sourceRefs'>;
export type VContextPlanProjection = {
    kind: 'adopted' | 'proposal';
    record: VContextCurrentRecord<PlanBody>;
} | {
    kind: 'not-required';
    reason: 'p-first-plan' | 'blocked-p-only';
};
export interface VContextPublicationProjection {
    pagePathTemplate: string | null;
    pagePath: string | null;
    step: string;
    checkpoint: string;
    checkpointEventRef: string | null;
    sourceRefs: readonly Ref[];
    receipt: ArtifactRef | null;
    acceptedReview: null | {
        reviewTaskId: string;
        targetTaskId: string;
        eventRef: string;
        policyRef: Ref;
        planRef: Ref;
        codeDigest: string;
    };
}
export interface VContextProjectionInput {
    base: Omit<RoleContractView, 'task' | 'basis' | 'references'>;
    task: readonly ContentEntry[];
    references: readonly string[];
    specCard: Pick<SpecCard, 'id' | 'status' | 'sections' | 'attachments'>;
    policy: VContextCurrentRecord<PolicyBody>;
    plan: VContextPlanProjection;
    publication?: VContextPublicationProjection;
}
export declare function projectVContext(input: VContextProjectionInput): RoleContractView;
