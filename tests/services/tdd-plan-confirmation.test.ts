import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { diffPlanningPolicies, formatPlanningPolicyApprovalCard, requestTddPlanConfirmation, type UserQuestionsLike } from '../../src/services/tdd-plan-confirmation.js';
import type { PolicyBody } from '../../src/domain/execution-contract.js';
import { tddPlanSha256 } from '../../src/domain/tdd-plan.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
const plan = { version: 1 as const, mode: 'tdd' as const, existingRunner: { runner: 'Vitest', command: ['pnpm', 'vitest', 'run', 'tests/a.test.js'], source: 'package.json#vitest', testPattern: ['tests/**/*.test.js'], evidence: ['package.json#vitest'] } };
const request = { plan, context: { kind: 'spec-card' as const, chainId: 'ch_test', specCardId: 'sc_test', revision: 0 } };
const planningImpact = {
  tddPlan: null, tddPreflight: null, runnerScanArtifact: null,
  capabilities: {
    openspec: { layout: false, validator: 'local' as const, state: 'degraded' as const },
    skills: { installed: [], state: 'degraded' as const },
    presets: { registered: [], state: 'degraded' as const },
    mcp: { tapd: false, semble: false, codegraph: false },
    ocr: { available: false, mode: 'degraded' as const, state: 'degraded' as const },
  },
  capabilityActions: [], targetBranch: 'feature/contracts',
};
describe('multi-repository planning policy display', () => {
  const policy: PolicyBody = {
    repo: { repoDir: '/ws/a', commonGitDir: null, baselineSha: 'a'.repeat(40), baseBranch: 'master', targetBranch: 'feat/a', mergeTarget: null, executionMode: 'checkout' },
    additionalRepos: [{ repoDir: '/ws/b', commonGitDir: null, baselineSha: 'b'.repeat(40), baseBranch: 'release', targetBranch: 'feat/b', mergeTarget: 'stable', executionMode: 'in-repo-worktree', worktreeName: 'wt-b' }],
    targets: [{ id: 't1', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 't1', layer: 'unit', method: 'automated', gapId: null }],
    exactFiles: [], gaps: [], featurePushRequired: false,
  };
  const checklist = {
    spec: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: '/ws/a', dirtyFiles: [] }, files: [] },
    clarifications: [], doubts: [], sources: [], prdCollection: [],
    targetRepos: [
      { path: '/ws/a', role: 'primary', baseBranch: 'master', baselineSha: 'a'.repeat(40), targetBranch: 'feat/a', mergeTarget: null, runner: { runner: 'vitest', source: 'package.json#vitest', command: ['vitest'] }, dirtyFiles: ['a.ts'] },
      { path: '/ws/b', role: 'additional', baseBranch: 'release', baselineSha: 'b'.repeat(40), targetBranch: 'feat/b', mergeTarget: 'stable', runner: { runner: 'jest', source: 'package.json#jest', command: ['jest'] }, dirtyFiles: ['b.ts'] },
    ],
  } as never;
  function request(candidateChecklist?: unknown) {
    return { policyCandidate: policy, context: { sessionId: 's', repoDir: '/ws/a' }, sourceRefs: ['requirements.md'], impact: planningImpact, candidateChecklist } as never;
  }
  it('renders every approved repository with path, three branch semantics, baseline, runner and dirty files', () => {
    const detail = formatPlanningPolicyApprovalCard(policy, request(checklist), canonicalDigest(policy), planningImpact as never);
    expect(detail).toContain('逐仓仓库与三段分支');
    expect(detail).toContain('第 1 仓 仓库路径：\\/ws\\/a');
    expect(detail).toContain('第 1 仓 交付分支：feat\\/a');
    expect(detail).toContain('第 1 仓 合入目标：不合入');
    expect(detail).toContain('第 1 仓 测试工具：vitest');
    expect(detail).toContain('第 1 仓 已有改动文件：a\\.ts');
    expect(detail).toContain('第 2 仓 仓库路径：\\/ws\\/b');
    expect(detail).toContain('第 2 仓 基线分支：release');
    expect(detail).toContain('第 2 仓 交付分支：feat\\/b');
    expect(detail).toContain('第 2 仓 合入目标：stable');
    expect(detail).toContain('第 2 仓 基线提交：' + 'b'.repeat(40));
    expect(detail).toContain('第 2 仓 测试工具：jest');
    expect(detail).toContain('第 2 仓 已有改动文件：b\\.ts');
  });
  it('does not render an extra repository block for a legacy single-repository policy', () => {
    const single = { ...policy };
    delete (single as { additionalRepos?: unknown }).additionalRepos;
    const detail = formatPlanningPolicyApprovalCard(single, request(checklist), canonicalDigest(single), planningImpact as never);
    expect(detail).not.toContain('逐仓仓库与三段分支');
  });
  it('renders the exact approved package and the separate full gate on the approval card', () => {
    const requirement = policy.verificationRequirements[0]!;
    const candidate: PolicyBody = { ...policy,
      runnerConstraints: ['runner=go; source=go.mod; command=["go","test","-json","./..."]'],
      runnerConstraintKinds: ['user-requirement'],
      verificationRequirements: [
        { ...requirement, scope: { kind: 'go-packages', repoIndex: 0, cwd: 'service', packages: ['./internal/refund'] } },
        { ...requirement, scope: { kind: 'repository', repoIndex: 1, cwd: '.', constraintIndex: 0 } },
      ],
    };
    const detail = formatPlanningPolicyApprovalCard(candidate, request(checklist), canonicalDigest(candidate), planningImpact as never);
    expect(detail).toContain('第 1 仓；工作目录 service；实际验证目标');
    expect(detail).toContain('internal');
    expect(detail).toContain('第 2 仓；工作目录');
    expect(detail).toContain('全仓门禁，对应用户要求第 1 项');
    expect(diffPlanningPolicies(policy, candidate).map(entry => entry.after).join('\n')).toContain('全仓门禁');
  });
  it('shows the primary branch triple without a multi-repo block and distinguishes omission from null', () => {
    for (const mergeTarget of [undefined, null, 'release']) {
      const repo = { ...policy.repo, baseBranch: 'stable', targetBranch: 'stable', mergeTarget };
      const detail = formatPlanningPolicyApprovalCard({ ...policy, repo, additionalRepos: [] }, request(), '', planningImpact as never);
      expect(detail).toContain('基线分支：stable');
      expect(detail).toContain('交付分支：stable');
      expect(detail).toContain('合入目标：' + (mergeTarget === undefined ? 'stable' : mergeTarget ?? '不合入'));
      expect(detail).not.toContain('逐仓仓库与三段分支');
    }
  });
  it('reports a changed primary base and distinguishes default merge from deliver-only in supplements', () => {
    const base = { ...policy, additionalRepos: [{ ...policy.additionalRepos![0]!, baseBranch: 'stable', targetBranch: 'stable', mergeTarget: null }] };
    const { mergeTarget, ...implicit } = base.additionalRepos[0]!;
    const candidate = { ...base, repo: { ...policy.repo, baseBranch: 'release', mergeTarget: 'stable' }, additionalRepos: [implicit] };
    expect(diffPlanningPolicies(base, candidate)).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: '基线分支', before: 'master', after: 'release' }),
      expect.objectContaining({ item: '合入目标', before: '不合入', after: 'stable' }),
      expect.objectContaining({ item: '第 2 仓 合入目标', before: '不合入', after: 'stable' }),
    ]));
  });
  it('does not display runner and dirty file facts from a different repository', () => {
    const changed = { ...policy, additionalRepos: [{ ...policy.additionalRepos![0]!, repoDir: '/ws/c' }] };
    expect(() => formatPlanningPolicyApprovalCard(changed, request(checklist), '', planningImpact as never))
      .toThrow(/planning-repo-display-incomplete/);
  });
  it('fails closed when the displayed checklist has fewer repositories than the approved policy', () => {
    expect(() => formatPlanningPolicyApprovalCard(policy, request(undefined), canonicalDigest(policy), planningImpact as never))
      .toThrow(/planning-repo-display-incomplete/);
  });
});

describe('policy delta completeness', () => {
  it('shows removal of an independently granted version of the same dependency', () => {
    const base: PolicyBody = {
      repo: { repoDir: '/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/test' },
      targets: [], runnerConstraints: [], environmentEffects: [], verificationRequirements: [], exactFiles: [], gaps: [], featurePushRequired: false,
      dependencyGrants: [
        { name: 'example', requestedRange: '^1', scope: 'project-dev', installDir: '.' },
        { name: 'example', requestedRange: '^2', scope: 'project-dev', installDir: '.' },
      ],
    };
    const candidate = { ...base, dependencyGrants: [base.dependencyGrants[1]!] };
    expect(diffPlanningPolicies(base, candidate)).not.toEqual([]);
  });
  it('shows removal of one of two verification methods for the same target and layer', () => {
    const base: PolicyBody = {
      repo: { repoDir: '/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/test' },
      targets: [{ id: 'one', text: 'Outcome', mandatory: true }], runnerConstraints: [], dependencyGrants: [],
      environmentEffects: [], exactFiles: [], gaps: [], featurePushRequired: false,
      verificationRequirements: [
        { targetId: 'one', layer: 'unit', method: 'automated', gapId: null },
        { targetId: 'one', layer: 'unit', method: 'docs-only', gapId: null },
      ],
    };
    const candidate = { ...base, verificationRequirements: [base.verificationRequirements[1]!] };
    expect(diffPlanningPolicies(base, candidate)).not.toEqual([]);
  });
});

describe('scoped TDD approval', () => {
  it('routes the request to the exact executing agent', async () => {
    const agent = { session: { id: 'live-root' } };
    const ask = vi.fn<UserQuestionsLike['ask']>(async (received) => {
      expect(received.agent).toBe(agent);
      expect(received.signal).toBeInstanceOf(AbortSignal);
      return { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] };
    });
    await expect(requestTddPlanConfirmation({ ask }, request, { agent })).resolves.toMatchObject({ ok: true });
  });
  it.each(['timeout', 'caller-abort', 'already-aborted'])('cancels the outstanding question on %s', async (scenario) => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let outstanding = 0;
      let receivedSignal: AbortSignal | undefined;
      const ask: UserQuestionsLike['ask'] = async ({ signal }) => {
        receivedSignal = signal;
        outstanding++;
        try {
          return await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            if (signal?.aborted) reject(signal.reason);
          });
        } finally { outstanding--; }
      };
      if (scenario === 'already-aborted') caller.abort(new Error('cancelled'));
      const pending = requestTddPlanConfirmation({ ask }, request, { signal: caller.signal });
      if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(120000);
      else {
        caller.abort(new Error('cancelled'));
        await vi.advanceTimersByTimeAsync(120000);
      }
      await expect(pending).resolves.toMatchObject({ ok: false, reason: scenario === 'timeout' ? 'timeout' : 'cancelled' });
      expect(outstanding).toBe(0);
      if (receivedSignal) expect(receivedSignal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('binds an explicit UI answer to normalized plan and context', async () => {
    const ask = vi.fn(async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] }));
    await expect(requestTddPlanConfirmation({ ask }, request)).resolves.toEqual({ ok: true, planSha256: tddPlanSha256(plan), context: request.context });
    expect(ask.mock.calls[0]).toBeDefined();
  });
  it('waits for the answerer cancellation cleanup before settling the tool confirmation', async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let cleanedUp = false;
      let settled = false;
      const ask: UserQuestionsLike['ask'] = ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          setTimeout(() => { cleanedUp = true; reject(signal.reason); }, 25);
        }, { once: true });
      });
      const pending = requestTddPlanConfirmation({ ask }, request, { signal: caller.signal }).then(result => { settled = true; return result; });
      caller.abort(new Error('cancelled'));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
      expect(cleanedUp).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('fails closed without a service or on cancellation', async () => {
    await expect(requestTddPlanConfirmation(undefined, request)).resolves.toMatchObject({ ok: false, reason: 'service-unavailable' });
    await expect(requestTddPlanConfirmation({ ask: async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['取消并保持阻塞'] }] }) }, request)).resolves.toMatchObject({ ok: false, reason: 'declined' });
  });
  it.each([
    { answers: [] }, { answers: [{ id: 'wrong', selected: ['批准本次修订'] }] },
    { answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订', '取消并保持阻塞'] }] },
  ])('rejects malformed answers %j', async (answer) => {
    await expect(requestTddPlanConfirmation({ ask: async () => answer }, request)).resolves.toMatchObject({ ok: false, reason: 'invalid-answer' });
  });
  it('returns custom feedback without granting a TDD approval receipt', async () => {
    const ask = vi.fn<UserQuestionsLike['ask']>(async () => ({
      answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'], custom: 'Revise the verification scope first' }],
    }));
    const result = await requestTddPlanConfirmation({ ask }, request);
    expect(result).toEqual({ ok: false, reason: 'custom', userFeedback: 'Revise the verification scope first' });
    expect(result).not.toHaveProperty('planSha256');
    expect(result).not.toHaveProperty('context');
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it('rejects a null UI response as malformed rather than a timeout', async () => {
    await expect(requestTddPlanConfirmation({ ask: async () => null as never }, request)).resolves.toMatchObject({ ok: false, reason: 'invalid-answer' });
  });
  it('times out after 120 seconds', async () => {
    vi.useFakeTimers();
    try {
      const pending = requestTddPlanConfirmation({ ask: ({ signal }) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }) }, request);
      await vi.advanceTimersByTimeAsync(120000);
      await expect(pending).resolves.toMatchObject({ ok: false, reason: 'timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('returns a store-backed receipt only for the exact planning policy UI answer', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js') as typeof import('../../src/services/tdd-plan-confirmation.js') & {
      requestPlanningPolicyApproval?: (request: unknown) => Promise<unknown>;
    };
    const approve = api.requestPlanningPolicyApproval;
    expect(approve).toBeTypeOf('function');
    if (!approve) return;

    const bootstrapContent = 'export default {};\\n';
    const bootstrapDigest = createHash('sha256').update(bootstrapContent).digest('hex');
    const vitestInstallSpec = ['vitest', '^3'].join('@');
    const jsdomInstallSpec = ['jsdom', '^26'].join('@');
    const installCommand = ['npm', 'install', '--save-dev', vitestInstallSpec, jsdomInstallSpec];
    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: '/workspace/.git', baselineSha: 'base-sha', targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve **behavior** [link](https://example.invalid) ~~strike~~ https://outside.invalid user@example.invalid with ``` fence', mandatory: true }],
      runnerConstraints: ['runner=vitest; source=package.json#devDependencies.vitest; command=["npx","vitest","run","{testFile}"]'],
      runnerConstraintKinds: ['project-recommendation' as const],
      dependencyGrants: [
        { name: 'vitest', requestedRange: '^3', scope: 'project-dev', installDir: '.' },
        { name: 'jsdom', requestedRange: '^26', scope: 'project-dev', installDir: '.' },
      ],
      environmentEffects: [
        'writeFile:vitest.config.ts',
        `installCommand:${JSON.stringify(installCommand)}`,
        'Set CI=1 for verification',
      ],
      verificationRequirements: [{ targetId: 'story-1', layer: 'unit', method: 'automated', gapId: null,
        scope: { kind: 'files', repoIndex: 0, cwd: '.', files: ['tests/a.test.ts'] } }],
      exactFiles: ['tests/a.test.ts', 'vitest.config.ts', 'src/new-feature.ts'],
      gaps: [{ id: 'gap-1', targetIds: ['story-1'], reason: 'Runner is not detected', alternatives: ['Use local Vitest'], remainingRisk: 'CI may differ', environment: ['CI'] }],
      featurePushRequired: false,
    };
    const objects = new Map<string, unknown>();
    const artifactStore = {
      async putJson(value: unknown) {
        const sha256 = canonicalDigest(value);
        const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
        objects.set(ref.path, structuredClone(value));
        return ref;
      },
      async readJson(ref: { path: string }) {
        if (!objects.has(ref.path)) throw new Error('missing artifact');
        return structuredClone(objects.get(ref.path));
      },
      async putOutput() { throw new Error('not used'); },
    };
    const agent = { session: { id: 'live-main' } };
    let captured: Parameters<UserQuestionsLike['ask']>[0] | undefined;
    const ask = vi.fn<UserQuestionsLike['ask']>(async (received) => {
      captured = received;
      return { answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] };
    });

    const result = await approve({
      userQuestions: { ask }, artifactStore, policyCandidate,
      context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      sourceRefs: ['requirements.md'],
      impact: {
        tddPlan: {
          version: 1, mode: 'tdd',
          plan: {
            runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
            source: 'package.json#devDependencies.vitest', devDependencies: { vitest: '^3', jsdom: '^26' },
            writeFiles: [{ path: 'vitest.config.ts', content: bootstrapContent, sha256: bootstrapDigest }],
            testFiles: ['tests/a.test.ts'], implementationFiles: ['src/new-feature.ts'],
            testSkeleton: 'tests/a.test.ts', installCommand, probeCommand: ['npx', 'vitest', '--version'],
          },
        },
        tddPreflight: {
          ok: true, baseline: { ref: 'main', sha: 'base-sha' },
          scope: { kind: 'explicit-files', files: ['tests/a.test.ts'] },
          source: { ok: true, path: 'package.json', anchor: 'scripts.test' },
        },
        runnerScanArtifact: null,
        capabilities: {
          openspec: { layout: true, validator: 'cli', version: '1.8.0', state: 'available' },
          skills: { installed: ['policy helper [link](https://example.invalid)'], state: 'available' },
          presets: { registered: ['swarm'], state: 'available' },
          mcp: { tapd: true, semble: false, codegraph: true },
          ocr: { available: false, mode: 'degraded', state: 'degraded' },
        },
        capabilityActions: [{ kind: 'configure', target: 'mcp', servers: ['semble'] }],
        targetBranch: 'feature/contracts',
      },
      execution: { agent },
    });

    expect(captured?.agent).toBe(agent);
    expect(captured?.signal).toBeInstanceOf(AbortSignal);
    expect(captured?.questions).toHaveLength(1);
    const question = captured?.questions[0];
    const detail = question?.detail ?? '';
    expect(question?.question).toContain('请逐项核对下面列出的仓库与分支、业务目标、验证文件');
    expect(question?.question).toContain('仅批准保存该策略和清单');
    expect(question?.question).toContain('不会立即运行命令、安装依赖、推送或创建任务链');
    expect(detail).not.toContain('"policyCandidate"');
    expect(detail).not.toContain('runnerScanArtifact');
    expect(detail).not.toContain('tddPreflight');
    expect(detail).not.toContain('capabilityActions');
    expect(detail).not.toContain('runner=');
    expect(detail).not.toContain('command=');
    expect(detail).not.toContain('writeFile:');
    expect(detail).not.toContain('installCommand:');
    expect(detail).not.toContain('```');
    expect(detail).not.toContain('完整 JSON');
    expect(detail).not.toContain('"note":');
    expect(detail).toContain('仓库：\\/workspace\\/repo');
    expect(detail).toContain('版本控制数据目录：\\/workspace\\/\\.git');
    expect(detail).toContain('清单指定分支：feature\\/contracts');
    expect(detail).toContain('策略目标分支：feature\\/contracts');
    expect(detail).toContain('目标：story\\-1（必须）— Preserve \\*\\*behavior\\*\\* \\[link\\]\\(https\\:\\/\\/example\\.invalid\\) \\~\\~strike\\~\\~ https\\:\\/\\/outside\\.invalid user\\@example\\.invalid with \\`\\`\\` fence');
    expect(detail).toContain('验证方式：需先配置测试工具 vitest');
    expect(detail).toContain('测试命令：npx vitest run \\{testFile\\}');
    expect(detail).toContain('测试工具：vitest；配置依据：package\\.json\\#devDependencies\\.vitest');
    expect(detail).toContain('拟分类：项目推荐');
    expect(detail).toContain('执行命令：npx vitest run \\{testFile\\}');
    expect(detail).toContain('安装依赖的命令（本次不会执行）：npm install \\-\\-save\\-dev vitest\\@\\^3 jsdom\\@\\^26');
    expect(detail).toContain('计划写入文件：vitest\\.config\\.ts');
    expect(detail).toContain('后续安装依赖的命令（本次不会执行）：npm install \\-\\-save\\-dev vitest\\@\\^3 jsdom\\@\\^26');
    expect(detail).toContain('其他环境变化（原文）：Set CI\\=1 for verification');
    expect(detail).toContain('环境复检：通过');
    expect(detail).toContain('基线提交：base\\-sha');
    expect(detail).toContain('测试范围：tests\\/a\\.test\\.ts');
    expect(detail).toContain('实际验证目标 tests\\/a\\.test\\.ts');
    expect(detail).toContain('自动化测试工具检查：未附加已保存的扫描报告');
    expect(detail).toContain('需求规范工具（OpenSpec）：可用');
    expect(detail).toContain('可用技能：policy helper \\[link\\]\\(https\\:\\/\\/example\\.invalid\\)');
    expect(detail).toContain('外部系统连接：TAPD 可用；Semble 未配置；CodeGraph 可用');
    expect(detail).toContain('文档识别能力（OCR）：未安装');
    expect(detail).toContain('需要连接外部系统：Semble');
    expect(detail).toContain('requirements\\.md');
    expect(detail).toContain('推送：不推送');
    expect(detail).toContain('范围外：策略未提供单独的范围外条目');
    expect(detail).toContain('本次批准只保存这份执行策略与需求清单');
    expect(detail).toContain('不会运行命令或安装依赖');
    expect(detail).toContain('仍需通过批准后的环境复检和门禁');
    expect(detail).toContain('拒绝或取消后');
    expect(detail).toContain(canonicalDigest(policyCandidate));
    expect(result).toMatchObject({ ok: true, receipt: {
      candidateDigest: canonicalDigest(policyCandidate), source: 'userQuestions', decision: 'approved',
      context: { kind: 'planning', sessionId: 'session_main', repoDir: '/workspace/repo' },
    }, approvalRef: expect.any(String), policy: { body: policyCandidate, previous: null } });
    expect(ask).toHaveBeenCalledTimes(1);
    const approvalRef = JSON.parse((result as { approvalRef: string }).approvalRef) as { path: string };
    expect(await artifactStore.readJson(approvalRef)).toEqual({
      version: 1, kind: 'planning-policy-approval', receipt: (result as { receipt: unknown }).receipt,
      runnerScanRef: null, runnerScanDigest: null,
    });
  });

  it('does not persist a policy receipt after cancellation, malformed answer, or store absence', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js') as typeof import('../../src/services/tdd-plan-confirmation.js') & {
      requestPlanningPolicyApproval?: (request: unknown) => Promise<unknown>;
    };
    const approve = api.requestPlanningPolicyApproval;
    expect(approve).toBeTypeOf('function');
    if (!approve) return;

    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
    const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
    for (const answer of [
      { answers: [{ id: 'planning-policy-approval', selected: ['取消并保持阻塞'] }] },
      { answers: [{ id: 'wrong', selected: ['批准该执行策略'] }] },
    ]) {
      const result = await approve({
        userQuestions: { ask: async () => answer }, artifactStore, policyCandidate,
        context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, impact: planningImpact,
        execution: { agent: { session: { id: 'live-main' } } },
      });
      expect(result).toMatchObject({ ok: false });
    }
    const unavailable = await approve({
      userQuestions: { ask: async () => ({ answers: [] }) }, artifactStore: undefined, policyCandidate,
      context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      execution: { agent: { session: { id: 'live-main' } } },
    });
    expect(unavailable).toMatchObject({ ok: false });
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(['caller-cancel', 'timeout', 'timeout-uncooperative'] as const)('keeps planning approval fail-closed after %s', async (scenario) => {
    vi.useFakeTimers();
    try {
      const policyCandidate = {
        repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
      const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
      const caller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const ask = vi.fn<UserQuestionsLike['ask']>(({ signal }) => new Promise((_resolve, reject) => {
        receivedSignal = signal;
        if (scenario !== 'timeout-uncooperative') signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const pending = (await import('../../src/services/tdd-plan-confirmation.js')).requestPlanningPolicyApproval({
        userQuestions: { ask }, artifactStore, policyCandidate,
        context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
        impact: planningImpact, sourceRefs: ['requirements.md'], execution: { agent: { session: { id: 'live-main' } }, signal: caller.signal },
      });
      if (scenario === 'caller-cancel') caller.abort(new Error('caller cancelled'));
      else await vi.advanceTimersByTimeAsync(300_000);
      const outcome = await Promise.race([pending, Promise.resolve('unsettled')]);
      if (scenario === 'timeout-uncooperative') expect(outcome).toMatchObject({ ok: false, reason: 'pending' });
      else await expect(pending).resolves.toMatchObject({ ok: false, reason: scenario === 'timeout' ? 'pending' : 'cancelled' });
      expect(receivedSignal?.aborted).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does not create a receipt when the UI service or artifact write fails', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js');
    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
      runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
      exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const writes = vi.fn(async () => { throw new Error('durable store unavailable'); });
    const artifactStore = { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } };
    const base = {
      artifactStore, policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' },
      impact: planningImpact, sourceRefs: ['requirements.md'], execution: { agent: { session: { id: 'live-main' } } },
    };
    await expect(api.requestPlanningPolicyApproval({ ...base, userQuestions: { ask: async () => { throw new Error('UI service failed'); } } }))
      .resolves.toMatchObject({ ok: false, reason: 'service-unavailable' });
    await expect(api.requestPlanningPolicyApproval({ ...base, userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }) } }))
      .resolves.toMatchObject({ ok: false, reason: 'store-failed' });
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'nested non-JSON value', candidate: { repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' }, targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }], runnerConstraints: [undefined as unknown as string], dependencyGrants: [], environmentEffects: [], verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false }, path: 'runnerConstraints[0]', reason: 'Undefined is not a JSON value' },
    { label: 'invalid root type', candidate: null, path: '$', reason: 'Expected a plain PolicyBody object' },
  ])('returns a safe path and reason for $label without asking or storing', async ({ candidate, path, reason }) => {
    const api = await import('../../src/services/tdd-plan-confirmation.js');
    const ask = vi.fn<UserQuestionsLike['ask']>(async () => ({ answers: [] }));
    const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
    const result = await api.requestPlanningPolicyApproval({
      userQuestions: { ask }, artifactStore: { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } },
      policyCandidate: candidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, sourceRefs: ['requirements.md'],
      execution: { agent: { session: { id: 'live-main' } } },
    });
    expect(result).toMatchObject({ ok: false, reason: 'invalid-candidate', diagnostic: { paths: [path], nextAction: expect.stringContaining(reason) } });
    expect(ask).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'missing', impact: undefined },
    { label: 'null', impact: null },
    { label: 'empty object', impact: {} },
    { label: 'incomplete server object', impact: { tddPlan: null, tddPreflight: null, runnerScanArtifact: null, capabilities: {}, capabilityActions: [] } },
  ])('requires complete server impact facts ($label) before asking for policy approval', async ({ impact }) => {
    const api = await import('../../src/services/tdd-plan-confirmation.js');
    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const ask = vi.fn<UserQuestionsLike['ask']>(async () => ({ answers: [] }));
    const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
    const result = await api.requestPlanningPolicyApproval({
      userQuestions: { ask }, artifactStore: { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } },
      policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, impact, sourceRefs: ['requirements.md'],
      execution: { agent: { session: { id: 'live-main' } } },
    });
    expect(result).toMatchObject({ ok: false, reason: 'invalid-impact', diagnostic: { paths: ['impact'] } });
    expect(ask).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it('ignores an affirmative answer that arrives after cancellation', async () => {
    const api = await import('../../src/services/tdd-plan-confirmation.js');
    const policyCandidate = {
      repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
      targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
      verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false,
    };
    const caller = new AbortController();
    let answer!: (value: { answers: Array<{ id: string; selected: string[] }> }) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const ask = vi.fn<UserQuestionsLike['ask']>(() => {
      began();
      return new Promise(resolve => { answer = resolve; });
    });
    const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
    const pending = api.requestPlanningPolicyApproval({
      userQuestions: { ask }, artifactStore: { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } },
      policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, impact: planningImpact, sourceRefs: ['requirements.md'],
      execution: { agent: { session: { id: 'live-main' } }, signal: caller.signal },
    });
    await started;
    caller.abort(new Error('caller cancelled'));
    answer({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] });
    await expect(pending).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    expect(writes).not.toHaveBeenCalled();
  });

  it.each([
    { stage: 'put' as const, cause: 'timeout' as const, reason: 'pending' as const },
    { stage: 'readback' as const, cause: 'timeout' as const, reason: 'pending' as const },
    { stage: 'put' as const, cause: 'caller abort' as const, reason: 'cancelled' as const },
    { stage: 'readback' as const, cause: 'caller abort' as const, reason: 'cancelled' as const },
  ])('does not return approval after $cause during artifact $stage', async ({ stage, cause, reason }) => {
    vi.useFakeTimers();
    try {
      const api = await import('../../src/services/tdd-plan-confirmation.js');
      const policyCandidate = {
        repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }], runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }], exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const caller = new AbortController();
      const objects = new Map<string, unknown>();
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      let release!: () => void;
      const delay = new Promise<void>(resolve => { release = resolve; });
      const putJson = vi.fn(async (value: unknown) => {
        const digest = canonicalDigest(value);
        const ref = { path: `objects/${digest}.json`, sha256: digest, mediaType: 'application/json', complete: true };
        objects.set(ref.path, structuredClone(value));
        if (stage === 'put') { markStarted(); await delay; }
        return ref;
      });
      const readJson = vi.fn(async (ref: { path: string }) => {
        if (stage === 'readback') { markStarted(); await delay; }
        return structuredClone(objects.get(ref.path));
      });
      const pending = api.requestPlanningPolicyApproval({
        userQuestions: { ask: async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['批准该执行策略'] }] }) },
        artifactStore: { putJson, readJson, putOutput: async () => { throw new Error('not used'); } },
        policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, impact: planningImpact, sourceRefs: ['requirements.md'],
        execution: { agent: { session: { id: 'live-main' } }, signal: caller.signal },
      });
      let settled = false;
      void pending.then(() => { settled = true; });
      await started;
      if (cause === 'timeout') await vi.advanceTimersByTimeAsync(300_000);
      else caller.abort(new Error('caller cancelled'));
      await Promise.resolve();
      await Promise.resolve();
      const settledBeforeStoreRelease = settled;
      release();
      await expect(pending).resolves.toMatchObject({ ok: false, reason });
      expect(settledBeforeStoreRelease).toBe(true);
      expect(putJson).toHaveBeenCalledTimes(1);
      if (stage === 'put') expect(readJson).not.toHaveBeenCalled();
      else expect(readJson).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('planning policy chat continuation', () => {
  it('returns a readable pending confirmation after the approval wait times out without writing a receipt', async () => {
    vi.useFakeTimers();
    try {
      const api = await import('../../src/services/tdd-plan-confirmation.js');
      const policyCandidate = {
        repo: { repoDir: '/workspace/repo', commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
        targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }], runnerConstraints: [], dependencyGrants: [],
        environmentEffects: [], verificationRequirements: [{ targetId: 'story-1', layer: 'docs', method: 'docs-only', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      };
      const writes = vi.fn(async () => ({ path: 'objects/a.json', sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true }));
      const caller = new AbortController();
      const ask: UserQuestionsLike['ask'] = ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const pending = api.requestPlanningPolicyApproval({
        userQuestions: { ask }, artifactStore: { putJson: writes, readJson: async () => ({}), putOutput: async () => { throw new Error('not used'); } },
        policyCandidate, context: { sessionId: 'session_main', repoDir: '/workspace/repo' }, impact: planningImpact,
        sourceRefs: ['requirements.md'], execution: { agent: { session: { id: 'live-main' } }, signal: caller.signal, callId: 'save-call-1' } as never,
      });
      await vi.advanceTimersByTimeAsync(300_000);
      const result = await pending;
      expect(result).toMatchObject({ ok: false, reason: 'pending', continuation: {
        candidateDigest: canonicalDigest(policyCandidate), confirmationPhrase: '确认本次策略',
      } });
      expect((result as { continuation?: { displayText?: string } }).continuation?.displayText).toContain('仓库');
      expect((result as { continuation?: { displayText?: string } }).continuation?.displayText).toContain('未批准');
      expect(writes).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
