import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { resolveRevisionCandidateProposal } from '../../src/domain/revision-candidate.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

describe('T08 archived revision candidate resolver', () => {
  it('derives a chained full plan from the exact candidate and reuses unchanged policy', () => {
    const { policy, plan } = contractFixture();
    const planBody = {
      ...plan.body,
      items: [{ ...plan.body.items[0]!, argv: ['test', '--', 'item-a.test.ts', '--narrow'] }],
    };
    const proposal = { version: 1 as const, planBody };
    const artifactSha256 = 'a'.repeat(64);

    const result = resolveRevisionCandidateProposal(proposal, policy, plan, artifactSha256);

    expect(result).toMatchObject({ ok: true, value: {
      candidateDigest: canonicalDigest(proposal),
      policy,
      plan: {
        body: planBody,
        previous: plan.ref,
        sourceRefs: [`artifact:${artifactSha256}`],
        ref: { id: plan.ref.id, revision: plan.ref.revision + 1, digest: canonicalDigest(planBody) },
      },
    } });
  });

  it('requires a changed policy and its plan to bind the exact next policy ref', () => {
    const { policy, plan } = contractFixture();
    const policyBody = { ...policy.body, featurePushRequired: true };
    const proposedPolicyRef = {
      id: policy.ref.id, revision: policy.ref.revision + 1, digest: canonicalDigest(policyBody),
    };
    const planBody = { ...plan.body, policyRef: proposedPolicyRef };
    const proposal = { version: 1 as const, policyBody, planBody };
    const result = resolveRevisionCandidateProposal(proposal, policy, plan, 'b'.repeat(64));

    expect(result).toMatchObject({ ok: true, value: {
      policy: { ref: proposedPolicyRef, body: policyBody, previous: policy.ref },
      plan: { body: planBody, previous: plan.ref },
    } });
  });

  it('rejects an unbound or malformed plan without deriving a next ref', () => {
    const { policy, plan } = contractFixture();
    const proposal = {
      version: 1,
      planBody: { ...plan.body, policyRef: { ...plan.body.policyRef, digest: 'f'.repeat(64) } },
    };

    expect(resolveRevisionCandidateProposal(proposal, policy, plan)).toMatchObject({ ok: false });
    expect(resolveRevisionCandidateProposal({ ...proposal, extra: true }, policy, plan)).toMatchObject({ ok: false });
  });
});
