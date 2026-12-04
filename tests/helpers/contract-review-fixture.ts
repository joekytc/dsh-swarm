import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { Ref, ReviewResult, ReviewTarget } from '../../src/domain/execution-contract.js';

export type DeliveryReviewTarget = Extract<ReviewTarget, { kind: 'delivery' }>;

export interface ContractReviewFixture {
  currentTarget: DeliveryReviewTarget;
  approvedGapIds: readonly string[];
  approvedRequirementRefs: readonly string[];
  availableEvidenceRefs: readonly string[];
  withApprovedGap(): ReviewResult;
}

/** Pure data fixture; it does not claim to produce or verify a production code snapshot. */
export function contractReviewFixture(): ContractReviewFixture {
  const policyRef: Ref = { id: 'policy-current', revision: 3, digest: canonicalDigest({ policy: 'current' }) };
  const planRef: Ref = { id: 'plan-current', revision: 5, digest: canonicalDigest({ plan: 'current' }) };
  const currentTarget: DeliveryReviewTarget = {
    kind: 'delivery',
    taskId: 'delivery-current',
    policyRef,
    planRef,
    codeDigest: canonicalDigest({ sourceSnapshot: 'fixture-only' }),
  };
  const approvedGapIds = ['gap-approved-a'];
  const approvedRequirementRefs = ['obligation-a'];
  const availableEvidenceRefs = ['evidence-run-a', 'evidence-source-a'];

  return {
    currentTarget,
    approvedGapIds,
    approvedRequirementRefs,
    availableEvidenceRefs,
    withApprovedGap: () => ({
      target: currentTarget,
      verdict: 'pass',
      acceptance: 'accepted-with-approved-gaps',
      evidenceRefs: ['evidence-run-a', 'evidence-source-a'],
      gaps: ['gap-approved-a'],
      issues: [],
    }),
  };
}
