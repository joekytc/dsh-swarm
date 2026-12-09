// tests/domain/delegation.test.ts
import { describe, expect, it } from 'vitest';
import { delegationT12TraceResults, delegationTraceResults, parseDelegation, parseDelegationT12, validateDelegation } from '../../src/domain/delegation.js';

describe('validateDelegation（严格校验：空数组 = 合法；delegation 可选但一提供即严格）', () => {
  it('合法：两字段 / 带非空 reason / 零值边界 → 无错误', () => {
    expect(validateDelegation({ packages: 2, subagents: 1 })).toEqual([]);
    expect(validateDelegation({ packages: 1, subagents: 0, reason: ' 单点改动 ' })).toEqual([]);
    expect(validateDelegation({ packages: 0, subagents: 0 })).toEqual([]);
  });
  it('非对象（null / 数组 / 字符串 / 数字 / undefined）→ 一条类型错，含实际类型', () => {
    expect(validateDelegation(null).join('; ')).toMatch(/delegation must be an object \(got null\)/);
    expect(validateDelegation([]).join('; ')).toMatch(/delegation must be an object \(got array\)/);
    expect(validateDelegation('packages=2').join('; ')).toMatch(/delegation must be an object \(got string\)/);
    expect(validateDelegation(2).join('; ')).toMatch(/delegation must be an object \(got number\)/);
    expect(validateDelegation(undefined).join('; ')).toMatch(/delegation must be an object \(got undefined\)/);
  });
  it('缺 packages / subagents → missing required property，带字段路径', () => {
    expect(validateDelegation({ subagents: 0 }).join('; ')).toMatch(/missing required property "delegation\.packages"/);
    expect(validateDelegation({ packages: 2 }).join('; ')).toMatch(/missing required property "delegation\.subagents"/);
    expect(validateDelegation({})).toHaveLength(2);
  });
  it('字符串数字 "2"（含只给一半）→ 非负整数错，带字段路径与实际值', () => {
    const errs = validateDelegation({ packages: '2', subagents: 0 });
    expect(errs.join('; ')).toMatch(/delegation\.packages must be a non-negative integer \(got string "2"\)/);
    expect(errs).toHaveLength(1);
  });
  it('非整数 2.5 / NaN / Infinity → 非负整数错，带字段路径', () => {
    expect(validateDelegation({ packages: 2.5, subagents: 0 }).join('; ')).toMatch(/delegation\.packages must be a non-negative integer/);
    expect(validateDelegation({ packages: Number.NaN, subagents: 0 }).join('; ')).toMatch(/delegation\.packages must be a non-negative integer/);
    expect(validateDelegation({ packages: 0, subagents: Number.POSITIVE_INFINITY }).join('; ')).toMatch(/delegation\.subagents must be a non-negative integer/);
  });
  it('负数 → 非负整数错（DSL 无 minimum 下界，由本层兜底）', () => {
    expect(validateDelegation({ packages: -1, subagents: 0 }).join('; ')).toMatch(/delegation\.packages must be a non-negative integer \(got number -1\)/);
    expect(validateDelegation({ packages: 0, subagents: -3 }).join('; ')).toMatch(/delegation\.subagents must be a non-negative integer/);
  });
  it('reason 存在但非非空字符串（空串 / 纯空白 / null / 数字）→ 报错，带字段路径', () => {
    expect(validateDelegation({ packages: 1, subagents: 0, reason: '' }).join('; ')).toMatch(/delegation\.reason must be a non-empty string when present/);
    expect(validateDelegation({ packages: 1, subagents: 0, reason: '   ' }).join('; ')).toMatch(/delegation\.reason must be a non-empty string when present/);
    expect(validateDelegation({ packages: 1, subagents: 0, reason: null }).join('; ')).toMatch(/delegation\.reason must be a non-empty string when present \(got null\)/);
    expect(validateDelegation({ packages: 1, subagents: 0, reason: 7 }).join('; ')).toMatch(/delegation\.reason must be a non-empty string when present/);
  });
  it('未声明键（foo）→ 报未声明属性，列出允许键', () => {
    const errs = validateDelegation({ packages: 1, subagents: 0, foo: 1 });
    expect(errs.join('; ')).toMatch(/"delegation\.foo" is not a declared property \(allowed: packages, subagents, reason\)/);
    expect(errs).toHaveLength(1);
  });
});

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

describe("parseDelegationT12 / delegationT12TraceResults（T12 形状的读取与留痕）", () => {
  const t12 = (packages: number, completed: number, takeover = false) => ({
    packages: Array.from({ length: packages }, (_, i) => ({
      id: `package-${i}`, itemIds: [`item-${i}`], dependsOn: [], basisRefs: [`boundary-${i}`],
    })),
    attempts: Array.from({ length: completed }, (_, i) => ({
      sequence: i + 1, attemptId: `attempt-${i}`, packageId: `package-${i}`,
      status: "completed", childTaskId: `child-${i}`, effort: "high",
      evidenceRefs: [`evidence-${i}`], partialChangeRefs: [], selfCheckRefs: [`self-${i}`],
    })),
    recovery: { status: "not-required", basisRefs: [], evidenceRefs: [], supportedEffort: null },
    takeover: takeover
      ? { status: "taken-over", packageIds: ["package-1"], evidenceRefs: ["takeover"], preservedChangeRefs: [] }
      : { status: "not-taken-over", packageIds: [], evidenceRefs: [], preservedChangeRefs: [] },
  });

  it("读出包数、完成的子代理数与接手标记", () => {
    expect(parseDelegationT12(t12(2, 2))).toEqual({ packageCount: 2, completedAttempts: 2, takeover: false });
    expect(parseDelegationT12(t12(3, 0, true))).toEqual({ packageCount: 3, completedAttempts: 0, takeover: true });
  });

  it("形状不对时不猜值（返回 null）", () => {
    expect(parseDelegationT12(undefined)).toBeNull();
    expect(parseDelegationT12({ packages: 1, subagents: 0 })).toBeNull(); // 旧形状
    expect(parseDelegationT12({ packages: [], attempts: [] })).toBeNull(); // 缺 takeover
    expect(parseDelegationT12({ packages: [], attempts: [], takeover: { status: "bogus" } })).toBeNull();
  });

  it("多包且无完成子代理又无接手 → differs，且声明不阻断", () => {
    const [only] = delegationT12TraceResults([{ taskId: "t1", metadata: { delegation: t12(2, 0) } }]);
    expect(only).toMatchObject({ state: "differs", severity: "info" });
    expect(only!.detail.startsWith("delegation: ")).toBe(true);
    expect(only!.detail).toContain("packages=2");
    expect(only!.detail).toContain("completedAttempts=0");
    expect(only!.detail).toContain("不阻断");
  });

  it("已批准的 D 接手 → matches（不因子代理成功数为 0 单独标 differs）", () => {
    const [only] = delegationT12TraceResults([{ taskId: "t2", metadata: { delegation: t12(2, 0, true) } }]);
    expect(only).toMatchObject({ state: "matches", severity: "info" });
    expect(only!.detail).toContain("由 D 接手");
  });

  it("单包 → matches；不可解析的父卡不产出条目", () => {
    const out = delegationT12TraceResults([
      { taskId: "d1", metadata: { delegation: t12(1, 1) } },
      { taskId: "d2", metadata: {} },
      { taskId: "d3", metadata: { delegation: { packages: 1, subagents: 0 } } },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toContain("d1");
  });
});
