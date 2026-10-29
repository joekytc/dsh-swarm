import type { VerificationItem } from '../../src/domain/execution-contract.js';
import type { RoleDeliveryContext } from '../../src/domain/role-contract.js';

const ref = (value: string): string => `evidence:${value}`;

function item(id: string): VerificationItem {
  return {
    id,
    obligationIds: [`obligation-${id}`],
    targetIds: [`target-${id}`],
    method: 'automated',
    layer: 'unit',
    runner: 'vitest',
    argv: ['npm', 'test', '--', `${id}.test.ts`],
    cwd: '.',
    sourceRefs: [`source:${id}`],
    selection: { kind: 'files', values: [`${id}.test.ts`] },
    expectedAssertions: [`asserts ${id}`],
    evidenceRequirements: [`complete ${id} run evidence`],
    gapId: null,
  };
}

export interface ContractDeliveryFixture {
  dContext: RoleDeliveryContext;
  dtContext: RoleDeliveryContext;
  gitDeliveryNoPush(): Record<string, unknown>;
  gitDeliveryPushWithoutCommit(): Record<string, unknown>;
  gitDeliveryRequiredPushFailed(): Record<string, unknown>;
  normalSequentialD(): Record<string, unknown>;
  startsNextPackageBeforeCompletion(): Record<string, unknown>;
  dWithActiveChildTakeover(): Record<string, unknown>;
  dWithVerifiedTakeover(): Record<string, unknown>;
  dWithUnpreservedPartialChange(): Record<string, unknown>;
  dWithUnsupportedEffortRecovery(): Record<string, unknown>;
  dWithBlindUnsupportedEffortRetry(): Record<string, unknown>;
  dWithRepeatedUnsupportedEffortRecovery(): Record<string, unknown>;
  dWithExhaustedSameEffortRetry(): Record<string, unknown>;
  dWithExhaustedChangedEffortRetry(): Record<string, unknown>;
  dWithExhaustedUnsupportedTakeover(): Record<string, unknown>;
  fakeTakeoverWithoutEvidence(): Record<string, unknown>;
  dtWithDirectUnavailableReview(): Record<string, unknown>;
  dtWithDirectBlockingIssue(severity: 'critical' | 'high'): Record<string, unknown>;
  dtWithAcceptedReviewRetainingGap(): Record<string, unknown>;
  dtWithApprovedGaps(): Record<string, unknown>;
  dtWithApprovedGapsWithoutGap(): Record<string, unknown>;
  dtWithUnscopedDirectEvidence(): Record<string, unknown>;
  dtWithDuplicateDirectEvidence(): Record<string, unknown>;
  dtWithFakeCompletedDirectReview(): Record<string, unknown>;
}

/** Pure contract fixtures; evidence IDs are references only and do not claim runtime verification. */
export function contractDeliveryFixture(): ContractDeliveryFixture {
  const items = [item('item-a'), item('item-b')];
  const dContext: RoleDeliveryContext = {
    phase: 'd', items, featurePushRequired: false, fallbackEvidenceRequired: true,
  };
  const dtContext: RoleDeliveryContext = {
    phase: 'dt',
    items,
    featurePushRequired: false,
    fallbackEvidenceRequired: true,
    currentTarget: {
      taskId: 'delivery-task',
      policyRef: { id: 'policy-current', revision: 1, digest: 'a'.repeat(64) },
      planRef: { id: 'plan-current', revision: 1, digest: 'b'.repeat(64) },
      codeDigest: 'c'.repeat(64),
    },
  };

  const packages = [
    { id: 'package-a', itemIds: ['item-a'], dependsOn: [], basisRefs: [ref('boundary-a')] },
    { id: 'package-b', itemIds: ['item-b'], dependsOn: ['package-a'], basisRefs: [ref('boundary-b')] },
  ];
  const event = (
    sequence: number,
    attemptId: string,
    packageId: string,
    status: 'unsupported-effort' | 'started' | 'completed' | 'failed' | 'stopped',
    childTaskId: string | null,
    effort: string | null,
    evidenceRefs: string[] = [],
    partialChangeRefs: string[] = [],
    selfCheckRefs: string[] = [],
  ) => ({ sequence, attemptId, packageId, status, childTaskId, effort, evidenceRefs, partialChangeRefs, selfCheckRefs });
  const noRecovery = { status: 'not-required', basisRefs: [], evidenceRefs: [], supportedEffort: null };
  const noTakeover = { status: 'not-taken-over', packageIds: [], evidenceRefs: [], preservedChangeRefs: [] };

  const delivery = (delegation: Record<string, unknown>): Record<string, unknown> => ({
    changed_files: ['src/a.ts', 'src/b.ts'],
    commit_hash: 'commit-current',
    branch: 'feature/current',
    worktree_dir: '/workspace/current',
    tdd: { items: items.map((entry) => ({
      itemId: entry.id,
      selectedFiles: [entry.id.replace('item-', 'src/') + '.ts'],
      analysisEvidenceRefs: [ref(`analysis-${entry.id}`)],
      redRunRef: ref(`red-${entry.id}`),
    })) },
    delegation,
  });

  const normalSequentialD = () => delivery({
    packages,
    attempts: [
      event(1, 'attempt-a', 'package-a', 'started', 'child-a', 'high', [ref('child-a-created')]),
      event(2, 'attempt-a', 'package-a', 'completed', 'child-a', 'high', [ref('child-a-diff')], [], [ref('child-a-self-check')]),
      event(3, 'attempt-b', 'package-b', 'started', 'child-b', 'high', [ref('child-b-created')]),
      event(4, 'attempt-b', 'package-b', 'completed', 'child-b', 'high', [ref('child-b-diff')], [], [ref('child-b-self-check')]),
    ],
    recovery: noRecovery,
    takeover: noTakeover,
  });

  const takeover = (partialChangeRefs: string[]) => ({
    status: 'taken-over',
    packageIds: ['package-a', 'package-b'],
    evidenceRefs: [ref('d-takeover-diff'), ref('d-takeover-self-check')],
    preservedChangeRefs: partialChangeRefs,
  });
  const failureAttempts = [
    event(1, 'attempt-a', 'package-a', 'started', 'child-a', 'high', [ref('child-a-created')]),
    event(2, 'attempt-a', 'package-a', 'failed', 'child-a', 'high', [ref('child-a-failure')], [ref('partial-change-a')]),
  ];
  const exhaustedRecovery = {
    status: 'exhausted',
    basisRefs: [ref('child-a-failure')],
    evidenceRefs: [ref('recovery-exhausted')],
    supportedEffort: null,
  };
  const exhaustedUnsupportedDelivery = (retryEffort: string | null): Record<string, unknown> => {
    const attempts = [
      event(1, 'unsupported-a', 'package-a', 'unsupported-effort', null, 'ultra', [ref('unsupported-effort-report')]),
    ];
    if (retryEffort !== null) {
      attempts.push(
        event(2, 'attempt-a', 'package-a', 'started', 'child-a', retryEffort, [ref('child-a-created')]),
        event(3, 'attempt-a', 'package-a', 'completed', 'child-a', retryEffort, [ref('child-a-diff')], [], [ref('child-a-self-check')]),
      );
    }
    return delivery({
      packages,
      attempts,
      recovery: {
        status: 'exhausted',
        basisRefs: [ref('unsupported-effort-report')],
        evidenceRefs: [ref('recovery-exhausted')],
        supportedEffort: null,
      },
      takeover: {
        status: 'taken-over',
        packageIds: retryEffort === null ? ['package-a', 'package-b'] : ['package-b'],
        evidenceRefs: [ref('d-takeover-diff'), ref('d-takeover-self-check')],
        preservedChangeRefs: [],
      },
    });
  };
  const reviewEvidenceRefs = [ref('source-snapshot'), ref('direct-review-notes'), ref('engine-unavailable')];

  return {
    dContext,
    dtContext,
    gitDeliveryNoPush: () => ({
      commitHash: 'stub:commit-hash', branch: 'feature/t13-stub', worktreeDir: '/stub/worktrees/t13',
      push: { required: false, status: 'not-required', evidenceRefs: [] },
    }),
    gitDeliveryPushWithoutCommit: () => ({
      branch: 'feature/t13-stub', worktreeDir: '/stub/worktrees/t13',
      push: { required: false, status: 'succeeded', evidenceRefs: ['stub:push-receipt'] },
    }),
    gitDeliveryRequiredPushFailed: () => ({
      commitHash: 'stub:commit-hash', branch: 'feature/t13-stub', worktreeDir: '/stub/worktrees/t13',
      push: { required: true, status: 'failed', evidenceRefs: ['stub:push-failure'] },
    }),
    normalSequentialD,
    startsNextPackageBeforeCompletion: () => delivery({
      packages,
      attempts: [
        event(1, 'attempt-a', 'package-a', 'started', 'child-a', 'high', [ref('child-a-created')]),
        event(2, 'attempt-b', 'package-b', 'started', 'child-b', 'high', [ref('child-b-created')]),
      ],
      recovery: noRecovery,
      takeover: noTakeover,
    }),
    dWithActiveChildTakeover: () => delivery({
      packages,
      attempts: [event(1, 'attempt-a', 'package-a', 'started', 'child-a', 'high', [ref('child-a-created')])],
      recovery: exhaustedRecovery,
      takeover: takeover([]),
    }),
    dWithVerifiedTakeover: () => delivery({
      packages,
      attempts: failureAttempts,
      recovery: exhaustedRecovery,
      takeover: takeover([ref('partial-change-a')]),
    }),
    dWithUnpreservedPartialChange: () => delivery({
      packages,
      attempts: failureAttempts,
      recovery: exhaustedRecovery,
      takeover: takeover([]),
    }),
    dWithUnsupportedEffortRecovery: () => delivery({
      packages,
      attempts: [
        event(1, 'unsupported-a', 'package-a', 'unsupported-effort', null, 'ultra', [ref('unsupported-effort-report')]),
        event(2, 'attempt-a', 'package-a', 'started', 'child-a', 'high', [ref('child-a-created')]),
        event(3, 'attempt-a', 'package-a', 'completed', 'child-a', 'high', [ref('child-a-diff')], [], [ref('child-a-self-check')]),
        event(4, 'attempt-b', 'package-b', 'started', 'child-b', 'high', [ref('child-b-created')]),
        event(5, 'attempt-b', 'package-b', 'completed', 'child-b', 'high', [ref('child-b-diff')], [], [ref('child-b-self-check')]),
      ],
      recovery: {
        status: 'recovered',
        basisRefs: [ref('unsupported-effort-report')],
        evidenceRefs: [ref('model-capability-catalog')],
        supportedEffort: 'high',
      },
      takeover: noTakeover,
    }),
    dWithBlindUnsupportedEffortRetry: () => delivery({
      packages,
      attempts: [
        event(1, 'unsupported-a', 'package-a', 'unsupported-effort', null, 'ultra', [ref('unsupported-effort-report')]),
        event(2, 'attempt-a', 'package-a', 'started', 'child-a', 'ultra', [ref('child-a-created')]),
      ],
      recovery: {
        status: 'recovered',
        basisRefs: [ref('unsupported-effort-report')],
        evidenceRefs: [ref('model-capability-catalog')],
        supportedEffort: 'high',
      },
      takeover: noTakeover,
    }),
    dWithRepeatedUnsupportedEffortRecovery: () => {
      const payload = delivery({
        packages,
        attempts: [
          event(1, 'unsupported-a', 'package-a', 'unsupported-effort', null, 'ultra', [ref('unsupported-effort-report')]),
          event(2, 'attempt-a', 'package-a', 'started', 'child-a', 'ultra', [ref('child-a-created')]),
          event(3, 'attempt-a', 'package-a', 'completed', 'child-a', 'ultra', [ref('child-a-diff')], [], [ref('child-a-self-check')]),
          event(4, 'attempt-b', 'package-b', 'started', 'child-b', 'high', [ref('child-b-created')]),
          event(5, 'attempt-b', 'package-b', 'completed', 'child-b', 'high', [ref('child-b-diff')], [], [ref('child-b-self-check')]),
        ],
        recovery: {
          status: 'recovered',
          basisRefs: [ref('unsupported-effort-report')],
          evidenceRefs: [ref('model-capability-catalog')],
          supportedEffort: 'ultra',
        },
        takeover: noTakeover,
      });
      return payload;
    },
    dWithExhaustedSameEffortRetry: () => exhaustedUnsupportedDelivery('ultra'),
    dWithExhaustedChangedEffortRetry: () => exhaustedUnsupportedDelivery('high'),
    dWithExhaustedUnsupportedTakeover: () => exhaustedUnsupportedDelivery(null),
    fakeTakeoverWithoutEvidence: () => delivery({
      packages,
      attempts: failureAttempts,
      recovery: exhaustedRecovery,
      takeover: { status: 'taken-over', packageIds: ['package-a', 'package-b'], evidenceRefs: [], preservedChangeRefs: [] },
    }),
    dtWithDirectUnavailableReview: () => ({
      review_evidence: {
        target: {
          kind: 'delivery', taskId: dtContext.currentTarget!.taskId,
          policyRef: dtContext.currentTarget!.policyRef,
          planRef: dtContext.currentTarget!.planRef,
          codeDigest: dtContext.currentTarget!.codeDigest,
        },
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: reviewEvidenceRefs, gaps: [], issues: [],
      },
      reviewMode: { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [ref('source-snapshot'), ref('engine-unavailable')] },
    }),
    dtWithDirectBlockingIssue: (severity) => {
      const payload = {
        review_evidence: {
          target: {
            kind: 'delivery', taskId: dtContext.currentTarget!.taskId,
            policyRef: dtContext.currentTarget!.policyRef,
            planRef: dtContext.currentTarget!.planRef,
            codeDigest: dtContext.currentTarget!.codeDigest,
          },
          verdict: 'pass', acceptance: 'accepted', evidenceRefs: reviewEvidenceRefs, gaps: [],
          issues: [{
            severity, title: `Unresolved ${severity} finding`, resolved: false,
            location: 'src/a.ts', basis: 'current source snapshot',
            problem: 'The accepted result retains a blocking issue', refs: ['requirement:item-a'],
          }],
        },
        reviewMode: { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [ref('source-snapshot'), ref('engine-unavailable')] },
      };
      return payload;
    },
    dtWithAcceptedReviewRetainingGap: () => {
      const payload = contractDeliveryFixture().dtWithDirectUnavailableReview();
      const review = payload['review_evidence'] as Record<string, unknown>;
      review['gaps'] = [ref('gap-approved')];
      return payload;
    },
    dtWithApprovedGaps: () => {
      const payload = contractDeliveryFixture().dtWithDirectUnavailableReview();
      const review = payload['review_evidence'] as Record<string, unknown>;
      review['acceptance'] = 'accepted-with-approved-gaps';
      review['gaps'] = [ref('gap-approved')];
      return payload;
    },
    dtWithApprovedGapsWithoutGap: () => {
      const payload = contractDeliveryFixture().dtWithDirectUnavailableReview();
      const review = payload['review_evidence'] as Record<string, unknown>;
      review['acceptance'] = 'accepted-with-approved-gaps';
      return payload;
    },
    dtWithUnscopedDirectEvidence: () => ({
      review_evidence: {
        target: {
          kind: 'delivery', taskId: dtContext.currentTarget!.taskId,
          policyRef: dtContext.currentTarget!.policyRef,
          planRef: dtContext.currentTarget!.planRef,
          codeDigest: dtContext.currentTarget!.codeDigest,
        },
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: [ref('source-snapshot')], gaps: [], issues: [],
      },
      reviewMode: { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [ref('engine-unavailable')] },
    }),
    dtWithDuplicateDirectEvidence: () => ({
      review_evidence: {
        target: {
          kind: 'delivery', taskId: dtContext.currentTarget!.taskId,
          policyRef: dtContext.currentTarget!.policyRef,
          planRef: dtContext.currentTarget!.planRef,
          codeDigest: dtContext.currentTarget!.codeDigest,
        },
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: reviewEvidenceRefs, gaps: [], issues: [],
      },
      reviewMode: { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: [ref('source-snapshot'), ref('source-snapshot')] },
    }),
    dtWithFakeCompletedDirectReview: () => ({
      review_evidence: {
        target: {
          kind: 'delivery', taskId: dtContext.currentTarget!.taskId,
          policyRef: dtContext.currentTarget!.policyRef,
          planRef: dtContext.currentTarget!.planRef,
          codeDigest: dtContext.currentTarget!.codeDigest,
        },
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: reviewEvidenceRefs, gaps: [], issues: [],
      },
      reviewMode: { actual: 'direct', engineStatus: 'completed', evidenceRefs: reviewEvidenceRefs },
    }),
  };
}
