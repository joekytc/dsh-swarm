import { describe, it, expect } from 'vitest';
import { validateReviewEvidence } from '../../src/domain/review-evidence.js';
import type { Handoff } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';

function handoff(meta: Record<string, unknown>): Handoff {
  return { summary: 'review', metadata: meta, completedAt: 1 };
}

describe('validateReviewEvidence', () => {
  it('PT validator requires verdict+issues+plan structure; DT requires test/build/diff/git/ocr', () => {
    // 缺 evidence → 返回缺失清单
    expect(validateReviewEvidence('pt', handoff({}))).toEqual(['review_evidence missing']);
    expect(validateReviewEvidence('dt', handoff({}))).toEqual(['review_evidence missing']);
    // PT 缺 verdict/issues/plan 结构
    const ptPartial = validateReviewEvidence('pt', handoff({
      review_evidence: { verdict: 'pass', issues: [] },
    }));
    expect(ptPartial).toContain('metadata.artifacts_path (被评审计划的 openspec 目录绝对路径，继承被评审 P 卡) 或 review_evidence.reviewPage');
    // DT 缺 test/diff/git/ocr
    const dtPartial = validateReviewEvidence('dt', handoff({
      review_evidence: { verdict: 'pass', issues: [] },
    }));
    expect(dtPartial).toContain('review_evidence.test');
    expect(dtPartial).toContain('review_evidence.diff (non-empty)');
    expect(dtPartial).toContain('review_evidence.git');
    expect(dtPartial).toContain('review_evidence.openCodeReview (ocr/fallback)');
    // DT test 缺失→报 test；有 test 但 exit!=0 且 verdict=pass → 报 test (exit 0)
    const dtBadTest = validateReviewEvidence('dt', handoff({
      review_evidence: { verdict: 'pass', issues: [], test: { exit: 1 }, diff: { files: ['a'] }, git: { branch: 'x' }, openCodeReview: { conclusion: 'pass' } },
    }));
    expect(dtBadTest).toContain('review_evidence.test.exit 必须为数字 0（键名 exit，非 exit_code；pass 门槛）');
    // fail 评审：test 字段存在即可（不必 exit 0）
    const dtFailOk = validateReviewEvidence('dt', handoff({
      review_evidence: { verdict: 'fail', issues: [{ severity: 'high', title: 'x', detail: 'y', refs: ['1.1'], resolved: false }], test: { exit: 1, runner: 'vitest' }, build: { exit: 1 }, lint: { exit: 1 }, diff: { files: ['a'] }, git: { branch: 'x' }, openCodeReview: { conclusion: 'fail' }, tdd: { test_files: ['a.test.ts'], test_first: false } },
    }));
    expect(dtFailOk).toEqual([]);
  });

  it('DT must explicitly approve an unavailable TDD plan', () => {
    const base = {
      verdict: 'pass', issues: [],
      test: { exit: 0, total: 1, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 },
      diff: { files: ['a.ts'] }, git: { branch: 'x' }, openCodeReview: { conclusion: 'pass' },
      tdd: { test_files: ['a.ts'], test_first: true },
    };
    const without = validateReviewEvidence('dt', handoff({ review_evidence: base }), false, null, true);
    expect(without).toContain('review_evidence.tddUnavailableApproved 必须为 true（D 的冻结计划为 unavailable，需 DT 显式审批）');
    const withFlag = validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tddUnavailableApproved: true } }), false, null, true);
    expect(withFlag).toEqual([]);
  });

  it('complete valid evidence returns empty list', () => {
    const ptOk = handoff({
      artifacts_path: '/ws/plan.md',
      review_evidence: { verdict: 'pass', issues: [] },
    });
    expect(validateReviewEvidence('pt', ptOk)).toEqual([]);
    const dtOk = handoff({
      review_evidence: {
        verdict: 'pass',
        issues: [{ severity: 'low', title: 'nits', detail: 'minor', resolved: true }],
        test: { exit: 0, total: 10, runner: 'vitest' },
        build: { exit: 0 },
        lint: { exit: 0 },
        diff: { files: ['a.ts'] },
        git: { branch: 'feature/x', commit: 'abc' },
        openCodeReview: { conclusion: 'pass', tool: 'ocr' },
        tdd: { test_files: ['a.ts'], test_first: true },
      },
    });
    expect(validateReviewEvidence('dt', dtOk)).toEqual([]);
  });

  it('DT: TDD 硬要求——代码变更缺 tdd / skipped 缺 reason / pass 但 test_first!=true → missing', () => {
    const base = {
      verdict: 'pass' as const, issues: [],
      test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 },
      diff: { files: ['a.ts', 'a.test.ts'] }, git: { branch: 'feature/x', commit: 'abc' },
      openCodeReview: { conclusion: 'pass', tool: 'ocr' },
    };
    // 缺 tdd 块
    expect(validateReviewEvidence('dt', handoff({ review_evidence: base }))).toContain('review_evidence.tdd');
    // skipped 缺 reason
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tdd: { skipped: {} } } }))).toContain('review_evidence.tdd (skipped.reason)');
    // 无 skipped 但 test_files 空
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tdd: { test_files: [], test_first: true } } }))).toContain('review_evidence.tdd (test_files)');
    // pass 但 test_first!=true
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tdd: { test_files: ['a.test.ts'], test_first: false } } }))).toContain('review_evidence.tdd (test_first=true)');
    // 合法
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tdd: { test_files: ['a.test.ts'], test_first: true } } }))).toEqual([]);
    // fail 评审允许 test_first=false（如实记录违规）
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, verdict: 'fail', tdd: { test_files: ['a.test.ts'], test_first: false } } }))).toEqual([]);
    // runner 必须为 vitest：无 runner（test: { exit: 0 }）→ missing（dRunner 缺省 = 回落 vitest）
    const noRunner = validateReviewEvidence('dt', handoff({ review_evidence: { ...base, test: { exit: 0 }, tdd: { test_files: ['a.test.ts'], test_first: true } } }));
    expect(noRunner).toHaveLength(1);
    expect(noRunner[0]).toContain("review_evidence.test.runner 必须为 'vitest'");
    expect(noRunner[0]).toContain('实际值=(缺失)');
    // runner=jest → missing（文案带实际值）
    const jestRunner = validateReviewEvidence('dt', handoff({ review_evidence: { ...base, test: { exit: 0, runner: 'jest' }, tdd: { test_files: ['a.test.ts'], test_first: true } } }));
    expect(jestRunner).toHaveLength(1);
    expect(jestRunner[0]).toContain("review_evidence.test.runner 必须为 'vitest'");
    expect(jestRunner[0]).toContain('实际值="jest"');
    // skipped 合法分支（doc-only，base 带 runner=vitest）→ 完整通过
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, tdd: { skipped: { reason: 'doc-only' } } } }))).toEqual([]);
  });

  it('T8 DT 一致性：test.runner 必须等于 D 声明的 tdd.runner（dRunner 通道）；无声明回落 vitest', () => {
    const base = {
      verdict: 'pass' as const, issues: [],
      build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['store.go'] },
      git: { branch: 'feat/x' }, openCodeReview: { conclusion: 'pass' },
      tdd: { test_files: ['internal/store/store_test.go'], test_first: true },
    };
    const ev = (runner: unknown) => handoff({ review_evidence: { ...base, test: { exit: 0, runner } } });
    // D 声明 go-unit、DT 写 vitest → 拒，文案含期望值与实际值（agent 一轮自纠）
    const mismatch = validateReviewEvidence('dt', ev('vitest'), undefined, 'go-unit');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]).toContain("必须为 'go-unit'");
    expect(mismatch[0]).toContain('须等于 D 卡声明的 tdd.runner');
    expect(mismatch[0]).toContain('实际值="vitest"');
    // 一致 → 通过
    expect(validateReviewEvidence('dt', ev('go-unit'), undefined, 'go-unit')).toEqual([]);
    expect(validateReviewEvidence('dt', ev('go-unit'), undefined, '  go-unit  ')).toEqual([]); // trim 后比对
    // C7 回落：dRunner 为 null/undefined/纯空白 → 仍按 vitest 校验（现网兼容）
    expect(validateReviewEvidence('dt', ev('vitest'), undefined, null)).toEqual([]);
    expect(validateReviewEvidence('dt', ev('vitest'), undefined, '   ')).toEqual([]);
    const fallbackMismatch = validateReviewEvidence('dt', ev('go-unit'), undefined, null);
    expect(fallbackMismatch).toHaveLength(1);
    expect(fallbackMismatch[0]).toContain("必须为 'vitest'");
    expect(fallbackMismatch[0]).toContain('实际值="go-unit"');
    // PT 不适用 runner 通道（dRunner 传入也不影响 PT 分支）
    expect(validateReviewEvidence('pt', handoff({ artifacts_path: '/p.md', review_evidence: { verdict: 'pass', issues: [] } }), undefined, 'go-unit')).toEqual([]);
  });

  it('DT: lint 口径对齐 build——null/标量拒收，对象通过（PR1 堵 lint:null 溜闸）', () => {
    const base = {
      verdict: 'pass' as const, issues: [],
      test: { exit: 0, runner: 'vitest' }, build: { exit: 0 },
      diff: { files: ['a.ts', 'a.test.ts'] }, git: { branch: 'feature/x', commit: 'abc' },
      openCodeReview: { conclusion: 'pass', tool: 'ocr' },
      tdd: { test_files: ['a.test.ts'], test_first: true },
    };
    // lint=null → missing（PR1 堵口）
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, lint: null } }))).toContain('review_evidence.lint');
    // lint='ok' 字符串 → missing
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, lint: 'ok' } }))).toContain('review_evidence.lint');
    // lint=0 数字 → missing
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, lint: 0 } }))).toContain('review_evidence.lint');
    // lint={exit:0} 对象 → 通过
    expect(validateReviewEvidence('dt', handoff({ review_evidence: { ...base, lint: { exit: 0 } } }))).toEqual([]);
  });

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
    }), false, undefined, false, {
      executionContractVersion: 2,
      contextUnavailableReason: '[contract-v2] current review context unavailable: T09 binding is not available',
    } as never);
    expect(missing).toContain('[contract-v2] current review context unavailable: T09 binding is not available');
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
      const validateV2 = validateReviewEvidence as unknown as (
        role: 'pt' | 'dt', handoff: Handoff, requireIssueRefs?: boolean, dRunner?: string | null,
        requireTddUnavailableApproval?: boolean, options?: unknown,
      ) => string[];
      const review = (acceptance: string, verdict: string | null, taskId = currentTarget.taskId, codeDigest = currentTarget.codeDigest) => handoff({
        review_evidence: {
          target: { kind: 'delivery', taskId, policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest },
          verdict, acceptance,
          evidenceRefs: acceptance === 'needs-evidence' ? [] : ['evidence:review-result'],
          gaps: acceptance === 'accepted-with-approved-gaps' ? ['gap:approved'] : [],
          issues: [],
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
        expect(validateV2('dt', review(acceptance, verdict), false, undefined, false, { executionContractVersion: 2, context })).toEqual([]);
      }
      for (const acceptance of ['accepted', 'accepted-with-approved-gaps', 'rejected', 'needs-evidence', 'method-revision-required']) {
        for (const verdict of ['pass', 'fail', null] as const) {
          const isAllowed = pairs.some(([allowedAcceptance, allowedVerdict]) => allowedAcceptance === acceptance && allowedVerdict === verdict);
          if (isAllowed) continue;
          expect(validateV2('dt', review(acceptance, verdict), false, undefined, false, { executionContractVersion: 2, context })).toContain('[contract-v2] review acceptance and verdict do not match');
        }
      }
      expect(validateV2('dt', review('accepted', 'pass', 'other-task'), false, undefined, false, { executionContractVersion: 2, context })).toContain('[contract-v2] review target does not match current context');
      expect(validateV2('dt', review('accepted', 'pass', currentTarget.taskId, 'stale-code-digest'), false, undefined, false, { executionContractVersion: 2, context })).toContain('[contract-v2] review target does not match current context');
    } finally {
      await f.dispose();
    }
  });

  it('routes a plan target through v2 context while legacy reviews remain on the legacy path', async () => {
    const f = contractFixture();
    try {
      const context = {
        phase: 'pt', items: [], featurePushRequired: false,
        currentTarget: { taskId: 'plan-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: null },
      };
      const validateV2 = validateReviewEvidence as unknown as (
        role: 'pt' | 'dt', handoff: Handoff, requireIssueRefs?: boolean, dRunner?: string | null,
        requireTddUnavailableApproval?: boolean, options?: unknown,
      ) => string[];
      const pt = handoff({
        artifacts_path: '/ws/plan',
        review_evidence: {
          target: { kind: 'plan', taskId: 'plan-task', policyRef: f.policy.ref, planRef: f.plan.ref },
          verdict: 'needs-evidence', evidenceRefs: [], gaps: [], issues: [],
        },
      });
      expect(validateV2('pt', pt, false, undefined, false, { executionContractVersion: 2, context })).toEqual([]);

      // Existing v1 metadata has no target discriminator and must retain its historical PT acceptance.
      expect(validateReviewEvidence('pt', handoff({ artifacts_path: '/p.md', review_evidence: { verdict: 'pass', issues: [] } }))).toEqual([]);
    } finally {
      await f.dispose();
    }
  });

  it('does not let an explicitly v2 call fall through to legacy-shaped evidence without review_evidence or target', async () => {
    const f = contractFixture();
    try {
      const context = {
        phase: 'dt', items: f.plan.body.items, featurePushRequired: f.policy.body.featurePushRequired,
        currentTarget: { taskId: 'delivery-task', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: f.code.inputDigest },
      };
      const options = { executionContractVersion: 2, context };
      const validateExplicit = validateReviewEvidence as unknown as (
        role: 'pt' | 'dt', handoff: Handoff, requireIssueRefs?: boolean, dRunner?: string | null,
        requireTddUnavailableApproval?: boolean, options?: unknown,
      ) => string[];
      const legacyShaped = handoff({
        review_evidence: {
          verdict: 'pass', issues: [], test: { exit: 0, runner: 'vitest' }, build: { exit: 0 }, lint: { exit: 0 },
          diff: { files: ['src/a.ts'] }, git: { branch: 'feature/x' }, openCodeReview: { conclusion: 'pass' },
          tdd: { test_files: ['a.test.ts'], test_first: true },
        },
      });

      expect(validateExplicit('dt', handoff({}), false, undefined, false, options)).toContain('[contract-v2] review_evidence missing');
      expect(validateExplicit('dt', legacyShaped, false, undefined, false, options)).toContain('[contract-v2] review_evidence.target required');
      expect(validateReviewEvidence('dt', legacyShaped)).toEqual([]);
      expect(validateExplicit('dt', legacyShaped, false, undefined, false, { executionContractVersion: 1 })).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
});
