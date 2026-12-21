import { describe, it, expect } from 'vitest';
import { validateReviewEvidence } from '../../src/domain/review-evidence.js';
import type { Handoff } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

function handoff(meta: Record<string, unknown>): Handoff {
  return { summary: 'review', metadata: meta, completedAt: 1 };
}

describe('validateReviewEvidence', () => {
  it('fails closed when a v2 review target arrives without explicit current context', () => {
    const v2Target = {
      kind: 'delivery', taskId: 'delivery-task',
      policyRef: { id: 'policy-a', revision: 1, digest: 'policy-digest' },
      planRef: { id: 'plan-a', revision: 1, digest: 'plan-digest' },
      codeDigest: 'code-digest',
    };
    const missing = validateReviewEvidence('dt', handoff({
      review_evidence: { target: v2Target, verdict: null, acceptance: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [] },
      reviewMode: 'full',
    }), {
      contextUnavailableReason: '[contract-v2] current review context unavailable: T09 binding is not available',
    });
    expect(missing).toContain('[contract-v2] current review context unavailable: T09 binding is not available');
  });

  it('rejects a review whose context phase does not match the role', () => {
    const missing = validateReviewEvidence('dt', handoff({ review_evidence: {} }), {
      context: { phase: 'pt' } as never,
    });
    expect(missing).toContain('[contract-v2] review context phase does not match role');
  });

  it('requires handoff metadata to be an object', () => {
    const missing = validateReviewEvidence('dt', { summary: 'x', completedAt: 1 } as Handoff, {
      context: { phase: 'dt' } as never,
    });
    expect(missing).toContain('[contract-v2] handoff metadata must be an object');
  });

  it('accepts only the planned DT acceptance/verdict pairs', async () => {
    const f = contractFixture();
    try {
      const currentTarget = {
        taskId: 'delivery-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: f.code.inputDigest,
      };
      const context = {
        phase: 'dt', items: f.plan.body.items, featurePushRequired: f.policy.body.featurePushRequired, currentTarget,
      };
      const review = (acceptance: string, verdict: string | null, taskId = currentTarget.taskId, codeDigest = currentTarget.codeDigest) => handoff({
        review_evidence: {
          target: { kind: 'delivery', taskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest },
          verdict, acceptance,
          evidenceRefs: acceptance === 'needs-evidence' ? [] : ['evidence:review-result'],
          gaps: acceptance === 'accepted-with-approved-gaps' ? ['gap:approved'] : [],
          issues: acceptance === 'method-revision-required' ? [{
            severity: 'high',
            title: 'Approved verification method cannot decide the delivered object',
            resolved: false,
            location: 'src/domain/example.ts:12',
            basis: f.plan.body.items[0]!.obligationIds[0]!,
            problem: 'The accepted verification method cannot decide this approved target.',
            refs: [f.plan.body.items[0]!.obligationIds[0]!],
          }] : [],
        },
        reviewMode: 'full',
      });
      const pairs = [
        ['accepted', 'pass'],
        ['accepted-with-approved-gaps', 'pass'],
        ['rejected', 'fail'],
        ['needs-evidence', null],
        ['method-revision-required', null],
      ] as const;

      for (const [acceptance, verdict] of pairs) {
        expect(validateReviewEvidence('dt', review(acceptance, verdict), { context: context as never })).toEqual([]);
      }
      for (const acceptance of ['accepted', 'accepted-with-approved-gaps', 'rejected', 'needs-evidence', 'method-revision-required']) {
        for (const verdict of ['pass', 'fail', null] as const) {
          const isAllowed = pairs.some(([allowedAcceptance, allowedVerdict]) => allowedAcceptance === acceptance && allowedVerdict === verdict);
          if (isAllowed) continue;
          expect(validateReviewEvidence('dt', review(acceptance, verdict), { context: context as never }))
            .toContain('[contract-v2] review acceptance and verdict do not match');
        }
      }
      expect(validateReviewEvidence('dt', review('accepted', 'pass', 'other-task'), { context: context as never }))
        .toContain('[contract-v2] review target does not match current context');
      expect(validateReviewEvidence('dt', review('accepted', 'pass', currentTarget.taskId, 'stale-code-digest'), { context: context as never }))
        .toContain('[contract-v2] review target does not match current context');
    } finally {
      await f.dispose();
    }
  });

  it('routes a plan target through the v2 context', async () => {
    const f = contractFixture();
    try {
      const context = {
        phase: 'pt', items: [], featurePushRequired: false,
        currentTarget: { taskId: 'plan-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: null },
      };
      const pt = handoff({
        artifacts_path: '/ws/plan',
        review_evidence: {
          target: { kind: 'plan', taskId: 'plan-task', policyRef: f.policy.ref, planRef: f.plan.ref },
          verdict: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [],
        },
      });
      expect(validateReviewEvidence('pt', pt, { context: context as never })).toEqual([]);
    } finally {
      await f.dispose();
    }
  });

  it('does not accept legacy-shaped evidence without review_evidence or target on the V2 path', async () => {
    const f = contractFixture();
    try {
      const context = {
        phase: 'dt', items: f.plan.body.items, featurePushRequired: f.policy.body.featurePushRequired,
        currentTarget: { taskId: 'delivery-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: f.code.inputDigest },
      };
      const options = { context: context as never };
      const legacyShaped = handoff({
        review_evidence: {
          verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 },
          diff: { files: ['src/a.ts'] }, git: { branch: 'feature/x' }, openCodeReview: { conclusion: 'pass' },
          tdd: { test_files: ['a.test.ts'], test_first: true },
        },
      });

      expect(validateReviewEvidence('dt', handoff({}), options)).toContain('[contract-v2] review_evidence missing');
      expect(validateReviewEvidence('dt', legacyShaped, options)).toContain('[contract-v2] review_evidence.target required');
    } finally {
      await f.dispose();
    }
  });
});
