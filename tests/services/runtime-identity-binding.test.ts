import { describe, expect, it } from 'vitest';
import type { RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import {
  bindRuntimeIdentity,
  bindRuntimeToolCall,
  clearRuntimeIdentityForAgent,
  clearRuntimeToolCall,
  hasRuntimeIdentityBinding,
  markRuntimeAgentQuiescent,
  runtimeIdentityForAgent,
  runtimeIdentityForToolCall,
} from '../../src/services/runtime-identity-binding.js';

const firstIdentity: RuntimeIdentity = {
  target: { kind: 'task', chainId: 'chain-1', taskId: 'task-1' },
  roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task-1',
};
const nextIdentity: RuntimeIdentity = {
  ...firstIdentity, roundId: 'round-2', attemptId: 'attempt-2',
};

describe('per-Agent runtime identity binding', () => {
  it('requires exact prior-attempt quiescence before rebinding and preserves call identity', () => {
    const agent = {};
    expect(hasRuntimeIdentityBinding(agent)).toBe(false);
    const firstGeneration = bindRuntimeIdentity(agent, firstIdentity);
    expect(hasRuntimeIdentityBinding(agent)).toBe(true);
    expect(runtimeIdentityForAgent(agent)).toEqual(firstIdentity);
    expect(bindRuntimeIdentity(agent, firstIdentity)).toBe(firstGeneration);
    bindRuntimeToolCall(agent, 'late-call', firstIdentity);

    expect(() => bindRuntimeIdentity(agent, nextIdentity)).toThrow(/quiescence/i);
    expect(markRuntimeAgentQuiescent(agent, { ...firstIdentity, attemptId: 'wrong-attempt' })).toBe(false);
    expect(runtimeIdentityForAgent(agent)).toEqual(firstIdentity);

    expect(markRuntimeAgentQuiescent(agent, firstIdentity)).toBe(true);
    expect(runtimeIdentityForAgent(agent)).toBeNull();
    const nextGeneration = bindRuntimeIdentity(agent, nextIdentity);
    expect(nextGeneration).toBeGreaterThan(firstGeneration);
    expect(runtimeIdentityForAgent(agent)).toEqual(nextIdentity);

    expect(clearRuntimeIdentityForAgent(agent, firstIdentity, firstGeneration)).toBe(false);
    expect(runtimeIdentityForAgent(agent)).toEqual(nextIdentity);
    expect(runtimeIdentityForToolCall(agent, 'late-call')).toEqual(firstIdentity);
    bindRuntimeToolCall(agent, 'new-call', nextIdentity);
    expect(runtimeIdentityForToolCall(agent, 'new-call')).toEqual(nextIdentity);
    expect(clearRuntimeToolCall(agent, 'late-call', firstIdentity)).toBe(true);
    expect(runtimeIdentityForToolCall(agent, 'new-call')).toEqual(nextIdentity);
  });
});
