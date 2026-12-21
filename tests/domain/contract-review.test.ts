import { describe, expect, it } from 'vitest';
import * as reviewEvidenceModule from '../../src/domain/review-evidence.js';
import * as reviewTargetModule from '../../src/domain/review-target.js';
import * as deliveryContractModule from '../../src/domain/delivery-contract.js';
import type { OperationResult, ReviewResult } from '../../src/domain/execution-contract.js';
import { contractReviewFixture } from '../helpers/contract-review-fixture.js';

type ReviewEvidenceApi = {
  validateContractReviewResult?: (
    candidate: unknown,
    expected: ReturnType<typeof contractReviewFixture>['currentTarget'],
  ) => OperationResult<ReviewResult>;
};
type ReviewTargetApi = {
  validateDeliveryReviewTarget?: (
    candidate: unknown,
    expected: ReturnType<typeof contractReviewFixture>['currentTarget'],
  ) => string[];
};
type DeliveryContractApi = {
  validateReviewReferences?: (
    review: Pick<ReviewResult, 'evidenceRefs' | 'gaps' | 'issues'>,
    available: { evidenceRefs: readonly string[]; approvedGapIds: readonly string[]; requirementRefs: readonly string[] },
  ) => string[];
};

const reviewEvidenceApi = reviewEvidenceModule as unknown as ReviewEvidenceApi;
const reviewTargetApi = reviewTargetModule as unknown as ReviewTargetApi;
const deliveryContractApi = deliveryContractModule as unknown as DeliveryContractApi;

describe('T09 pure review result core', () => {
  it('validates a delivery target against the current binding independently', () => {
    expect(reviewTargetApi.validateDeliveryReviewTarget).toBeTypeOf('function');
    if (!reviewTargetApi.validateDeliveryReviewTarget) return;

    const fixture = contractReviewFixture();
    expect(reviewTargetApi.validateDeliveryReviewTarget(fixture.currentTarget, fixture.currentTarget)).toEqual([]);
    for (const stale of [
      { ...fixture.currentTarget, taskId: 'old-task' },
      { ...fixture.currentTarget, taskId: ' delivery-current ' },
      { ...fixture.currentTarget, codeDigest: '0'.repeat(64) },
      { ...fixture.currentTarget, codeDigest: 'stale' },
      { ...fixture.currentTarget, policyRef: { ...fixture.currentTarget.policyRef, digest: '0'.repeat(64) } },
      { ...fixture.currentTarget, planRef: { ...fixture.currentTarget.planRef, revision: 4 } },
      { ...fixture.currentTarget, unexpected: true },
      { ...fixture.currentTarget, policyRef: { ...fixture.currentTarget.policyRef, unexpected: true } },
    ]) {
      expect(reviewTargetApi.validateDeliveryReviewTarget(stale, fixture.currentTarget)).not.toEqual([]);
    }
  });

  it('validates the exact ReviewResult shape and acceptance/verdict mapping without a test.exit field', () => {
    expect(reviewEvidenceApi.validateContractReviewResult).toBeTypeOf('function');
    expect(deliveryContractApi.validateReviewReferences).toBeTypeOf('function');
    if (!reviewEvidenceApi.validateContractReviewResult || !deliveryContractApi.validateReviewReferences) return;

    const fixture = contractReviewFixture();
    const review = fixture.withApprovedGap();
    expect(Object.hasOwn(review, 'test')).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult(review, fixture.currentTarget)).toMatchObject({ ok: true });

    const allowed: Array<[ReviewResult['acceptance'], ReviewResult['verdict']]> = [
      ['accepted', 'pass'],
      ['accepted-with-approved-gaps', 'pass'],
      ['rejected', 'fail'],
      ['needs-evidence', null],
    ];
    for (const [acceptance, verdict] of allowed) {
      const gaps = acceptance === 'accepted' ? [] : review.gaps;
      expect(reviewEvidenceApi.validateContractReviewResult({ ...review, gaps, acceptance, verdict }, fixture.currentTarget).ok).toBe(true);
    }
    const methodRevision = {
      ...review,
      acceptance: 'method-revision-required' as const,
      verdict: null,
      evidenceRefs: [...review.evidenceRefs],
      gaps: [...review.gaps],
      issues: [{
        severity: 'high' as const,
        title: 'Approved plan cannot evaluate the delivered object',
        resolved: false,
        location: 'src/domain/example.ts:12',
        basis: fixture.approvedRequirementRefs[0]!,
        problem: 'The accepted verification method cannot decide this approved target.',
        refs: [fixture.approvedRequirementRefs[0]!],
      }],
    };
    expect(reviewEvidenceApi.validateContractReviewResult(methodRevision, fixture.currentTarget).ok).toBe(true);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...methodRevision, issues: [] }, fixture.currentTarget).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({
      ...methodRevision,
      issues: [{ ...methodRevision.issues[0]!, severity: 'medium' as const }],
    }, fixture.currentTarget).ok).toBe(false);
    for (const [acceptance, verdict] of [
      ['accepted', 'fail'], ['accepted', null],
      ['accepted-with-approved-gaps', 'fail'], ['accepted-with-approved-gaps', null],
      ['rejected', 'pass'], ['rejected', null],
      ['needs-evidence', 'pass'], ['needs-evidence', 'fail'],
      ['method-revision-required', 'pass'], ['method-revision-required', 'fail'],
    ] as const) {
      const gaps = acceptance === 'accepted' ? [] : review.gaps;
      expect(reviewEvidenceApi.validateContractReviewResult({ ...review, gaps, acceptance, verdict }, fixture.currentTarget).ok).toBe(false);
    }

    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, test: { exit: 0 } }, fixture.currentTarget).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, issues: [{ severity: 'high', title: 'missing shape', resolved: false, invented: true }] }, fixture.currentTarget).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted', gaps: [] }, { ...fixture.currentTarget, codeDigest: '0'.repeat(64) }).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted', gaps: [] }, { ...fixture.currentTarget, policyRef: { ...fixture.currentTarget.policyRef, digest: '0'.repeat(64) } }).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted', gaps: [] }, { ...fixture.currentTarget, planRef: { ...fixture.currentTarget.planRef, revision: 4 } }).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted', gaps: [] }, fixture.currentTarget).ok).toBe(true);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted', gaps: [], evidenceRefs: [] }, fixture.currentTarget).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance: 'accepted-with-approved-gaps', gaps: [] }, fixture.currentTarget).ok).toBe(false);
    expect(reviewEvidenceApi.validateContractReviewResult({
      ...review,
      acceptance: 'accepted',
      gaps: [],
      issues: [{ severity: 'high', title: 'supported issue required', resolved: false }],
    }, fixture.currentTarget).ok).toBe(false);

    const sourceIssueResult = {
      ...review,
      acceptance: 'rejected',
      verdict: 'fail',
      issues: [{
        severity: 'high',
        title: 'Approved target is not met',
        resolved: false,
        location: 'src/domain/example.ts:12',
        basis: 'target-a',
        problem: 'When the input is empty, the approved target is violated and the result is incorrect.',
        refs: [fixture.approvedRequirementRefs[0]!],
      }],
    } satisfies ReviewResult;
    expect(reviewEvidenceApi.validateContractReviewResult(sourceIssueResult, fixture.currentTarget).ok).toBe(true);
    expect(deliveryContractApi.validateReviewReferences({
      evidenceRefs: sourceIssueResult.evidenceRefs,
      gaps: sourceIssueResult.gaps,
      issues: sourceIssueResult.issues,
    }, {
      evidenceRefs: fixture.availableEvidenceRefs,
      approvedGapIds: fixture.approvedGapIds,
      requirementRefs: fixture.approvedRequirementRefs,
    })).toEqual([]);
  });

  it('checks evidence and approved-gap references separately from ReviewResult shape', () => {
    expect(deliveryContractApi.validateReviewReferences).toBeTypeOf('function');
    if (!deliveryContractApi.validateReviewReferences) return;

    const fixture = contractReviewFixture();
    const review = fixture.withApprovedGap();
    const inventory = {
      evidenceRefs: fixture.availableEvidenceRefs,
      approvedGapIds: fixture.approvedGapIds,
      requirementRefs: fixture.approvedRequirementRefs,
    };
    const references = { evidenceRefs: review.evidenceRefs, gaps: review.gaps, issues: review.issues };
    expect(deliveryContractApi.validateReviewReferences(references, inventory)).toEqual([]);
    expect(deliveryContractApi.validateReviewReferences({ ...references, evidenceRefs: ['unavailable'] }, inventory)).not.toEqual([]);
    expect(deliveryContractApi.validateReviewReferences({ ...references, evidenceRefs: [' evidence-run-a '] }, inventory)).not.toEqual([]);
    expect(deliveryContractApi.validateReviewReferences({ ...references, gaps: ['unapproved-gap'] }, inventory)).not.toEqual([]);
    const reviewWithUnknown = { ...references, unrecognized: true };
    const indexWithUnknown = { ...inventory, unrecognized: [] };
    expect(deliveryContractApi.validateReviewReferences(reviewWithUnknown, inventory)).not.toEqual([]);
    expect(deliveryContractApi.validateReviewReferences(references, indexWithUnknown)).not.toEqual([]);
    expect(deliveryContractApi.validateReviewReferences({
      evidenceRefs: review.evidenceRefs,
      gaps: review.gaps,
      issues: [{ severity: 'high', title: 'Unknown requirement ref', resolved: false, refs: ['unapproved'] }],
    }, inventory)).not.toEqual([]);
  });

  it('keeps needs-evidence and method-revision-required as null-verdict outcomes', () => {
    expect(reviewEvidenceApi.validateContractReviewResult).toBeTypeOf('function');
    if (!reviewEvidenceApi.validateContractReviewResult) return;

    const fixture = contractReviewFixture();
    const review = fixture.withApprovedGap();
    for (const acceptance of ['needs-evidence', 'method-revision-required'] as const) {
      const issues = acceptance === 'method-revision-required' ? [{
        severity: 'high' as const,
        title: 'Approved verification method cannot decide the delivered object',
        resolved: false,
        location: 'src/domain/example.ts:12',
        basis: fixture.approvedRequirementRefs[0]!,
        problem: 'The accepted verification method cannot decide this approved target.',
        refs: [fixture.approvedRequirementRefs[0]!],
      }] : [];
      const result = reviewEvidenceApi.validateContractReviewResult({ ...review, acceptance, verdict: null, issues }, fixture.currentTarget);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.verdict).toBeNull();
    }
  });
});
