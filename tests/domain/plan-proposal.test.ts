import { describe, expect, it } from 'vitest';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { canonicalDigest, type PlanBody, type Ref, type RiskInput } from '../../src/domain/execution-contract.js';
import {
  evaluatePPlanProposal,
  type PPlanProposalFacts,
  type PPlanProposalInput,
} from '../../src/domain/plan-proposal.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
] as const;

function clearRisk(policyRef: Ref, planRef: Ref): RiskInput {
  return {
    policyRef,
    planRef,
    items: riskKeys.map(key => ({
      key, status: 'clear' as const, materialUnknown: false,
      basisRefs: [`fact-${key}`], reason: `${key} checked`,
    })),
    lowRisk: {
      goalClear: true, localized: true, noSharedImpact: true,
      verificationSufficient: true, noImportantUnknown: true,
      reason: 'Low risk is sufficient.',
    },
  };
}

function facts(overrides: Partial<PPlanProposalFacts> = {}): PPlanProposalFacts {
  return {
    policyRef: { id: 'policy-a', revision: 1, digest: 'a'.repeat(64) },
    activePlanRef: null,
    activePlanBody: null,
    activePlanProducerTaskId: null,
    priorProposalRequiresPt: false,
    reworkRequiresPt: false,
    hasPtCard: false,
    ...overrides,
  };
}

function input(overrides: Partial<PPlanProposalInput> = {}): PPlanProposalInput {
  const f = contractFixture();
  const planRef: Ref = { id: 'plan-p-task', revision: 1, digest: canonicalDigest(f.plan.body) };
  const risk = clearRisk(f.policy.ref, planRef);
  return {
    taskId: 'p-task',
    policy: f.policy,
    policyRef: f.policy.ref,
    facts: facts({ policyRef: f.policy.ref }),
    metadata: {
      execution_plan: { ...f.plan.body, policyRef: f.policy.ref },
      pt_risk: risk,
      pt_decision: { needed: false, reason: 'all clear' },
    },
    ...overrides,
  };
}

describe('P plan proposal decision', () => {
  it('returns the same proposal decision for dryRun and formal entry', () => {
    const probe = input();
    const first = evaluatePPlanProposal(probe);
    const second = evaluatePPlanProposal(probe);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.planRef).toEqual({ id: 'plan-p-task', revision: 1, digest: canonicalDigest(first.value.body) });
      expect(first.value.adoptsImmediately).toBe(true);
      expect(first.value.sourceRefs.length).toBeGreaterThan(0);
    }
  });

  it('requires PT when risk declares a hit, and the P decision must match', () => {
    const base = input();
    const policyRef = base.policyRef;
    const planRef: Ref = { id: 'plan-p-task', revision: 1, digest: canonicalDigest(base.metadata['execution_plan'] as PlanBody) };
    const risk = clearRisk(policyRef, planRef);
    risk.items = risk.items.map(item => item.key === 'security-data'
      ? { ...item, status: 'hit' as const, materialUnknown: false } : item);
    const result = evaluatePPlanProposal({
      ...base,
      metadata: {
        ...base.metadata,
        pt_risk: risk,
        pt_decision: { needed: false, reason: 'skip' },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.paths).toContain('pt_decision.needed');
      expect(result.code).toBe('p-plan-invalid');
    }
  });

  it('rejects a rework P that tries to skip the required PT re-review', () => {
    const base = input();
    const result = evaluatePPlanProposal({
      ...base,
      facts: facts({ policyRef: base.policyRef, reworkRequiresPt: true }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.paths).toContain('pt_risk.needed');
  });

  it('rejects an old proposal trying to replace the effective plan without amendment', () => {
    const base = input();
    const result = evaluatePPlanProposal({
      ...base,
      facts: facts({
        policyRef: base.policyRef,
        activePlanRef: { id: 'plan-old', revision: 1, digest: 'c'.repeat(64) },
        activePlanBody: base.metadata['execution_plan'] as PlanBody,
        activePlanProducerTaskId: 'other-task',
      }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.paths).toContain('execution_plan');
  });

  it('re-adopting the same producer and same body is a no-op', () => {
    const base = input();
    const body = base.metadata['execution_plan'] as PlanBody;
    const planRef: Ref = { id: 'plan-p-task', revision: 1, digest: canonicalDigest(body) };
    const result = evaluatePPlanProposal({
      ...base,
      facts: facts({
        policyRef: base.policyRef,
        activePlanRef: planRef,
        activePlanBody: body,
        activePlanProducerTaskId: 'p-task',
      }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.adoptsImmediately).toBe(false);
      expect(result.value.planRef).toEqual(planRef);
    }
  });

  it('evaluates risk from trusted references rather than caller-supplied versions', () => {
    const base = input();
    const planRef: Ref = { id: 'plan-p-task', revision: 1, digest: 'd'.repeat(64) };
    const risk = clearRisk({ id: 'spoof', revision: 9, digest: 'e'.repeat(64) }, { id: 'spoof', revision: 9, digest: 'e'.repeat(64) });
    const result = evaluatePPlanProposal({
      ...base,
      metadata: {
        ...base.metadata,
        pt_risk: risk,
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.paths.some(path => path.startsWith('pt_risk'))).toBe(true);
  });
});
