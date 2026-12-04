import { describe, expect, it } from 'vitest';
import { isToolCallAllowed, runtimeToolCounterClass } from '../../src/domain/runtime-budget.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';

/**
 * 2026-11-26 P 卡事故：dryRun 是只读探针（preflightCompletion recordRejection:false，
 * 不推进状态），却和正式提交共用 closeout 预算。模型探了 15 次 dryRun 后，
 * 正式提交的预算已经被自己耗掉。
 */
describe('dryRun 不占正式提交预算', () => {
  it('classifies kanban_complete dryRun as read-only, real submission as closeout', () => {
    expect(runtimeToolCounterClass('kanban_complete', { dryRun: true })).toBe('read-only');
    expect(runtimeToolCounterClass('kanban_complete', { dryRun: false })).toBe('closeout');
    expect(runtimeToolCounterClass('kanban_complete')).toBe('closeout');
  });

  it('read-only is exempt from the closeout ceiling', () => {
    const limit = DEFAULT_RUNTIME_POLICY.maxCallsPerToolPerRound;
    // 探针打满也不受 closeout 上限约束
    expect(isToolCallAllowed(DEFAULT_RUNTIME_POLICY, limit * 10, 'read-only')).toBe(true);
    // 正式提交仍受上限约束
    expect(isToolCallAllowed(DEFAULT_RUNTIME_POLICY, limit, 'closeout')).toBe(false);
  });

  it('other tools are unaffected by the dryRun flag', () => {
    expect(runtimeToolCounterClass('kanban_show', { dryRun: true })).toBe('read-only');
    expect(runtimeToolCounterClass('bash', { dryRun: true })).toBe('host-owned');
    expect(runtimeToolCounterClass('some_new_tool', { dryRun: true })).toBe('ordinary');
  });
});
