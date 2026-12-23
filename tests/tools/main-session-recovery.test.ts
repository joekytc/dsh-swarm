import { describe, expect, it } from 'vitest';
import { parseRoleRuntimeContinueCommand, parseRoleRuntimeNaturalContinue, parseRuntimeContinueCommand, RuntimeUserInputEvidence } from '../../src/services/runtime-user-input.js';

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

  it('binds a PTC dispatch to the current user command and its run_code call', () => {
    const evidence = new RuntimeUserInputEvidence();
    evidence.observe('owner', {
      type: 'user/message', seq: 12,
      data: { id: 'msg-12', source: { kind: 'user', rpcId: 'rpc-12' }, content: [{ type: 'text', text: '/kanban-continue ch_1 task t_1 interruption i_1' }] },
    });
    evidence.observe('owner', {
      type: 'tool/call', seq: 16,
      data: { callId: 'root-16', name: 'run_code', arguments: '{}' },
    });
    evidence.observe('owner', {
      type: 'tool/ptc-dispatch-start', seq: 17,
      data: { rootCallId: 'root-16', parentCallId: 'root-16', subCallId: 'child-17', name: 'kanban_continue', arguments: {} },
    });
    expect(evidence.resolve('owner', 'child-17', 'kanban_continue')).toMatchObject({
      rpcId: 'rpc-12', callId: 'child-17', target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' },
    });
    expect(evidence.resolve('owner', 'root-16', 'kanban_continue')).toBeNull();
    expect(evidence.resolve('other', 'child-17', 'kanban_continue')).toBeNull();
    evidence.observe('owner', {
      type: 'user/message', seq: 18,
      data: { id: 'msg-18', source: { kind: 'user', rpcId: 'rpc-18' }, content: [{ type: 'text', text: '继续' }] },
    });
    expect(evidence.resolve('owner', 'child-17', 'kanban_continue')).toBeNull();
  });

  it('retires the card-local text continue entry points', () => {
    for (const line of [
      '/kanban-continue',
      '/kanban-continue\nNOTE: 已修复，继续本卡',
      '/kanban-continue ch_1 task t_1 interruption i_1',
      '继续',
    ]) {
      expect(parseRoleRuntimeContinueCommand(line), line).toBeNull();
    }
    for (const text of ['继续', '请继续本卡', '帮我继续修一下', '接着跑', '修复好了，请继续', '服务恢复了，继续']) {
      expect(parseRoleRuntimeNaturalContinue(text), text).toBeNull();
    }
    const evidence = new RuntimeUserInputEvidence();
    evidence.observe('owner', {
      type: 'user/message', seq: 12,
      data: { id: 'msg-12', role: 'user', source: { kind: 'user', rpcId: 'rpc-12' }, content: [{ type: 'text', text: '继续' }] },
    });
    evidence.observe('owner', {
      type: 'tool/call', seq: 16,
      data: { turn: 7, step: 2, callId: 'call-16', name: 'kanban_continue', arguments: '{}' },
    });
    expect(evidence.resolve('owner', 'call-16', 'kanban_continue')).toBeNull();
    expect(evidence.resolveNaturalMessage('owner', 'call-16', 'kanban_continue')).toBeNull();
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
