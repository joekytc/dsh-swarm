import { describe, expect, it } from 'vitest';
import * as contractPolicy from '../../src/domain/contract-policy.js';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';
import type {
  OperationResult,
  PtDecision,
  RiskInput,
  RiskKey,
} from '../../src/domain/execution-contract.js';

const riskKeys: readonly RiskKey[] = [
  'security-data',
  'shared-contract',
  'state-concurrency',
  'runtime-impact',
  'unit-coupling',
  'verification',
];

const policyRef = {
  id: 'policy-risk-fixture',
  revision: 2,
  digest: 'a'.repeat(64),
};
const planRef = {
  id: 'plan-risk-fixture',
  revision: 3,
  digest: 'b'.repeat(64),
};

function clearRiskInput(): RiskInput {
  return {
    policyRef,
    planRef,
    items: riskKeys.map((key) => ({
      key,
      status: 'clear',
      materialUnknown: false,
      basisRefs: [`fact-${key}`],
      reason: `security, migration, and concurrency were checked for ${key}`,
    })),
    lowRisk: {
      goalClear: true,
      localized: true,
      noSharedImpact: true,
      verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The approved goal and existing verification scope are sufficient.',
    },
  };
}

function evaluate(input: unknown): OperationResult<PtDecision> {
  const api = contractPolicy as unknown as {
    evaluatePtRisk(value: RiskInput): OperationResult<PtDecision>;
  };
  return api.evaluatePtRisk(input as RiskInput);
}

function expectRejected(
  input: unknown,
  kind: 'correctable' | 'needs-evidence',
  paths: string[],
): void {
  const result = evaluate(input);

  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.kind).toBe(kind);
  expect(result.paths).toEqual(paths);
}

describe('PT risk declaration', () => {
  it('allows skipping PT only for six clear risks and complete low-risk declarations', () => {
    const result = evaluate(clearRiskInput());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.needed).toBe(false);
    expect(result.value.reason.trim()).not.toBe('');
    expect(result.value.policyRef).toEqual(policyRef);
    expect(result.value.planRef).toEqual(planRef);
  });

  it('requires PT when any one of the six declared risk categories is hit', () => {
    for (const key of riskKeys) {
      const input = clearRiskInput();
      const index = input.items.findIndex((item) => item.key === key);
      const items = input.items.map((item, itemIndex) => itemIndex === index
        ? { ...item, status: 'hit' as const, reason: 'No risk; low risk; PT is unnecessary.' }
        : item);

      const result = evaluate({ ...input, items });

      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.needed).toBe(true);
      expect(result.value.reason.trim()).not.toBe('');
    }
  });

  it('allows a non-material unknown only when all low-risk conditions remain satisfied', () => {
    const input = clearRiskInput();
    const items = input.items.map((item) => item.key === 'verification'
      ? { ...item, status: 'unknown' as const, reason: 'There is no important unknown.' }
      : item);

    const result = evaluate({ ...input, items });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.needed).toBe(false);
    expect(result.value.reason.trim()).not.toBe('');
  });

  it('requires PT for a material unknown even when its reason claims there is no important unknown', () => {
    const input = clearRiskInput();
    const items = input.items.map((item) => item.key === 'verification'
      ? { ...item, status: 'unknown' as const, materialUnknown: true, reason: 'No important unknown remains.' }
      : item);

    const result = evaluate({
      ...input,
      items,
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.needed).toBe(true);
    expect(result.value.reason.trim()).not.toBe('');
  });

  it('requires PT when any low-risk sufficiency condition is false', () => {
    const lowRiskKeys = [
      'goalClear',
      'localized',
      'noSharedImpact',
      'verificationSufficient',
    ] as const;

    for (const key of lowRiskKeys) {
      const input = clearRiskInput();
      const result = evaluate({
        ...input,
        lowRisk: { ...input.lowRisk, [key]: false },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.needed).toBe(true);
      expect(result.value.reason.trim()).not.toBe('');
    }

    const input = clearRiskInput();
    const items = input.items.map((item) => item.key === 'verification'
      ? { ...item, status: 'unknown' as const, materialUnknown: true }
      : item);
    const importantUnknown = evaluate({
      ...input,
      items,
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    });

    expect(importantUnknown.ok).toBe(true);
    if (!importantUnknown.ok) return;
    expect(importantUnknown.value.needed).toBe(true);
    expect(importantUnknown.value.reason.trim()).not.toBe('');
  });

  it('rejects an item with no reason', () => {
    const input = clearRiskInput();
    const items = input.items.map((item, index) => index === 0
      ? { ...item, reason: '   ' }
      : item);

    expectRejected({ ...input, items }, 'correctable', ['$']);
  });

  it('rejects a low-risk declaration with no reason', () => {
    const input = clearRiskInput();

    expectRejected({
      ...input,
      lowRisk: { ...input.lowRisk, reason: '' },
    }, 'correctable', ['$']);
  });

  it('rejects a missing risk category', () => {
    const input = clearRiskInput();

    expectRejected({ ...input, items: input.items.slice(0, -1) }, 'correctable', ['items']);
  });

  it('rejects duplicate risk keys instead of treating a duplicate as coverage', () => {
    const input = clearRiskInput();
    const items = input.items.map((item, index) => index === input.items.length - 1
      ? { ...item, key: input.items[0]!.key }
      : item);

    expectRejected({ ...input, items }, 'correctable', ['items']);
  });

  it('rejects missing basis references rather than accepting unsupported risk declarations', () => {
    const input = clearRiskInput();
    const items = input.items.map((item, index) => index === 0
      ? { ...item, basisRefs: [] }
      : item);

    expectRejected({ ...input, items }, 'needs-evidence', ['items[0].basisRefs']);
  });

  it('rejects malformed fields and invalid version references', () => {
    const input = clearRiskInput();

    expectRejected({ ...input, unexpected: true }, 'correctable', ['$']);
    expectRejected({ ...input, policyRef: { ...policyRef, digest: 'short' } }, 'correctable', ['$']);
    expectRejected({ ...input, planRef: { ...planRef, revision: 0 } }, 'correctable', ['$']);
    expectRejected({ ...input, lowRisk: { ...input.lowRisk, localized: 'yes' } }, 'correctable', ['$']);
  });

  it('rejects a material-unknown claim that contradicts the low-risk summary', () => {
    const input = clearRiskInput();
    const items = input.items.map((item) => item.key === 'verification'
      ? { ...item, status: 'unknown' as const, materialUnknown: true }
      : item);

    expectRejected({ ...input, items }, 'correctable', ['lowRisk.noImportantUnknown']);
  });

  it('rejects a false no-important-unknown summary when no material unknown exists', () => {
    const input = clearRiskInput();

    expectRejected({
      ...input,
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    }, 'correctable', ['lowRisk.noImportantUnknown']);
  });

  it('rejects materialUnknown on a non-unknown category status', () => {
    const input = clearRiskInput();
    const items = input.items.map((item) => item.key === 'verification'
      ? { ...item, materialUnknown: true }
      : item);

    expectRejected({
      ...input,
      items,
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    }, 'correctable', ['items[5].materialUnknown']);
  });

  it('positively binds every migrated risk field to the descriptor and evaluator', () => {
    const descriptor = describeRoleDelivery('p', { phase: 'p', items: [], featurePushRequired: false });
    expect(descriptor.schema.required).toEqual(['artifacts_path', 'checklist_contract', 'execution_plan', 'pt_risk', 'pt_decision']);
    const risk = descriptor.schema.properties!.pt_risk!;
    expect(risk.required).toEqual(['items', 'lowRisk']);
    expect(risk.properties!.items!.items!.properties!.key!.enum).toEqual(riskKeys);
    expect(risk.properties!.items!.items!.properties!.status!.enum).toEqual(['hit', 'clear', 'unknown']);
    expect(risk.properties!.items!.items!.required).toEqual(['key', 'status', 'materialUnknown', 'basisRefs', 'reason']);
    expect(risk.properties!.lowRisk!.required).toEqual([
      'goalClear', 'localized', 'noSharedImpact', 'verificationSufficient', 'noImportantUnknown', 'reason',
    ]);

    const input = clearRiskInput();
    const allClear = evaluate(input);
    expect(allClear.ok).toBe(true);
    if (allClear.ok) expect(allClear.value.needed).toBe(false);

    // A hit forces PT.
    const hit = evaluate({
      ...input,
      items: input.items.map((item) => item.key === 'shared-contract'
        ? { ...item, status: 'hit' as const }
        : item),
    });
    expect(hit.ok).toBe(true);
    if (hit.ok) expect(hit.value.needed).toBe(true);

    // A material unknown forces PT.
    const unknown = evaluate({
      ...input,
      items: input.items.map((item) => item.key === 'runtime-impact'
        ? { ...item, status: 'unknown' as const, materialUnknown: true }
        : item),
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.value.needed).toBe(true);

    // Every single unmet low-risk condition also forces PT, even with all six
    // categories clear.
    for (const key of ['goalClear', 'localized', 'noSharedImpact', 'verificationSufficient'] as const) {
      const result = evaluate({
        ...input,
        lowRisk: { ...input.lowRisk, [key]: false },
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.needed).toBe(true);
    }

    // noImportantUnknown is a consistency field, not a fifth trigger: with all
    // six categories clear and no material unknown, declaring it false is
    // rejected outright rather than turned into needed=true.
    const inconsistent = evaluate({
      ...input,
      lowRisk: { ...input.lowRisk, noImportantUnknown: false },
    });
    expect(inconsistent.ok).toBe(false);
    if (!inconsistent.ok) expect(inconsistent.paths).toContain('lowRisk.noImportantUnknown');
  });
});
