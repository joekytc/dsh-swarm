import { describe, expect, it } from 'vitest';
import { coerceTransportTypes } from '../../src/domain/transport-coercion.js';
import { validatePlan } from '../../src/domain/contract-policy.js';

/**
 * 2026-11-26 P 卡事故回归：宿主把数字与空数组字符串化后，13 条预检错误里
 * 11 条来自同一个传输事实。还原必须精确、可审计，且不得改动内容语义。
 */
describe('coerceTransportTypes（传输层类型还原）', () => {
  const schema = {
    checklist_contract: {
      type: 'object',
      properties: { checklistContractVersion: { const: 1 } },
    },
    execution_plan: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', properties: { cwd: { type: 'string' } } } },
        constraintEvidence: { type: 'array', items: { type: 'object', properties: { constraintIndex: { type: 'integer' } } } },
        bootstrap: { type: 'array' },
        dependencies: { type: 'array' },
        policyRef: { type: 'object', properties: { revision: { type: 'integer' } } },
      },
    },
    pt_risk: { type: 'object', properties: { lowRisk: { type: 'object', properties: { goalClear: { type: 'boolean' } } } } },
  };

  it('restores stringified integers, empty arrays and booleans', () => {
    const result = coerceTransportTypes({
      checklist_contract: { checklistContractVersion: '1' },
      execution_plan: {
        items: [{ cwd: '/abs/path' }],
        constraintEvidence: [{ constraintIndex: '0' }],
        bootstrap: '',
        dependencies: '',
        policyRef: { revision: '1' },
      },
      pt_risk: { lowRisk: { goalClear: 'true' } },
    }, schema);

    const value = result.value as Record<string, any>;
    expect(value.checklist_contract.checklistContractVersion).toBe(1);
    expect(value.execution_plan.constraintEvidence[0].constraintIndex).toBe(0);
    expect(value.execution_plan.bootstrap).toEqual([]);
    expect(value.execution_plan.dependencies).toEqual([]);
    expect(value.execution_plan.policyRef.revision).toBe(1);
    expect(value.pt_risk.lowRisk.goalClear).toBe(true);
    expect(result.coerced.map(entry => entry.path)).toEqual([
      'checklist_contract.checklistContractVersion',
      'execution_plan.constraintEvidence[0].constraintIndex',
      'execution_plan.bootstrap',
      'execution_plan.dependencies',
      'execution_plan.policyRef.revision',
      'pt_risk.lowRisk.goalClear',
    ]);
  });

  it('leaves real content errors untouched (no guessing)', () => {
    const result = coerceTransportTypes({
      execution_plan: { items: [{ cwd: '/absolute/path' }], bootstrap: 'not-an-array', dependencies: [] },
    }, schema);
    const value = result.value as Record<string, any>;
    // 绝对 cwd 是内容错误（schema 要求相对路径），不在还原职责内
    expect(value.execution_plan.items[0].cwd).toBe('/absolute/path');
    // 非空且非数组的字符串不猜
    expect(value.execution_plan.bootstrap).toBe('not-an-array');
    expect(result.coerced).toEqual([]);
  });

  it('is a no-op when nothing needs restoring', () => {
    const payload = { execution_plan: { items: [], bootstrap: [], dependencies: [] } };
    const result = coerceTransportTypes(payload, schema);
    expect(result.value).toBe(payload);
    expect(result.coerced).toEqual([]);
  });

  it('collapses the real incident payload to the single genuine content error', () => {
    // 真实事故 metadata（2026-11-26 P 卡，seq 367）：6 处字符串化 + 1 处真实内容错误
    // （items[0].cwd 传了绝对路径，plan schema 要求相对路径）。
    const incidentSchema = {
      execution_plan: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' }, obligationIds: { type: 'array' }, targetIds: { type: 'array' },
                method: { type: 'string' }, layer: { type: 'string' }, runner: { type: 'string' },
                argv: { type: 'array' }, cwd: { type: 'string' }, sourceRefs: { type: 'array' },
                selection: { type: 'object' }, expectedAssertions: { type: 'array' },
                evidenceRequirements: { type: 'array' }, gapId: { type: 'string' },
              },
            },
          },
          constraintEvidence: { type: 'array', items: { type: 'object', properties: { constraintIndex: { type: 'integer' } } } },
          artifactRefs: { type: 'array' }, bootstrap: { type: 'array' }, dependencies: { type: 'array' },
          policyRef: { type: 'object', properties: { revision: { type: 'integer' } } },
        },
      },
    };
    const payload = {
      execution_plan: {
        items: [{
          id: 'plan-story-1', obligationIds: ['story-1'], targetIds: ['story-1'],
          method: 'docs-only', layer: 'documentation', runner: 'shell',
          argv: ['tail', '-n', '1', 'README.md'],
          cwd: '/Users/jc/Documents/work/workspace/wecom-sidebar',
          sourceRefs: ['spec:sc_3_mwwygrdp'],
          selection: { kind: 'files', values: ['README.md'] },
          expectedAssertions: ['x'], evidenceRequirements: ['x'], gapId: '',
        }],
        constraintEvidence: [{ constraintIndex: '0', sourceRefs: ['spec:sc'], explanation: 'probe' }],
        artifactRefs: [], bootstrap: '', dependencies: '',
        policyRef: { id: 'c0270815', revision: '1', digest: '7f2d' },
      },
    };
    const digest = 'a'.repeat(64);
    payload.execution_plan.policyRef = { id: 'c0270815', revision: '1', digest };
    const restored = coerceTransportTypes(payload, incidentSchema);
    expect(restored.coerced).toHaveLength(4);

    const policy = {
      ref: { id: 'c0270815', revision: 1, digest },
      body: {
        repo: { repoDir: '/ws', commonGitDir: null, baselineSha: null, targetBranch: 'feat/x' },
        targets: [{ id: 'story-1', text: 's1', mandatory: true }],
        runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
        verificationRequirements: [{ targetId: 'story-1', layer: 'documentation', method: 'docs-only', gapId: null }],
        exactFiles: [], gaps: [], featurePushRequired: false,
      },
    };
    const before = validatePlan(payload.execution_plan, policy as never);
    const after = validatePlan((restored.value as typeof payload).execution_plan, policy as never);
    // 还原前：类型错掩盖了真实错误，只能报 `$`
    expect(before.ok).toBe(false);
    // 还原后：只剩真实内容错误，且能定位到具体字段（不再是 `$`）
    expect(after.ok).toBe(false);
    const afterPaths = (after as unknown as { paths: string[] }).paths;
    expect(afterPaths[0]).not.toBe('$');
    expect(afterPaths[0]).toContain('items[0].cwd');
  });
});
