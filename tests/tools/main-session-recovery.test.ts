import { describe, expect, it } from 'vitest';
import { parseRuntimeContinueCommand, RuntimeUserInputEvidence } from '../../src/services/runtime-user-input.js';

describe('main-session runtime recovery evidence', () => {
  it('binds an explicit raw user RPC command to the exact tool call', () => {
    const evidence = new RuntimeUserInputEvidence();
    evidence.observe('owner', {
      type: 'user/message', seq: 12,
      data: { id: 'msg-12', role: 'user', source: { kind: 'user', rpcId: 'rpc-12' }, content: [{ type: 'text', text: '/kanban-continue ch_1 task t_1 interruption i_1\nNOTE: verify the missing evidence' }] },
    });
    evidence.observe('owner', {
      type: 'tool/call', seq: 16,
      data: { turn: 7, step: 2, callId: 'call-16', name: 'kanban_continue', arguments: '{}' },
    });

    expect(evidence.resolve('owner', 'call-16', 'kanban_continue')).toMatchObject({
      sessionId: 'owner', rpcId: 'rpc-12', messageId: 'msg-12', callId: 'call-16',
      target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' },
      expectedInterruptionId: 'i_1', continuationNote: 'verify the missing evidence',
    });
    expect(evidence.resolve('owner', 'forged-call', 'kanban_continue')).toBeNull();
  });

  it('does not treat a question about a stop as a continue authorization', () => {
    expect(parseRuntimeContinueCommand('Why did t_1 stop?')).toBeNull();
    expect(parseRuntimeContinueCommand('/kanban-continue ch_1 task t_1 interruption i_1'))
      .toMatchObject({ target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, expectedInterruptionId: 'i_1' });
  });

  it('rejects a user message without an RPC identity', () => {
    const evidence = new RuntimeUserInputEvidence();
    evidence.observe('owner', {
      type: 'user/message', seq: 12,
      data: { id: 'msg-12', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/kanban-continue ch_1 task t_1 interruption i_1' }] },
    });
    evidence.observe('owner', {
      type: 'tool/call', seq: 16,
      data: { turn: 7, step: 2, callId: 'call-16', name: 'kanban_continue', arguments: '{}' },
    });
    expect(evidence.resolve('owner', 'call-16', 'kanban_continue')).toBeNull();
  });
});
