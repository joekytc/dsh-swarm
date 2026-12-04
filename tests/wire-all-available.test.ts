import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { wireAllAvailable } from '../src/index.js';

function fakeCtx(services: Record<string, unknown>): Context {
  return { get: (n: string) => services[n] } as unknown as Context;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('wireAllAvailable', () => {
  it('服务永不就绪 → 超时响亮告警（点名缺失服务与接线用途），fn 不执行', () => {
    // fail-loud 回归：超时曾静默吞掉，导致对应功能永久瘫痪且用户无感知
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.fn();
    const fn = vi.fn();
    const ctx = fakeCtx({ agents: {} }); // kanban 永远缺失
    wireAllAvailable(ctx, ['agents', 'kanban'], fn, 20, 'dispatcher wiring', log);
    vi.advanceTimersByTime(21);
    expect(fn).not.toHaveBeenCalled(); // 超时后该条接线被跳过
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain('agents');
    expect(msg).toContain('kanban');
    expect(msg).toContain('dispatcher wiring');
    expect(msg).toContain('not ready');
    expect(log).toHaveBeenCalledWith(msg); // 双路告警：log 回调（dispatcher.log 落盘）同文
  });

  it('服务即时就绪 → 同步接线，零告警', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fn = vi.fn();
    wireAllAvailable(fakeCtx({ webServer: {}, llm: {} }), ['webServer', 'llm'], fn, 20, 'kanban HTTP bridge wiring');
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('等待期内服务就绪 → 接线执行且无告警', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const services: Record<string, unknown> = { tools: {} };
    const fn = vi.fn();
    wireAllAvailable(fakeCtx(services), ['tools', 'kanban'], fn, 60_000, 'main session tools wiring');
    expect(fn).not.toHaveBeenCalled();
    services.kanban = {}; // 500ms 轮询窗口内就绪
    vi.advanceTimersByTime(501);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('超时告警恰好一次；dispose 后不再轮询、不再告警（保持既有停止语义）', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = fakeCtx({});
    const dispose = wireAllAvailable(ctx, ['agents', 'kanban'], () => {}, 20, 'dispatcher wiring');
    vi.advanceTimersByTime(21);
    expect(warn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000); // 超时后停止轮询，不重复告警
    expect(warn).toHaveBeenCalledTimes(1);
    dispose();
    vi.advanceTimersByTime(10_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
