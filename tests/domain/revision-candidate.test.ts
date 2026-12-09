import { describe, expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { isRunnerOnlyAmendment, resolveRevisionCandidateProposal } from '../../src/domain/revision-candidate.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

describe('T08 archived revision candidate resolver', () => {
  it('classifies only explicit project-recommendation runner changes as runner-only', () => {
    const { policy, plan } = contractFixture();
    const policyBody = {
      ...policy.body,
      runnerConstraints: ['Existing test script is a project recommendation'],
      runnerConstraintKinds: ['project-recommendation' as const],
    };
    const projectPolicy = {
      ...policy,
      ref: { ...policy.ref, digest: canonicalDigest(policyBody) },
      body: policyBody,
    };
    const planBody = {
      ...plan.body,
      policyRef: projectPolicy.ref,
      items: [{ ...plan.body.items[0]!, runner: 'vitest', argv: ['vitest', 'run', 'item-a.test.ts'] }],
    };
    const projectPlan = { ...plan, body: planBody, ref: { ...plan.ref, digest: canonicalDigest(planBody) } };
    const candidatePolicyBody = { ...policyBody, runnerConstraints: ['Updated existing test script recommendation'] };
    const candidatePolicy = {
      ...projectPolicy,
      ref: { ...projectPolicy.ref, revision: projectPolicy.ref.revision + 1, digest: canonicalDigest(candidatePolicyBody) },
      previous: projectPolicy.ref,
      body: candidatePolicyBody,
    };
    const candidatePlanBody = { ...planBody, policyRef: candidatePolicy.ref };
    const candidatePlan = { ...projectPlan, body: candidatePlanBody, ref: { ...projectPlan.ref, digest: canonicalDigest(candidatePlanBody) } };
    expect(isRunnerOnlyAmendment(projectPolicy, planBody, candidatePolicy, candidatePlanBody)).toBe(true);

    const userPolicyBody = {
      ...policyBody, runnerConstraintKinds: ['user-requirement' as const],
    };
    const userPolicy = { ...projectPolicy, body: userPolicyBody, ref: { ...projectPolicy.ref, digest: canonicalDigest(userPolicyBody) } };
    const userPlanBody = { ...planBody, policyRef: userPolicy.ref };
    expect(isRunnerOnlyAmendment(projectPolicy, planBody, userPolicy, userPlanBody)).toBe(false);
    expect(isRunnerOnlyAmendment(policy, plan.body, projectPolicy, planBody)).toBe(false);
  });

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

  it('accepts a verification evidence type correction without treating it as runner-only', () => {
    const { policy, plan } = contractFixture();
    const planBody = {
      ...plan.body,
      items: [{ ...plan.body.items[0]!, verificationType: 'command' as const }],
    };
    const proposal = { version: 1 as const, planBody };

    const result = resolveRevisionCandidateProposal(proposal, policy, plan);

    expect(result).toMatchObject({ ok: true, value: {
      plan: { body: planBody, ref: { revision: plan.ref.revision + 1 } },
    } });
    if (!result.ok) return;
    expect(isRunnerOnlyAmendment(policy, plan.body, result.value.policy, result.value.plan.body)).toBe(false);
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
