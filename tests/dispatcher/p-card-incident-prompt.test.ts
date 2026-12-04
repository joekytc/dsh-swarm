import { describe, expect, it } from 'vitest';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import { promptAttentionCorpus } from '../helpers/prompt-attention-corpus.js';

const body = [
  '## 本轮任务',
  '- identity: role=p; kernel=v; phase=p; taskId=(system assigned); scenario=首卡',
  '- 目标：Implement goal behavior',
  '## 依据与边界',
  '- goal: Preserve business goal field',
  '- constraint: tests/a.test.ts must run',
  '## 交付与受阻处理',
  '- 交付对象挂载位置：handoff.metadata 的顶层键；不得放进 metadata.handoff 或其它嵌套层。',
  '- delivery keys（required=declared）：goal、increment。',
  '- shape：{"goal":"example","increment":"example"}',
  '- delivery rules：none applicable。',
  '- 独有交付约束：保留实际验收证据',
  '```md',
  '## 交付与受阻处理',
  '- delivery keys（required=declared）：goal、increment。',
  '```',
].join('\n');

describe('P card incident prompt', () => {
  it.each(['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const)('%s naturally explains completion without ending chat', role => {
    const cell = promptAttentionCorpus.find(item => item.role === role && item.scenario === 'initial')!;
    const text = renderRoleContractDetailed(cell.view, { task: { title: role, body: 'Task', status: 'running' } }).text;
    expect(text).toContain('正式完成成功后，在当前对话自然说明结果、证据和下一步');
    expect(text).toContain('使用中学生能理解的语言');
    expect(text).toContain('后续问题可继续回答');
  });
  it('keeps PT review risk while removing the copied V delivery contract', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'pt' && item.scenario === 'initial')!;
    const ptBody = body.replace('role=p; kernel=v', 'role=pt; kernel=v')
      + '\n- 复核 pt_decision.needed=true 的三项实质风险后给出 pt_decision\n- 风险：跨系统接口未证实';
    const text = renderRoleContractDetailed(cell.view, { task: { title: 'PT', body: ptBody, status: 'running' } }).text;
    expect(text).not.toContain('\n- delivery keys（required=declared）：goal、increment。\n- shape：');
    expect(text).toContain('风险：跨系统接口未证实');
    expect(text).toContain('提交 review_evidence');
    expect(text).toContain('artifacts_path 或 reviewPage');
    expect(text).toContain('kanban_completion_descriptor');
  });
  it('does not treat a not-yet-adopted P plan as missing authorization on resume', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'p' && item.scenario === 'resume')!;
    const view = { ...cell.view, bindings: [
      { name: 'activePolicy', status: 'bound' as const, value: 'policy-current' },
      { name: 'activePlan', status: 'missing' as const },
    ] };
    const text = renderRoleContractDetailed(view, {
      task: { title: 'P', body: 'Prepare initial plan', status: 'running' }, resume: true,
    }).text;
    expect(text).toContain('activePlan=missing (expected at this phase; not a missing-binding fault)');
    expect(text).not.toContain('缺少必要绑定时不得猜值');
    expect(text).toContain('先核对现有产物和当前批准目标');
    const withoutPolicy = renderRoleContractDetailed({ ...view, bindings: [
      { name: 'activePolicy', status: 'missing' }, { name: 'activePlan', status: 'missing' },
    ] }, { task: { title: 'P', body: 'Prepare initial plan', status: 'running' }, resume: true }).text;
    expect(withoutPolicy).toContain('缺少必要绑定时不得猜值');
  });
  it.each(['initial', 'resume'] as const)('keeps one active P contract and preserves business content in %s', scenario => {
    const cell = promptAttentionCorpus.find(item => item.role === 'p' && item.scenario === scenario)!;
    const text = renderRoleContractDetailed(cell.view, {
      task: { title: 'Incident P', body, status: 'running' },
      resume: scenario === 'resume',
    }).text;
    expect(text).toContain('required=[artifacts_path, checklist_contract, execution_plan, pt_risk, pt_decision]');
    expect(text).not.toContain('\n- delivery keys（required=declared）：goal、increment。\n- shape：');
    expect(text).toContain('- goal: Preserve business goal field');
    expect(text).toContain('- constraint: tests/a.test.ts must run');
    expect(text).toContain('- 独有交付约束：保留实际验收证据');
    expect(text).toContain('```md\n## 交付与受阻处理\n- delivery keys（required=declared）：goal、increment。\n```');
    expect(text).not.toContain('键名见下方 schema');
  });
});
