import { describe, expect, it } from 'vitest';
import {
  bindRuntimeIdentity, markRuntimeAgentQuiescent, runtimeIdentityForAgent,
} from '../../src/services/runtime-identity-binding.js';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';

/**
 * 2026-11-26 P 卡事故：attempt 已 settled、session 还活着，人工把消息打进旧会话，
 * 之后 68 次工具调用全被 stale-attempt 拒绝。
 *
 * 换牌（rebind）在 attempt 终态后必须允许——旧 attempt 已无在跑工作。
 */
describe('runtime identity rebind（换牌）', () => {
  const base = {
    target: { kind: 'task' as const, chainId: 'ch_1', taskId: 't_1' },
    sessionId: 'kbn-t_1',
  };
  const first: RuntimeIdentity = { ...base, roundId: 'round-1', attemptId: 'attempt-1' };
  const second: RuntimeIdentity = { ...base, roundId: 'round-2', attemptId: 'attempt-2' };

  it('hands the same Agent a new attempt once the prior attempt is terminal', () => {
    const agent = {};
    expect(bindRuntimeIdentity(agent, first)).toBe(1);
    // 旧 attempt 已 settled：无需 quiesce 即可换牌
    expect(bindRuntimeIdentity(agent, second, { priorAttemptTerminal: true })).toBe(2);
    expect(runtimeIdentityForAgent(agent)).toEqual(second);
  });

  it('still refuses to rebind a live attempt without quiescence', () => {
    const agent = {};
    bindRuntimeIdentity(agent, first);
    // 旧 attempt 仍活着：在途调用可能还在跑，必须先 quiesce
    expect(() => bindRuntimeIdentity(agent, second)).toThrow(/quiescence/i);
    expect(runtimeIdentityForAgent(agent)).toEqual(first);
  });

  it('is idempotent for the same identity', () => {
    const agent = {};
    bindRuntimeIdentity(agent, first);
    expect(bindRuntimeIdentity(agent, first)).toBe(1);
  });

  it('still refuses to revive a quiesced attempt with its own identity', () => {
    const agent = {};
    bindRuntimeIdentity(agent, first);
    expect(markRuntimeAgentQuiescent(agent, first)).toBe(true);
    expect(() => bindRuntimeIdentity(agent, first)).toThrow(/quiesced/);
  });

  it('rebinds from a quiesced attempt to a new one', () => {
    const agent = {};
    bindRuntimeIdentity(agent, first);
    markRuntimeAgentQuiescent(agent, first);
    expect(bindRuntimeIdentity(agent, second)).toBe(2);
    expect(runtimeIdentityForAgent(agent)).toEqual(second);
  });
});
