import { describe, expect, it } from 'vitest';
import { recentRejections } from '../../src/domain/role-contract.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import { renderTurnDelta, renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();
const viewOf = (role: string, scenario: string) =>
  fixture.matrix.find(item => item.role === role && item.scenario === scenario)!.view;
const render = renderRoleContract as unknown as (v: unknown, o?: { resume?: boolean }) => string;

const ROLES = ['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const;

// 段序是稳定契约；段是否出现随场景变化（续跑省略跨卡规则），
// 所以断言写成「有序子序列」而不是固定数组。
const SECTION_ORDER = ['## 本轮任务', '## 规则', '## 交付', '## 依据与审计'] as const;

function assertOrderedSubsequence(headings: readonly string[]): void {
  expect(headings[0]).toBe('## 本轮任务');
  let cursor = 0;
  for (const heading of headings) {
    const at = (SECTION_ORDER as readonly string[]).indexOf(heading, cursor);
    expect(at, `段名必须是四段序列的有序子序列，实际出现：${heading}`).toBeGreaterThanOrEqual(0);
    cursor = at;
  }
}

describe('V2 role contract continuation delta (design: 续跑增加本次恢复)', () => {
  it('drops the prior correction from L3 after acceptance without changing the normal delta', () => {
    const view = viewOf('d', 'resume');
    const events: KanbanEvent[] = [{
      seq: 1, at: 1, taskId: view.taskId, chainId: view.chainId, author: 'system',
      kind: 'task/completion-rejected', payload: { nextAction: 'Inspect receipt R7' },
    }];
    const delta = () => renderTurnDelta({ ...view, recentRejections: recentRejections(events, view.taskId!) });
    expect(delta()).toContain('Inspect receipt R7');
    events.push({ ...events[0]!, seq: 2, at: 2, kind: 'task/completed', payload: {} });
    expect(delta()).toBe(renderTurnDelta(view));
  });

  it.each(ROLES)('%s resume renders a delta, not a replay of the whole contract', role => {
    const initial = render(viewOf(role, 'initial'));
    const resumed = render(viewOf(role, 'resume'), { resume: true });
    expect(resumed.length).toBeLessThan(initial.length);
    expect(resumed).toContain('本次恢复');
    expect(resumed).not.toContain('### 长任务心跳');
    expect(resumed).not.toContain('有效上游：');
    // 原来锁：首卡引用表标题「有效引用（去重）：」在续跑不出现。
    // 现在锁：引用表合并成单行 `引用：…`，续跑同样不重发。
    // 等价语义 = 续跑不重放首卡的引用表。
    expect(resumed).not.toContain('引用：');
    expect(initial).toContain('### 长任务心跳');
    expect(initial).toContain('有效上游：');
  });

  it('keeps the sections in the same order in both rounds', () => {
    const headings = (text: string) => text.match(/^## .+$/gm) ?? [];
    const initialHeadings = headings(render(viewOf('p', 'initial')));
    const resumeHeadings = headings(render(viewOf('p', 'resume'), { resume: true }));
    // 原来锁：两轮都恰好是 ['## 本轮任务','## 依据与边界','## 交付与受阻处理'] 三段。
    // 现在锁：渲染器改为四段（本轮任务 / 规则 / 交付 / 依据与审计）且省略空段，
    // 因此不能硬编码固定数组。等价语义 = 「两轮段序一致 + 段名来自同一序列 + 身份段打头」。
    expect(resumeHeadings).toEqual(initialHeadings);
    assertOrderedSubsequence(initialHeadings);
    assertOrderedSubsequence(resumeHeadings);
  });

  it('does not replay the first card\'s cross-card rules on a continuation', () => {
    const p = render(viewOf('p', 'resume'), { resume: true });
    const pInitial = render(viewOf('p', 'initial'));
    const initialD = render(viewOf('d', 'initial'));
    const resumedD = render(viewOf('d', 'resume'), { resume: true });
    for (const term of ['subagent', 'dependsOn', '写入范围', '自行判断', '接管']) {
      expect(initialD).toContain(term);
    }
    expect(resumedD).not.toContain('包拆分与委派门槛');
    // 原来锁：续跑必须重放 `- shape example:`、`- delivery rules:` 与三条稳定规则锚点。
    // 现在锁：设计改为「续跑是增量」——shape 与 delivery rules 属跨卡规则，
    // 续跑不重发（docs 7.2 硬约束：续跑不许出现首轮内容），只保留卡事实（delivery keys）。
    // 等价语义 = 续跑仍能拿到「要交什么键」和「为什么被拒」，只是不重放整段合同。
    expect(pInitial).toContain('- 待补字段：');
    expect(pInitial).toContain('- delivery rules:');
    expect(p).not.toContain('- shape example:');
    expect(p).not.toContain('- 待补字段：');
    expect(p).not.toContain('- 交付字段：');
    expect(p).not.toContain('- delivery rules:');
    // 卡事实必须留：续跑仍印出本轮必须满足的 required 键集合。
    expect(p).toContain('- delivery keys (handoff.metadata; derived from describeRoleDelivery): required=[');
    expect(p).toContain('本次恢复');
    expect(p).toContain('userComment=USER_RECOVERY_DIRECTION_CURRENT');
    for (const anchor of [
      '### OpenSpec 变更规格',
      '### 包拆分与委派门槛',
      '### Publication tool',
    ]) {
      expect(p, `p 续跑不得重发稳定规则「${anchor}」`).not.toContain(anchor);
      expect(render(viewOf('pt', 'resume'), { resume: true })).not.toContain(anchor);
      expect(render(viewOf('d', 'resume'), { resume: true })).not.toContain(anchor);
    }
  });
});
