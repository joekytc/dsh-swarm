import { describe, expect, it } from 'vitest';
import * as roleContract from '../../src/domain/role-contract.js';
import type {
  RoleDeliveryContext,
  V2ReceivingRole,
} from '../../src/domain/role-contract.js';
import type { Ref, VerificationItem } from '../../src/domain/execution-contract.js';

type Assert<T extends true> = T;
type _PIsV2ReceivingRole = Assert<'p' extends V2ReceivingRole ? true : false>;

type PDeliveryValidator = (payload: unknown, context: RoleDeliveryContext) => string[];
const validateP = (roleContract as typeof roleContract & {
  validatePDeliveryAgainstDescriptor?: PDeliveryValidator;
}).validatePDeliveryAgainstDescriptor;

const policyRef: Ref = { id: 'policy-current', revision: 2, digest: 'a'.repeat(64) };
const otherPolicyRef: Ref = { id: 'policy-stale', revision: 1, digest: 'b'.repeat(64) };
const riskKeys = [
  'security-data',
  'shared-contract',
  'state-concurrency',
  'runtime-impact',
  'unit-coupling',
  'verification',
] as const;

function planItem(overrides: Partial<VerificationItem> = {}): VerificationItem {
  return {
    id: 'item-a',
    obligationIds: ['obligation-a'],
    targetIds: ['target-a'],
    method: 'automated',
    layer: 'unit',
    runner: 'vitest',
    argv: ['npm', 'test', '--', 'tests/a.test.ts'],
    cwd: '.',
    sourceRefs: ['source:item-a'],
    selection: { kind: 'files', values: ['tests/a.test.ts'] },
    expectedAssertions: ['rejects the invalid delivery'],
    evidenceRequirements: ['RED run', 'GREEN run', 'complete output'],
    gapId: null,
    ...overrides,
  };
}

function riskItems() {
  return riskKeys.map(key => ({
    key,
    status: 'clear' as const,
    materialUnknown: false,
    basisRefs: [`basis:${key}`],
    reason: `${key} was checked against the approved scope`,
  }));
}

function pDelivery(input: {
  item?: VerificationItem;
  includePolicyRef?: Ref;
  omitRisk?: boolean;
  risk?: Record<string, unknown>;
  decision?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  const item = input.item ?? planItem();
  return {
    artifacts_path: '/workspace/openspec/changes/change-a',
    checklist_contract: {
      checklistContractVersion: 1,
      artifactsPath: '/workspace/openspec/changes/change-a',
      tasksPath: '/workspace/openspec/changes/change-a/tasks.md',
    },
    execution_plan: {
      ...(input.includePolicyRef ? { policyRef: input.includePolicyRef } : {}),
      items: [item],
      constraintEvidence: [],
      artifactRefs: [],
      bootstrap: [],
      dependencies: [],
    },
    ...(!input.omitRisk ? {
      pt_risk: input.risk ?? {
        items: riskItems(),
        lowRisk: {
          goalClear: true,
          localized: true,
          noSharedImpact: true,
          verificationSufficient: true,
          noImportantUnknown: true,
          reason: 'All six explicit risks are clear and the plan is local.',
        },
      },
    } : {}),
    pt_decision: input.decision ?? {
      needed: false,
      reason: 'All six risks are clear and every low-risk condition holds.',
    },
  };
}

describe('P descriptor-bound receiver', () => {
  it('exposes the typed shared receiver and validates a complete P delivery', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    expect(validateP).toBeTypeOf('function');
    if (!validateP) return;

    const descriptor = roleContract.describeRoleDelivery('p', context);
    expect(descriptor.ruleIds).toContain('plan-coverage');
    expect(validateP(pDelivery(), context)).toEqual([]);
    expect(roleContract.validateV2RoleDelivery('p', pDelivery(), context)).toEqual([]);
  });

  it('rejects a missing P section with its concrete schema path', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    const errors = roleContract.validateV2RoleDelivery('p', pDelivery({ omitRisk: true }), context);
    expect(errors).toContain('delivery.pt_risk is required');
  });

  it('requires exactly the six explicit risk categories', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    const risk = {
      items: riskItems().slice(0, 5),
      lowRisk: {
        goalClear: true,
        localized: true,
        noSharedImpact: true,
        verificationSufficient: true,
        noImportantUnknown: true,
        reason: 'Five categories were checked.',
      },
    };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({ risk }), context))
      .toContain('delivery.pt_risk.items must contain each of six risk categories exactly once');
  });

  it('requires PT when a risk is hit or materially unknown and requires a reason', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    const hitRisk = riskItems().map(item => item.key === 'shared-contract'
      ? { ...item, status: 'hit', reason: 'A shared contract changes.' }
      : item);
    const risk = {
      items: hitRisk,
      lowRisk: {
        goalClear: true,
        localized: false,
        noSharedImpact: false,
        verificationSufficient: true,
        noImportantUnknown: true,
        reason: 'The shared contract changes.',
      },
    };
    const inconsistent = roleContract.validateV2RoleDelivery('p', pDelivery({
      risk,
      decision: { needed: false, reason: 'Skip PT.' },
    }), context);
    expect(inconsistent).toContain('delivery.pt_decision.needed is inconsistent with the declared pt_risk');

    const missingReason = roleContract.validateV2RoleDelivery('p', pDelivery({
      risk,
      decision: { needed: true, reason: '   ' },
    }), context);
    expect(missingReason).toContain('delivery.pt_decision.reason is required when PT review is needed');
  });

  it('requires a nonblank reason when PT is skipped', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      decision: { needed: false, reason: '   ' },
    }), context)).toContain('delivery.pt_decision.reason is required when PT review is skipped');
  });

  it('returns every independent P field error in one validation pass', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    const invalid = pDelivery({
      risk: {
        items: riskItems().slice(0, 5),
        lowRisk: {
          goalClear: true,
          localized: true,
          noSharedImpact: true,
          verificationSufficient: true,
          noImportantUnknown: true,
          reason: '',
        },
      },
      decision: { needed: false, reason: '' },
    }) as Record<string, unknown>;
    const executionPlan = invalid['execution_plan'] as Record<string, unknown>;
    executionPlan['bootstrap'] = {};
    const errors = roleContract.validateV2RoleDelivery('p', invalid, context);
    expect(errors).toEqual(expect.arrayContaining([
      'delivery.execution_plan.bootstrap must be an array',
      'delivery.pt_risk.items must contain each of six risk categories exactly once',
      'delivery.pt_risk.lowRisk.reason is too short',
      'delivery.pt_decision.reason is required when PT review is skipped',
    ]));
  });

  it('requires PT=false when all five low-risk conditions are true and no risk triggers', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      decision: { needed: true, reason: 'PT requested despite a clear low-risk declaration.' },
    }), context)).toContain('delivery.pt_decision.needed is inconsistent with the declared pt_risk');
  });

  it('requires PT when a material unknown is declared', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    const risk = {
      items: riskItems().map(item => item.key === 'runtime-impact'
        ? { ...item, status: 'unknown' as const, materialUnknown: true }
        : item),
      lowRisk: {
        goalClear: true,
        localized: true,
        noSharedImpact: true,
        verificationSufficient: true,
        noImportantUnknown: false,
        reason: 'Runtime behavior is not yet known.',
      },
    };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      risk,
      decision: { needed: true, reason: 'Runtime behavior is a material unknown.' },
    }), context)).toEqual([]);
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      risk,
      decision: { needed: false, reason: 'Skip PT.' },
    }), context)).toContain('delivery.pt_decision.needed is inconsistent with the declared pt_risk');
  });

  it('compares a supplied plan policyRef with the trusted context and permits system injection', () => {
    const context = {
      phase: 'p' as const,
      items: [],
      featurePushRequired: false,
      currentPolicy: { ref: policyRef, approvedGapIds: [] },
    };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({ includePolicyRef: policyRef }), context))
      .toEqual([]);
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({ includePolicyRef: otherPolicyRef }), context))
      .toContain('execution_plan.policyRef does not match the current policy');
    expect(roleContract.validateV2RoleDelivery('p', pDelivery(), context))
      .toEqual([]);
  });

  it('applies plan coverage to every current item and compares obligations and targets item by item', () => {
    const current = planItem();
    const context = {
      phase: 'p' as const,
      items: [current],
      featurePushRequired: false,
      currentPolicy: { ref: policyRef, approvedGapIds: [] },
    };
    const matching = planItem({
      obligationIds: ['obligation-a'],
      targetIds: ['target-a'],
    });
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      item: matching,
      includePolicyRef: policyRef,
    }), context)).toEqual([]);

    const changed = planItem({
      obligationIds: ['obligation-other'],
      targetIds: ['target-other'],
    });
    const errors = roleContract.validateV2RoleDelivery('p', pDelivery({
      item: changed,
      includePolicyRef: policyRef,
    }), context);
    expect(errors).toContain('execution_plan.items[0].obligationIds does not match current plan item item-a');
    expect(errors).toContain('execution_plan.items[0].targetIds does not match current plan item item-a');

    const second = planItem({ id: 'item-b', obligationIds: ['obligation-b'], targetIds: ['target-b'] });
    const missing = roleContract.validateV2RoleDelivery('p', pDelivery({
      item: matching,
      includePolicyRef: policyRef,
    }), { ...context, items: [current, second] });
    expect(missing).toContain('execution_plan missing current plan item item-b');
  });

  it('rejects an item whose id is not bound by the current P plan context', () => {
    const current = planItem();
    const context = {
      phase: 'p' as const,
      items: [current],
      featurePushRequired: false,
      currentPolicy: { ref: policyRef, approvedGapIds: [] },
    };
    const unbound = planItem({ id: 'item-unbound' });
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      item: unbound,
      includePolicyRef: policyRef,
    }), context)).toContain('execution_plan.items contains unbound item item-unbound');
  });

  it('requires an automated item to declare executable RED semantics', () => {
    const withoutRedDeclaration = planItem({ expectedAssertions: [], evidenceRequirements: [] });
    const context = {
      phase: 'p' as const,
      items: [withoutRedDeclaration],
      featurePushRequired: false,
    };
    const errors = roleContract.validateV2RoleDelivery('p', pDelivery({ item: withoutRedDeclaration }), context);
    expect(errors).toContain('execution_plan.items[0].expectedAssertions must declare automated RED semantics');
    expect(errors).toContain('execution_plan.items[0].evidenceRequirements must declare automated RED semantics');
  });

  it('accepts an approved gap only when the context carries the same approved gap', () => {
    const gapItem = planItem({
      id: 'gap-item',
      obligationIds: ['gap-obligation'],
      targetIds: ['gap-target'],
      method: 'approved-gap',
      runner: null,
      argv: [],
      gapId: 'approved-gap-a',
    });
    const base = {
      phase: 'p' as const,
      items: [gapItem],
      featurePushRequired: false,
      currentPolicy: { ref: policyRef, approvedGapIds: [] },
    };
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      item: gapItem,
      includePolicyRef: policyRef,
    }), { ...base, currentPolicy: { ref: policyRef, approvedGapIds: ['approved-gap-a'] } })).toEqual([]);
    expect(roleContract.validateV2RoleDelivery('p', pDelivery({
      item: gapItem,
      includePolicyRef: policyRef,
    }), { ...base, currentPolicy: { ref: policyRef, approvedGapIds: [] } }))
      .toContain('execution_plan.items[0].gapId must reference an approved gap in the current context');
  });

  it('keeps the exported P helper and the shared role receiver identical', () => {
    const context = { phase: 'p' as const, items: [], featurePushRequired: false };
    expect(validateP).toBeTypeOf('function');
    if (!validateP) return;
    const invalid = pDelivery({
      omitRisk: true,
    });
    expect(validateP(invalid, context)).toEqual(
      roleContract.validateV2RoleDelivery('p', invalid, context),
    );
  });
});
