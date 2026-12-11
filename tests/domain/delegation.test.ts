import { describe, expect, it } from 'vitest';
import { delegationT12TraceResults, parseDelegationT12 } from '../../src/domain/delegation.js';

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
