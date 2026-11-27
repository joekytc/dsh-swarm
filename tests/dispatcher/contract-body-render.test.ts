import { describe, expect, it } from 'vitest';
import { parseContractBody, renderContractBody } from '../../src/dispatcher/contract-body-render.js';

const policyBody = {
  repo: {
    repoDir: '/repo/work',
    commonGitDir: null,
    baselineSha: 'e6b5ab3dad869f3a647390be14db779285d63b67',
    targetBranch: 'feat/1093189',
  },
  targets: [
    { id: 'story-1', text: '编辑新客户应答时可任意跨主体多选企微号并保存生效（拍板B）', mandatory: true },
    { id: 'story-2', text: '创建群发可选账号类型企微号/客服号默认企微号', mandatory: true },
  ],
  runnerConstraints: ['runner=vitest; source=package.json#scripts.test:run; command=["pnpm","test:run","{testFile}"]'],
  runnerConstraintKinds: ['project-recommendation'],
  dependencyGrants: [],
  environmentEffects: [],
  verificationRequirements: [
    { targetId: 'story-1', layer: 'acceptance', method: 'automated', gapId: null },
  ],
  exactFiles: [],
  gaps: [],
  featurePushRequired: false,
};

const planBody = {
  items: [
    {
      id: 'plan-story-1',
      obligationIds: ['story-1'],
      targetIds: ['story-1'],
      method: 'automated',
      layer: 'acceptance',
      runner: 'vitest',
      argv: ['pnpm', 'test:run', 'tests/wecomButler/customerOperation/customerOperation.test.js'],
      cwd: '.',
      sourceRefs: ['src/views/wecomButler/customerOperation/CustomerOperationConfig.vue', '企微管家-V1.3-前端对接.md'],
      selection: { kind: 'files', values: ['tests/wecomButler/customerOperation/customerOperation.test.js'] },
      expectedAssertions: ['编辑态企微号选择器无 disabled 可重选', '跨主体 A/B 同时选中不被 corp_type 过滤'],
      evidenceRequirements: ['pnpm test:run 输出'],
      gapId: null,
    },
  ],
  constraintEvidence: [
    { constraintIndex: 0, sourceRefs: ['package.json:10-11'], explanation: 'runner=vitest 逐字沿用批准 tddPlan' },
  ],
  artifactRefs: [
    {
      path: '/repo/work/openspec/changes/optimize-wecom-butler-v13/proposal.md',
      sha256: 'fc2f2083a44929d72beedf9504efa2f520f7cbceeef87f5cceae9a413e45295a',
      mediaType: 'text/markdown',
      complete: true,
    },
  ],
  bootstrap: [],
  dependencies: [],
  policyRef: { id: 'policy-x', revision: 1, digest: 'a'.repeat(64) },
};

describe('compact contract body rendering', () => {
  it('round-trips the approved policy body without losing a field', () => {
    expect(parseContractBody(renderContractBody(policyBody))).toEqual(policyBody);
  });

  it('round-trips the adopted plan body without losing a field', () => {
    expect(parseContractBody(renderContractBody(planBody))).toEqual(planBody);
  });

  it('keeps every execution fact of a plan item readable', () => {
    const rendered = renderContractBody(planBody);
    for (const fact of [
      'plan-story-1', 'story-1', 'automated', 'acceptance', 'vitest',
      'pnpm', 'tests/wecomButler/customerOperation/customerOperation.test.js',
      'src/views/wecomButler/customerOperation/CustomerOperationConfig.vue',
      '编辑态企微号选择器无 disabled 可重选',
      'package.json:10-11',
      'fc2f2083a44929d72beedf9504efa2f520f7cbceeef87f5cceae9a413e45295a',
      'a'.repeat(64),
    ]) {
      expect(rendered).toContain(fact);
    }
  });

  it('is shorter than a JSON dump of the same body', () => {
    const rendered = renderContractBody(planBody).length;
    expect(rendered).toBeLessThan(JSON.stringify(planBody).length);
  });

  it('keeps a string that contains the field separators unambiguous', () => {
    const tricky = { note: 'a; b = c, d [e] {f}', plain: 'text without separators' };
    expect(parseContractBody(renderContractBody(tricky))).toEqual(tricky);
  });

  it('keeps a string that looks like a JSON scalar a string', () => {
    const tricky = { count: '42', flag: 'true', empty: '' };
    expect(parseContractBody(renderContractBody(tricky))).toEqual(tricky);
  });
});
