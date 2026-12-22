// tests/dispatcher/session-events.test.ts
import { describe, it, expect } from 'vitest';
import { replayModel, isGuardSynthesizedReply, GUARD_SYNTH_REPLAY_MODELS, turnEndOf, lastTurnEnd, isRunCodeDispatchEvent, RUN_CODE_DISPATCH_EVENT_TYPES, sumTurnUsage, toolCallOutcome } from '../../src/dispatcher/session-events.js';

const msgEvent = (responseModel: string | null, live = false) => (live
  ? { type: 'assistant/message', seq: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], source: { replayState: { response: { responseModel } } } } }
  : { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], source: { replayState: { response: { responseModel } } } } } });

describe('replayModel / isGuardSynthesizedReply（2026-09-22 网关合成拒答识别）', () => {
  it('落盘形态（data.message）与 live 形态（顶层 message）均可读出 responseModel', () => {
    expect(replayModel(msgEvent('from-cache'))).toBe('from-cache');
    expect(replayModel(msgEvent('from-security-guard', true))).toBe('from-security-guard');
  });
  it('非 assistant/message / 无标记 → null', () => {
    expect(replayModel({ type: 'tool/call', data: { name: 'bash' } })).toBeNull();
    expect(replayModel(msgEvent(null))).toBeNull();
    expect(replayModel(null)).toBeNull();
  });
  it('标记集含 from-cache 与 from-security-guard（安全护栏拒答被语义缓存收录后按原标记回放）', () => {
    expect(GUARD_SYNTH_REPLAY_MODELS.has('from-cache')).toBe(true);
    expect(GUARD_SYNTH_REPLAY_MODELS.has('from-security-guard')).toBe(true);
    expect(isGuardSynthesizedReply(msgEvent('from-security-guard'))).toBe(true);
    expect(isGuardSynthesizedReply(msgEvent('from-cache', true))).toBe(true);
  });
  it('真实模型输出（无 replay 标记）不误判', () => {
    const real = { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '正常输出' }], source: { kind: 'model' } } } };
    expect(isGuardSynthesizedReply(real)).toBe(false);
  });
});

describe('isRunCodeDispatchEvent（run_code 派发子调用事件新旧宿主双名兼容）', () => {
  it('旧名 tool/code-dispatch[-start] 与新名 tool/ptc-dispatch[-start] 均命中', () => {
    expect(isRunCodeDispatchEvent({ type: 'tool/code-dispatch-start' })).toBe(true);
    expect(isRunCodeDispatchEvent({ type: 'tool/code-dispatch', data: { name: 'bash' } })).toBe(true);
    expect(isRunCodeDispatchEvent({ type: 'tool/ptc-dispatch-start' })).toBe(true);
    expect(isRunCodeDispatchEvent({ type: 'tool/ptc-dispatch', data: { name: 'bash' } })).toBe(true);
  });
  it('落盘 data.type 嵌套形态同样命中', () => {
    expect(isRunCodeDispatchEvent({ data: { type: 'tool/ptc-dispatch-start', rootCallId: 'c1' } })).toBe(true);
    expect(isRunCodeDispatchEvent({ data: { type: 'tool/code-dispatch', rootCallId: 'c1' } })).toBe(true);
  });
  it('非派发事件 / 前缀近似 / null → false', () => {
    expect(isRunCodeDispatchEvent({ type: 'tool/call', data: { name: 'run_code' } })).toBe(false);
    expect(isRunCodeDispatchEvent({ type: 'tool/ptc-dispatch-other' })).toBe(false);
    expect(isRunCodeDispatchEvent({ type: 'turn/end', data: {} })).toBe(false);
    expect(isRunCodeDispatchEvent(null)).toBe(false);
  });
  it('双名集合四名齐全（单一事实源，消费方不得另散落硬编码）', () => {
    expect([...RUN_CODE_DISPATCH_EVENT_TYPES].sort()).toEqual([
      'tool/code-dispatch',
      'tool/code-dispatch-start',
      'tool/ptc-dispatch',
      'tool/ptc-dispatch-start',
    ]);
  });
});

describe('turnEndOf / lastTurnEnd（环境中止与协议违规区分的 turn 读取）', () => {
  it('preserves the actual user cancellation cause without confusing hooks', () => {
    expect(turnEndOf({ type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } } }))
      .toMatchObject({ kind: 'aborted', cancellationSource: 'user' });
    expect(turnEndOf({ type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'hook' } } } }))
      .toMatchObject({ kind: 'aborted', cancellationSource: 'hook' });
  });
  it('落盘形态：turn/end error 读出 kind/code/message', () => {
    const ev = { type: 'turn/end', seq: 13, time: 1, data: { turn: 1, reason: { kind: 'error', error: { message: 'pi-ai provider "jz" has no configured model "x"', code: 'UNKNOWN_MODEL' } } } };
    expect(turnEndOf(ev)).toEqual({ turn: 1, kind: 'error', code: 'UNKNOWN_MODEL', message: 'pi-ai provider "jz" has no configured model "x"' });
  });
  it('落盘形态：turn/end completed 无 error 字段 → code/message 为 null', () => {
    const ev = { type: 'turn/end', seq: 20, time: 2, data: { turn: 3, reason: { kind: 'completed' } } };
    expect(turnEndOf(ev)).toEqual({ turn: 3, kind: 'completed', code: null, message: null });
  });
  it('live 顶层展开形态（type/turn/reason 在顶层）兼容读取', () => {
    const ev = { type: 'turn/end', seq: 5, turn: 2, reason: { kind: 'error', error: { code: 'QUOTA', message: '429 quota exceeded' } } };
    expect(turnEndOf(ev)).toEqual({ turn: 2, kind: 'error', code: 'QUOTA', message: '429 quota exceeded' });
  });
  it('非 turn/end / reason 缺失 / kind 不可读 → null', () => {
    expect(turnEndOf({ type: 'tool/call', data: { name: 'bash' } })).toBeNull();
    expect(turnEndOf({ type: 'turn/end', data: {} })).toBeNull();
    expect(turnEndOf(null)).toBeNull();
  });
  it('lastTurnEnd：只看 seq > fromSeq 的增量，取 seq 最大一轮', () => {
    const events = [
      { type: 'turn/end', seq: 10, data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN_MODEL', message: 'old' } } } },
      { type: 'turn/end', seq: 11, data: { turn: 2, reason: { kind: 'completed' } } },
      { type: 'turn/end', seq: 12, data: { turn: 3, reason: { kind: 'error', error: { code: 'QUOTA', message: '429' } } } },
    ];
    expect(lastTurnEnd(events, 0)).toEqual({ turn: 3, kind: 'error', code: 'QUOTA', message: '429' });
    expect(lastTurnEnd(events, 11)).toEqual({ turn: 3, kind: 'error', code: 'QUOTA', message: '429' });
    expect(lastTurnEnd(events, 12)).toBeNull();
  });
  it('lastTurnEnd：无 turn 事件（测试桩）→ null', () => {
    expect(lastTurnEnd([{ type: 'assistant', seq: 1 }, { type: 'tool/call', seq: 2, data: { name: 'bash' } }], 0)).toBeNull();
    expect(lastTurnEnd([], 0)).toBeNull();
  });
});

describe('sumTurnUsage（提示词预算埋点的用量聚合）', () => {
  const call = (seq: number, usage: Record<string, unknown> | undefined, live = false) => (live
    ? { type: 'assistant/message', seq, usage }
    : { type: 'assistant/message', seq, data: { usage } });

  it('只累计 seq > fromSeq 的 assistant/message，input 与 cached 分开求和（宿主口径互斥）', () => {
    const events = [
      call(1, { inputTokens: 999, cacheReadTokens: 999, outputTokens: 9 }),
      call(11, { inputTokens: 100, cacheReadTokens: 4000, cacheWriteTokens: 50, outputTokens: 30 }),
      call(12, { inputTokens: 20, cacheReadTokens: 8000, outputTokens: 40 }),
      { type: 'tool/call', seq: 13, data: { name: 'bash' } },
    ];
    expect(sumTurnUsage(events, 10)).toEqual({ calls: 2, input: 120, cached: 12000, cacheWrite: 50, out: 70, cacheReadSamples: 2, cacheWriteSamples: 1 });
    expect(sumTurnUsage(events, 0)).toEqual({ calls: 3, input: 1119, cached: 12999, cacheWrite: 50, out: 79, cacheReadSamples: 3, cacheWriteSamples: 1 });
  });

  it('live 顶层 usage 形态兼容读取', () => {
    expect(sumTurnUsage([call(5, { inputTokens: 7, cacheReadTokens: 0, outputTokens: 3 }, true)], 0))
      .toEqual({ calls: 1, input: 7, cached: 0, cacheWrite: 0, out: 3, cacheReadSamples: 1, cacheWriteSamples: 0 });
  });

  it('无 usage 的宿主/测试桩 → calls=0 全零，供调用方判定「无采样」而非 0 命中', () => {
    expect(sumTurnUsage([call(5, undefined), { type: 'assistant/message', seq: 6, data: {} }], 0))
      .toEqual({ calls: 0, input: 0, cached: 0, cacheWrite: 0, out: 0, cacheReadSamples: 0, cacheWriteSamples: 0 });
    expect(sumTurnUsage([], 0)).toEqual({ calls: 0, input: 0, cached: 0, cacheWrite: 0, out: 0, cacheReadSamples: 0, cacheWriteSamples: 0 });
  });

  it('distinguishes explicit zero cache counters from absent or invalid counters', () => {
    const samples = [
      call(1, { inputTokens: 7, outputTokens: 3 }),
      call(2, { inputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: -1, outputTokens: 2 }),
      call(3, { inputTokens: 4, cacheReadTokens: '0', cacheWriteTokens: 0, outputTokens: 1 }),
    ];
    expect(sumTurnUsage(samples, 0)).toMatchObject({ calls: 3, cacheReadSamples: 1, cacheWriteSamples: 1 });
    expect(sumTurnUsage(samples, 2)).toMatchObject({ calls: 1, cacheReadSamples: 0, cacheWriteSamples: 1 });
  });

  it('does not count synthetic gateway zero counters as observations', () => {
    const synthetic = call(2, { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 });
    expect(sumTurnUsage([{ ...synthetic, message: {
      source: { replayState: { response: { responseModel: 'from-cache' } } },
    } }], 0)).toMatchObject({ calls: 0, cacheReadSamples: 0, cacheWriteSamples: 0 });
  });

  it('retains an explicit zero usage report when the provider marks no replay', () => {
    expect(sumTurnUsage([call(2, { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 })], 0))
      .toEqual({ calls: 1, input: 0, cached: 0, cacheWrite: 0, out: 0, cacheReadSamples: 1, cacheWriteSamples: 0 });
  });
});

describe('toolCallOutcome（SDK 原始工具结果边界）', () => {
  const names = new Set(['kanban_create']);

  it('reads raw SDK tool/result content and host error info as a rejection', () => {
    const outcome = toolCallOutcome([
      { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'call-1', name: 'kanban_create', arguments: '{}' } },
      { type: 'tool/result', seq: 2, data: {
        turn: 1, step: 1, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
        message: {
          role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1',
          content: [{ type: 'text', text: 'Error: invalid arguments: "assignee" must be one of w,d' }], isError: true,
        },
      } },
    ], names);
    expect(outcome).toEqual({
      kind: 'tool-rejected',
      failures: [{ name: 'kanban_create', detail: expect.stringContaining('invalid arguments') }],
    });
  });

  it('treats a host error object as failure even when message.isError is absent', () => {
    const outcome = toolCallOutcome([
      { type: 'tool/call', seq: 1, data: { callId: 'call-2', name: 'kanban_create', arguments: {} } },
      { type: 'tool/result', seq: 2, data: {
        message: { role: 'tool', toolCallId: 'call-2', content: [] },
        error: { name: 'HostError', code: 'admission-rejected', reason: 'phase card admission has no expected card for phase d' },
      } },
    ], names);
    expect(outcome).toEqual({
      kind: 'tool-rejected',
      failures: [{ name: 'kanban_create', detail: 'phase card admission has no expected card for phase d' }],
    });
  });
});
