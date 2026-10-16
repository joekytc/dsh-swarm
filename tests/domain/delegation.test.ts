// tests/domain/delegation.test.ts
import { describe, expect, it } from 'vitest';
import { delegationTraceResults, parseDelegation } from '../../src/domain/delegation.js';

describe('parseDelegation（schema 单点封装）', () => {
  it('合法两字段 → 解析（reason 缺省不补）', () => {
    expect(parseDelegation({ packages: 2, subagents: 1 })).toEqual({ packages: 2, subagents: 1 });
  });
  it('带非空 reason → 附上', () => {
    expect(parseDelegation({ packages: 1, subagents: 0, reason: ' 单点改动 ' }))
      .toEqual({ packages: 1, subagents: 0, reason: ' 单点改动 ' });
  });
  it('非法输入 → null（宁纵勿枉，不猜）', () => {
    expect(parseDelegation(null)).toBeNull();
    expect(parseDelegation(undefined)).toBeNull();
    expect(parseDelegation('packages=2')).toBeNull();
    expect(parseDelegation([])).toBeNull();
    expect(parseDelegation({})).toBeNull();
    expect(parseDelegation({ packages: 2 })).toBeNull();
    expect(parseDelegation({ packages: '2', subagents: 0 })).toBeNull();
    expect(parseDelegation({ packages: 2, subagents: -1 })).toBeNull();
    expect(parseDelegation({ packages: Number.NaN, subagents: 0 })).toBeNull();
  });
});

describe('delegationTraceResults（只留痕不阻断）', () => {
  it('空父卡数组 → 无条目', () => {
    expect(delegationTraceResults([])).toEqual([]);
  });
  it('父卡无 delegation / 非法 delegation → 无条目（与既有 hook 静默行为兼容）', () => {
    expect(delegationTraceResults([
      { taskId: 't1', metadata: {} },
      { taskId: 't2', metadata: { delegation: { packages: 2 } } },
      { taskId: 't3', metadata: { delegation: null } },
    ])).toEqual([]);
  });
  it('packages=1 → matches 且说明可亲自实现', () => {
    const [only] = delegationTraceResults([{ taskId: 't1', metadata: { delegation: { packages: 1, subagents: 0 } } }]);
    expect(only).toMatchObject({ state: 'matches', severity: 'info' });
    expect(only!.title).toContain('t1');
    expect(only!.detail).toContain('可亲自实现');
  });
  it('packages=1 带 reason → detail 附上原因', () => {
    const [only] = delegationTraceResults([{ taskId: 't1', metadata: { delegation: { packages: 1, subagents: 0, reason: '单文件改动' } } }]);
    expect(only!.detail).toContain('单文件改动');
  });
  it('packages>=2 且 subagents=0 → differs，detail 带实际值且声明不阻断', () => {
    const [only] = delegationTraceResults([{ taskId: 't7', metadata: { delegation: { packages: 3, subagents: 0 } } }]);
    expect(only).toMatchObject({ state: 'differs', severity: 'info' });
    expect(only!.title).toContain('t7');
    expect(only!.detail.startsWith('delegation: ')).toBe(true);
    expect(only!.detail).toContain('packages=3');
    expect(only!.detail).toContain('subagents=0');
    expect(only!.detail).toContain('不阻断');
  });
  it('packages>=2 且 subagents>=1 → matches，detail 带实际值', () => {
    const [only] = delegationTraceResults([{ taskId: 't8', metadata: { delegation: { packages: 2, subagents: 2 } } }]);
    expect(only).toMatchObject({ state: 'matches', severity: 'info' });
    expect(only!.detail).toContain('packages=2');
    expect(only!.detail).toContain('subagents=2');
  });
  it('多父卡 → 各出一条（仅可解析者）', () => {
    const out = delegationTraceResults([
      { taskId: 'd1', metadata: { delegation: { packages: 2, subagents: 0 } } },
      { taskId: 'd2', metadata: {} },
      { taskId: 'd3', metadata: { delegation: { packages: 2, subagents: 1 } } },
    ]);
    expect(out).toHaveLength(2);
    expect(out.map((r) => r.title)).toEqual(['子代理留痕（d1）', '子代理留痕（d3）']);
    expect(out.map((r) => r.state)).toEqual(['differs', 'matches']);
  });
});
