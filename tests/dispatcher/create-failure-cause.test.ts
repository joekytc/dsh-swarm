import { describe, expect, it } from 'vitest';
import { classifyCreateFailure } from '../../src/dispatcher/session-events.js';

describe('stage card failure attribution', () => {
  it('names a missing parent delivery instead of a generic tool refusal', () => {
    const cause = classifyCreateFailure({
      hasSession: true,
      outcome: {
        kind: 'tool-rejected',
        failures: [{
          name: 'kanban_create',
          detail: 'phase card admission has no expected card for phase w2',
        }],
      },
    });
    expect(cause.kind).toBe('parent-not-delivered');
    expect(cause.detail).toContain('父交付未就绪');
  });

  it('keeps a refused tool that is not an admission refusal on the tool owner', () => {
    const cause = classifyCreateFailure({
      hasSession: true,
      outcome: { kind: 'tool-rejected', failures: [{ name: 'kanban_create', detail: 'schema mismatch' }] },
    });
    expect(cause.kind).toBe('tool-rejected');
    expect(cause.detail).toContain('建卡工具被拒绝');
  });

  it('separates a model that never called the tool from an unreadable receipt', () => {
    const missingCall = classifyCreateFailure({ hasSession: true, outcome: { kind: 'no-tool-call' } });
    expect(missingCall.kind).toBe('no-tool-call');
    const unreadable = classifyCreateFailure({ hasSession: true, outcome: { kind: 'unknown' } });
    expect(unreadable.kind).toBe('receipt-unknown');
    expect(unreadable.detail).toContain('先查账再重试');
  });

  it('reports a missing session as a host fault before reading any tool outcome', () => {
    const cause = classifyCreateFailure({ hasSession: false, outcome: { kind: 'unknown' } });
    expect(cause.kind).toBe('no-session');
    expect(cause.detail).toContain('宿主');
  });

  it('keeps the live-session conflict detail when no usable V session was returned', () => {
    const cause = classifyCreateFailure({
      hasSession: false,
      outcome: { kind: 'unknown' },
      turnError: { message: "cannot prepare session 'kbn-v-c' while it is live" },
    });
    expect(cause.kind).toBe('no-session');
    expect(cause.detail).toContain('cannot prepare session');
  });

  it('does not blame the model for a runtime host-session mismatch', () => {
    const cause = classifyCreateFailure({
      hasSession: true,
      outcome: { kind: 'no-tool-call' },
      turnError: {
        message: 'orchestration runtime attempt belongs to a different host session',
      },
    });
    expect(cause.kind).toBe('host-session-mismatch');
    expect(cause.detail).toContain('宿主会话不一致');
    expect(cause.detail).not.toContain('模型本轮未调用');
  });

  it('reports a real turn error even when no tool call was observed', () => {
    const cause = classifyCreateFailure({
      hasSession: true,
      outcome: { kind: 'no-tool-call' },
      turnError: { message: 'orchestration pre-step host position is invalid' },
    });
    expect(cause.kind).toBe('runtime-error');
    expect(cause.detail).toContain('V 本轮执行异常');
    expect(cause.detail).not.toContain('仅输出文本');
  });

  it.each([
    {
      label: '未交付',
      input: {
        hasSession: true,
        outcome: {
          kind: 'tool-rejected' as const,
          failures: [{ name: 'kanban_create', detail: 'phase card admission has no expected card for phase d' }],
        },
      },
      kind: 'parent-not-delivered',
      detail: '父交付未就绪',
    },
    {
      label: '无会话',
      input: { hasSession: false, outcome: { kind: 'unknown' as const } },
      kind: 'no-session',
      detail: '宿主',
    },
    {
      label: '未调用',
      input: { hasSession: true, outcome: { kind: 'no-tool-call' as const } },
      kind: 'no-tool-call',
      detail: '模型本轮未调用建卡工具',
    },
    {
      label: '拒绝',
      input: {
        hasSession: true,
        outcome: { kind: 'tool-rejected' as const, failures: [{ name: 'kanban_create', detail: 'schema mismatch' }] },
      },
      kind: 'tool-rejected',
      detail: '建卡工具被拒绝',
    },
    {
      label: '提交后丢回执',
      input: { hasSession: true, outcome: { kind: 'unknown' as const } },
      kind: 'receipt-unknown',
      detail: '先查账再重试',
    },
    {
      label: '宿主会话错配',
      input: {
        hasSession: true,
        outcome: { kind: 'no-tool-call' as const },
        turnError: { message: 'orchestration runtime attempt belongs to a different host session' },
      },
      kind: 'host-session-mismatch',
      detail: '宿主会话不一致',
    },
  ])('attributes $label to one owner with one detail', ({ input, kind, detail }) => {
    const cause = classifyCreateFailure(input);
    expect(cause.kind).toBe(kind);
    expect(cause.detail).toContain(detail);
    expect(cause.detail.length).toBeGreaterThan(0);
  });
});
