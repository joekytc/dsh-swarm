import { describe, expect, it } from 'vitest';
import { validateReviewEvidence } from '../../src/domain/review-evidence.js';
import { describeRoleDelivery, validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import type { Handoff } from '../../src/domain/types.js';
import { contractDeliveryFixture } from '../helpers/contract-delivery-fixture.js';

describe('role-contract fallback delivery evidence', () => {
  const fixture = contractDeliveryFixture();

  it('accepts two independently bound packages only when their child work is sequential and self-checked', () => {
    expect(validateV2RoleDelivery('d', fixture.normalSequentialD(), fixture.dContext)).toEqual([]);
  });

  it('keeps package assessment and delegation optional in normal and fallback D descriptors', () => {
    for (const context of [fixture.dContext, { ...fixture.dContext, fallbackEvidenceRequired: undefined }]) {
      const descriptor = describeRoleDelivery('d', context);
      const schema = descriptor.schema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).not.toContain('delegation');
      expect(schema.required).not.toContain('package_assessment');
      expect(schema.properties?.package_assessment).toBeDefined();
    }
  });

  it('does not require delegation when the trusted current context enables fallback contracts', () => {
    const delivery = fixture.normalSequentialD();
    delete delivery['delegation'];
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext)).toEqual([]);
  });

  it('does not let a D delivery self-disable the trusted fallback requirement', () => {
    const delivery = fixture.normalSequentialD();
    delivery['fallbackEvidenceRequired'] = false;
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext))
      .toContain('delivery.fallbackEvidenceRequired is not allowed');
  });

  it('reports empty test discovery before dispatching GREEN', () => {
    const items = fixture.dContext.items.map(item => ({ ...item, verificationType: 'test' as const,
      selection: { kind: 'discovery' as const, values: [] } }));
    expect(validateV2RoleDelivery('d', fixture.normalSequentialD(), { ...fixture.dContext, items }))
      .toContainEqual(expect.stringContaining('item-a.selection'));
  });

  function parallelDelivery() {
    const delivery = structuredClone(fixture.normalSequentialD());
    const delegation = delivery['delegation'] as {
      packages: { dependsOn: string[] }[];
      attempts: { sequence: number; childTaskId: string; effort: string }[];
    };
    delegation.packages[1]!.dependsOn = [];
    const [a, aDone, b, bDone] = delegation.attempts;
    delegation.attempts = [a!, b!, bDone!, aDone!].map((entry, i) => ({ ...entry, sequence: i + 1 }));
    return { delivery, delegation };
  }

  it('accepts independent child packages finishing in reverse order', () => {
    expect(validateV2RoleDelivery('d', parallelDelivery().delivery, fixture.dContext)).toEqual([]);
  });

  it('rejects reuse of an active child by another package', () => {
    const { delivery, delegation } = parallelDelivery();
    for (const i of [1, 2]) delegation.attempts[i]!.childTaskId = 'child-a';
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext)).toContainEqual(expect.stringContaining('child-a is already active'));
  });

  it('does not lose an unfinished sibling when the other child closes', () => {
    const { delivery, delegation } = parallelDelivery();
    delegation.attempts.pop();
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext)).toContain('delegation.attempts contains an unfinished child attempt');
  });

  it('rejects starting the next package before the previous child completes', () => {
    expect(validateV2RoleDelivery('d', fixture.startsNextPackageBeforeCompletion(), fixture.dContext))
      .toContain('delegation.attempts[1] started before the prior package completed');
  });

  it('does not allow D takeover while a child remains active', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithActiveChildTakeover(), fixture.dContext))
      .toContain('delegation.takeover cannot begin while a child attempt is active');
  });

  it('retains partial child changes and actual D evidence without inventing child success', () => {
    const delivery = fixture.dWithVerifiedTakeover();
    const delegation = delivery['delegation'] as { attempts: readonly { status: string }[] };
    expect(delegation.attempts.some(attempt => attempt.status === 'completed')).toBe(false);
    expect(validateV2RoleDelivery('d', delivery, fixture.dContext)).toEqual([]);
    expect(validateV2RoleDelivery('d', fixture.dWithUnpreservedPartialChange(), fixture.dContext))
      .toContain('delegation.takeover must preserve every recorded partial change');
    expect(validateV2RoleDelivery('d', fixture.fakeTakeoverWithoutEvidence(), fixture.dContext))
      .toContain('delegation.takeover.evidenceRefs requires actual D work evidence');
  });

  it('requires explicit supported-effort recovery before retrying an unsupported child call', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithUnsupportedEffortRecovery(), fixture.dContext)).toEqual([]);
    expect(validateV2RoleDelivery('d', fixture.dWithBlindUnsupportedEffortRetry(), fixture.dContext))
      .toContain('delegation.attempts[1].effort cannot repeat unsupported effort ultra');
  });

  it('rejects retrying the same effort value that the preceding call rejected', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithRepeatedUnsupportedEffortRecovery(), fixture.dContext))
      .toContain('delegation.attempts[1].effort cannot repeat unsupported effort ultra');
  });

  it('rejects the same unsupported effort after recovery is exhausted, even when D takes over the remaining package', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithExhaustedSameEffortRetry(), fixture.dContext))
      .toContain('delegation.attempts[1].effort cannot repeat unsupported effort ultra');
  });

  it('forbids another child start after unsupported-effort recovery is exhausted', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithExhaustedChangedEffortRetry(), fixture.dContext))
      .toContain('delegation.attempts[1] cannot start after exhausted recovery');
  });

  it('allows exhausted recovery to proceed directly to evidenced D takeover without a child retry', () => {
    expect(validateV2RoleDelivery('d', fixture.dWithExhaustedUnsupportedTakeover(), fixture.dContext)).toEqual([]);
  });

  it('accepts direct DT review after engine unavailability only with current-scope evidence', () => {
    const payload = fixture.dtWithDirectUnavailableReview();
    const errors = validateReviewEvidence('dt', {
      summary: 'Direct fallback review', metadata: payload, completedAt: 1,
    } satisfies Handoff, { context: fixture.dtContext });
    expect(errors).toEqual([]);
  });

  it.each(['critical', 'high'] as const)('rejects direct accepted/pass with an unresolved %s issue', severity => {
    expect(validateV2RoleDelivery('dt', fixture.dtWithDirectBlockingIssue(severity), fixture.dtContext))
      .toContain('an accepted review cannot retain unresolved critical or high issues');
  });

  it('rejects accepted with gaps and accepted-with-approved-gaps without gaps on the direct path', () => {
    expect(validateV2RoleDelivery('dt', fixture.dtWithAcceptedReviewRetainingGap(), fixture.dtContext))
      .toContain('accepted review cannot retain approved gaps');
    expect(validateV2RoleDelivery('dt', fixture.dtWithApprovedGapsWithoutGap(), fixture.dtContext))
      .toContain('accepted-with-approved-gaps requires at least one approved gap reference');
  });

  it('rejects direct-review evidence that is not part of the current review result', () => {
    const payload = fixture.dtWithUnscopedDirectEvidence();
    expect(validateV2RoleDelivery('dt', payload, fixture.dtContext))
      .toContain('reviewMode.evidenceRefs[0] must be present in review_evidence.evidenceRefs');
  });

  it('rejects duplicate direct-review evidence references', () => {
    expect(validateV2RoleDelivery('dt', fixture.dtWithDuplicateDirectEvidence(), fixture.dtContext))
      .toContain('reviewMode.evidenceRefs[1] must be unique');
  });

  it('never labels a direct review completed when the external engine was unavailable', () => {
    expect(validateV2RoleDelivery('dt', fixture.dtWithFakeCompletedDirectReview(), fixture.dtContext))
      .toContain('reviewMode.actual=direct requires engineStatus=unavailable');
  });
});
