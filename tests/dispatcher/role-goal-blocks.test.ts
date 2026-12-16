import { describe, expect, it } from 'vitest';
import { INJECTION_SCENARIOS, LINE_RULES } from '../../src/dispatcher/injection-template.js';
import { GOAL_BLOCK } from '../../src/dispatcher/role-goal-blocks.js';

const roles = ['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const;

describe('static role goals', () => {
  it('registers one unconditional static rule for task roles only', () => {
    expect(LINE_RULES.filter(rule => rule.kind === 'role-goal')).toEqual([{
      kind: 'role-goal', section: 'delivery', roles, scenarios: INJECTION_SCENARIOS,
      stateConditional: false, layer: 'static',
    }]);
    expect(Object.keys(GOAL_BLOCK).sort()).toEqual([...roles].sort());
    expect(GOAL_BLOCK.w2).toBe(GOAL_BLOCK.w3);
  });

  it('states W publication keys and conditional W3 report accurately', () => {
    expect(GOAL_BLOCK.w2).toContain('publication 的 sourceRefs、contentDigest、resultRef；W3 提供 report 时五项齐全');
    expect(GOAL_BLOCK.w2).not.toContain('w3 另含 report 五项');
  });

  it.each(roles)('%s has five goal elements and no card facts', role => {
    const block = GOAL_BLOCK[role];
    expect(block.length).toBeLessThanOrEqual(400);
    const lines = block.split('\n');
    expect(lines).toHaveLength(5);
    const title = role === 'w2' || role === 'w3' ? 'W' : role.toUpperCase();
    expect(lines[0]).toMatch(new RegExp('^### ' + title + ' 的目标（.+）$'));
    expect(lines[1]).toMatch(/^- 完成判据（本轮可判定）：.+/);
    expect(lines[2]).toMatch(/^- 指令优先级：.+/);
    expect(lines[3]).toMatch(/^- 遇阻出口：.+/);
    expect(lines[4]).toMatch(/^- 提交前自检：.+/);
    expect(block).not.toMatch(/taskId|reasonCode|\bdigest\b|[a-f0-9]{32,}|[/\\]|(?:\d+|[一二三四五六七八九十]+)\s*次/i);
  });
});
