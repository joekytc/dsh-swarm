import { describe, expect, it } from 'vitest';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import { renderContractBasisBody, resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { parseContractBody, renderContractBody } from '../../src/dispatcher/contract-body-render.js';
import { buildContractTools } from '../../src/tools/contract-tools.js';
import { promptAttentionCorpus } from '../helpers/prompt-attention-corpus.js';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';

const POLICY_DIGEST = 'a'.repeat(64);
const PLAN_DIGEST = 'b'.repeat(64);

const policyBody = {
  repo: { repoDir: '/repo/work', commonGitDir: null, baselineSha: 'c'.repeat(40), targetBranch: 'feat/1' },
  targets: [{ id: 'story-1', text: 'target one', mandatory: true }],
  runnerConstraints: ['runner=vitest'],
  runnerConstraintKinds: ['project-recommendation'],
  dependencyGrants: [],
  environmentEffects: [],
  verificationRequirements: [{ targetId: 'story-1', layer: 'acceptance', method: 'automated', gapId: null }],
  exactFiles: [],
  gaps: [],
  featurePushRequired: false,
};

const planBody = {
  items: [{
    id: 'plan-story-1',
    obligationIds: ['story-1'],
    targetIds: ['story-1'],
    method: 'automated',
    layer: 'acceptance',
    runner: 'vitest',
    argv: ['pnpm', 'test:run', 'tests/current.test.ts'],
    cwd: '.',
    sourceRefs: ['src/current.vue'],
    selection: { kind: 'files', values: ['tests/current.test.ts'] },
    expectedAssertions: ['current behavior remains valid'],
    evidenceRequirements: ['pnpm test:run output'],
    gapId: null,
  }],
  constraintEvidence: [{ constraintIndex: 0, sourceRefs: ['package.json:10-11'], explanation: 'approved runner constraint' }],
  artifactRefs: [{ path: '/repo/work/openspec/changes/current/proposal.md', sha256: 'd'.repeat(64), mediaType: 'text/markdown', complete: true }],
  bootstrap: [],
  dependencies: [],
  policyRef: { id: 'policy-x', revision: 1, digest: POLICY_DIGEST },
};

function authorityBasis() {
  return [
    {
      id: 'policy:policy-x',
      text: `Approved active policy ref=policy-x@1 digest=${POLICY_DIGEST}; body=${renderContractBody(policyBody)}`,
      sourceRefs: [],
      producer: 'user' as const,
      status: 'current' as const,
    },
    {
      id: 'plan:plan-y',
      text: `Adopted active plan ref=plan-y@2 digest=${PLAN_DIGEST}; items=1; artifactRefs=1; constraintEvidence=1; body=${renderContractBody(planBody)}`,
      sourceRefs: [],
      producer: 'agent' as const,
      status: 'current' as const,
    },
  ];
}

function w2View() {
  const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'initial')!;
  return { ...cell.view, basis: authorityBasis() };
}

const contractBody = [
  '## 依据与边界',
  '- 生效策略 policy:policy-x@1:' + POLICY_DIGEST + '（revision=1; 7 targets 全 mandatory）',
  '- 当前计划已采纳：plan.disposition=adopted; active adopted plan ref=plan-y@2:' + PLAN_DIGEST + '；bootstrap=[]; dependencies=[]',
  '- 计划 1 项（plan-story-1..1）：',
  '  - plan-story-1：pnpm test:run tests/current.test.js',
  '- 计划产物 1 份（artifactRefs，均 complete=true）：proposal.md',
  '- constraintEvidence[0]：runner=vitest、pnpm test:run {testFile} 逐字沿用批准 tddPlan（package.json:10-11）',
  '- 边界：unknown/missing facts 保持显式；targetBranch=feat/1093189',
  '## 交付与受阻处理',
  '- W2 阶段交付：按本轮 W 角色合同发布当前采纳计划。',
  '- delivery rules: none applicable；条件路由无命中约束、绑定完整。',
  '- 受阻处理：creation outcome unknown 时先检查 persisted tasks 再重试，不重复请求。',
].join('\n');

describe('single authority for the contract facts', () => {
  it('drops the natural-language contract copy from the task body', () => {
    const prompt = renderRoleContractDetailed(w2View(), {
      task: { title: 'W2 publish', body: contractBody, status: 'running' },
    }).text;
    expect(prompt).not.toContain('生效策略 policy:policy-x@1:');
    expect(prompt).not.toContain('当前计划已采纳：');
    expect(prompt).not.toContain('计划 1 项');
    expect(prompt).not.toContain('plan-story-1：pnpm test:run tests/current.test.js');
    expect(prompt).not.toContain('计划产物 1 份');
    expect(prompt).not.toContain('constraintEvidence[0]：runner=vitest');
    expect(prompt).not.toContain('delivery rules: none applicable');
  });

  it('keeps every task-only fact of the body', () => {
    const prompt = renderRoleContractDetailed(w2View(), {
      task: { title: 'W2 publish', body: contractBody, status: 'running' },
    }).text;
    expect(prompt).toContain('- 边界：unknown/missing facts 保持显式；targetBranch=feat/1093189');
    expect(prompt).toContain('- W2 阶段交付：按本轮 W 角色合同发布当前采纳计划。');
    expect(prompt).toContain('- 受阻处理：creation outcome unknown 时先检查 persisted tasks 再重试，不重复请求。');
  });

  it('keeps a body line that names another policy or plan', () => {
    const other = contractBody
      .replace('policy:policy-x@1:' + POLICY_DIGEST, 'policy:policy-old@3:' + 'e'.repeat(64))
      .replace('plan-y@2:' + PLAN_DIGEST, 'plan-old@9:' + 'f'.repeat(64));
    const prompt = renderRoleContractDetailed(w2View(), {
      task: { title: 'W2 publish', body: other, status: 'running' },
    }).text;
    expect(prompt).toContain('生效策略 policy:policy-old@3:');
    expect(prompt).toContain('当前计划已采纳：');
  });

  it('keeps the plan block when the item count does not match the authoritative plan', () => {
    const other = contractBody.replace('- 计划 1 项（plan-story-1..1）：', '- 计划 3 项（plan-story-1..3）：');
    const prompt = renderRoleContractDetailed(w2View(), {
      task: { title: 'W2 publish', body: other, status: 'running' },
    }).text;
    expect(prompt).toContain('- 计划 3 项（plan-story-1..3）：');
  });

  it('keeps the authoritative body inline for a role without a contract read path', () => {
    const rendered = renderContractBasisBody('w2', planBody);
    expect(rendered).toContain('body=');
    expect(rendered).not.toContain('kanban_get_execution_contract');
    expect(parseContractBody(rendered.slice(rendered.indexOf('body=') + 'body='.length))).toEqual(planBody);
  });

  it('summarizes the contract for a role with a contract read path', () => {
    const rendered = renderContractBasisBody('d', planBody);
    expect(rendered).toContain('summary=');
    expect(rendered).toContain('kanban_get_execution_contract');
    expect(rendered).not.toContain('body=');
  });

  it('splits the boundary focus line into one readable line per binding', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'initial')!;
    const prompt = renderRoleContractDetailed(cell.view, {
      task: { title: 'W2 publish', body: 'body', status: 'running' },
    }).text;
    const boundary = prompt.split('\n').filter(line => line.startsWith('- 边界：') || line.startsWith('  - '));
    expect(boundary.length).toBeGreaterThan(2);
    expect(prompt).toContain('- 边界：');
    expect(prompt).not.toContain('; pagePath=');
  });
});

describe('the contract read path', () => {
  it('supplies the D gate facts that the D prompt no longer inlines', async () => {
    const fixture = await reviewCompletionFixture({ richContract: true, phaseReady: true });
    try {
      const state = fixture.service.snapshotSync();
      const dTask = state.tasks.get(fixture.d.id)!;
      const resolved = resolveRoleContractView(state, dTask, false);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const prompt = renderRoleContractDetailed(resolved.view).text;
      expect(prompt).toContain('kanban_get_execution_contract');
      expect(prompt).not.toContain('artifacts/plan.json');

      const tools = buildContractTools({
        kanban: fixture.service,
        getCaller: () => ({ actor: 'd', boundTaskId: fixture.d.id }),
      });
      const inspect = tools.find(tool => (tool as { name?: string }).name === 'kanban_get_execution_contract')!;
      const agent = {
        id: 'kbn-' + fixture.d.id,
        session: { header: { id: 'kbn-' + fixture.d.id, cwd: fixture.worktreeDir }, append: () => {} },
      };
      const output = await (inspect as unknown as {
        execute: (input: unknown, exec: unknown) => Promise<Record<string, unknown>>;
      }).execute({}, { agent, signal: new AbortController().signal });
      const contract = output as unknown as {
        ok: boolean;
        policy: { body: { targets: unknown[] }; ref: { digest: string } };
        plan: { body: { items: { argv: string[]; cwd: string; runner: string | null }[]; constraintEvidence: unknown[]; artifactRefs: unknown[] }; ref: { digest: string } };
      };
      expect(contract.ok).toBe(true);
      expect(contract.policy.body.targets.length).toBeGreaterThan(0);
      expect(contract.policy.ref.digest).toHaveLength(64);
      expect(contract.plan.ref.digest).toHaveLength(64);
      expect(contract.plan.body.items.length).toBeGreaterThan(0);
      expect(contract.plan.body.items.some(item => item.argv.length > 0 && item.cwd.length > 0)).toBe(true);
      expect(contract.plan.body.constraintEvidence.length).toBeGreaterThan(0);
      expect(contract.plan.body.artifactRefs.length).toBeGreaterThan(0);
    } finally {
      await fixture.dispose();
    }
  });
});
