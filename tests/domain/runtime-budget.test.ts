import { describe, expect, it } from 'vitest';
import { runtimeTargetKey } from '../../src/domain/runtime-execution.js';

describe('runtime budget projection helpers', () => {
  it('counts each ordinary tool per target and round instead of sharing one aggregate counter', async () => {
    const loaded = await import('../../src/domain/runtime-budget.js').catch(() => null);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    const target = { kind: 'task' as const, chainId: 'ch_budget', taskId: 'task_budget' };
    const identity = { target, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'session-1' };
    const uses = new Map<string, { identity: typeof identity; use: {
      callId: string; tool: string; signatureDigest: string; contextDigest: string;
      counterClass: 'ordinary' | 'closeout' | 'read-only' | 'heartbeat' | 'host-owned';
    } }>();
    for (let index = 0; index < 50; index++) {
      uses.set(String(index), {
        identity,
        use: {
          callId: `call-${index}`, tool: 'kanban_comment',
          signatureDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64), counterClass: 'ordinary',
        },
      });
    }
    uses.set('other-tool', {
      identity,
      use: {
        callId: 'call-other', tool: 'kanban_show',
        signatureDigest: 'c'.repeat(64), contextDigest: 'd'.repeat(64), counterClass: 'ordinary',
      },
    });
    uses.set('other-round', {
      identity: { ...identity, roundId: 'round-2' },
      use: {
        callId: 'call-next-round', tool: 'kanban_comment',
        signatureDigest: 'e'.repeat(64), contextDigest: 'f'.repeat(64), counterClass: 'ordinary',
      },
    });

    const count = loaded.countToolUses(uses, target, 'round-1', 'kanban_comment');

    expect(count).toBe(50);
    expect(loaded.isToolCallAllowed(loaded.DEFAULT_RUNTIME_POLICY, count, 'ordinary')).toBe(false);
    expect(loaded.countToolUses(uses, target, 'round-1', 'kanban_show')).toBe(1);
    expect(loaded.countToolUses(uses, target, 'round-2', 'kanban_comment')).toBe(1);
  });

  it('allows verified read-only and heartbeat counter classes without consuming ordinary tool budget', async () => {
    const loaded = await import('../../src/domain/runtime-budget.js').catch(() => null);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    expect(loaded.isToolCallAllowed(loaded.DEFAULT_RUNTIME_POLICY, 10_000, 'read-only')).toBe(true);
    expect(loaded.isToolCallAllowed(loaded.DEFAULT_RUNTIME_POLICY, 10_000, 'heartbeat')).toBe(true);
    expect(loaded.isToolCallAllowed(loaded.DEFAULT_RUNTIME_POLICY, 10_000, 'host-owned')).toBe(true);
    expect(loaded.isToolCallAllowed(loaded.DEFAULT_RUNTIME_POLICY, 50, 'closeout')).toBe(false);
  });

  it('classifies approved host exploration and query tools as exempt from the ordinary cap', async () => {
    const loaded = await import('../../src/domain/runtime-budget.js');
    expect(loaded.runtimeToolCounterClass('kanban_show')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('kanban_chain')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('kanban_list')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('kanban_completion_descriptor')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('spec_card_view')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('wiki_read')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('wiki_search')).toBe('read-only');
    expect(loaded.runtimeToolCounterClass('ocr_review')).toBe('read-only');
    for (const name of ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'ls', 'find', 'subagent']) {
      expect(loaded.runtimeToolCounterClass(name)).toBe('host-owned');
    }
    expect(loaded.runtimeToolCounterClass('kanban_heartbeat')).toBe('heartbeat');
    expect(loaded.runtimeToolCounterClass('kanban_complete')).toBe('closeout');
    for (const name of ['kanban_comment', 'kanban_create', 'wiki_write', 'planning_checklist_save']) {
      expect(loaded.runtimeToolCounterClass(name)).toBe('ordinary');
    }
    expect(loaded.DEFAULT_RUNTIME_POLICY.maxCallsPerToolPerRound).toBe(50);
  });

  it('caps automatic attempts at three ordinals including the first execution', async () => {
    const loaded = await import('../../src/domain/runtime-budget.js').catch(() => null);
    expect(loaded).not.toBeNull();
    if (!loaded) return;

    expect(loaded.isRuntimeAttemptAllowed(loaded.DEFAULT_RUNTIME_POLICY, 1)).toBe(true);
    expect(loaded.isRuntimeAttemptAllowed(loaded.DEFAULT_RUNTIME_POLICY, 3)).toBe(true);
    expect(loaded.isRuntimeAttemptAllowed(loaded.DEFAULT_RUNTIME_POLICY, 4)).toBe(false);
  });

  it('uses a canonical tuple key that cannot collide on delimiters inside target ids', () => {
    const left = { kind: 'task' as const, chainId: 'chain:a', taskId: 'task' };
    const right = { kind: 'task' as const, chainId: 'chain', taskId: 'a:task' };

    expect(runtimeTargetKey(left)).not.toBe(runtimeTargetKey(right));
  });
});
