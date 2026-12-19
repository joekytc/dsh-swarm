// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { CompletionReceipt } from '../../client/CompletionReceipt.js';
import { createBoardStore, type BoardClientSnapshot, type BoardStore, type EventSourceLike } from '../../client/board-store.js';
import { workflowFixture } from './workflow-fixtures.js';
import { runtimeIndexToWire, runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';

afterEach(cleanup);

function fixture(status: 'running' | 'done' = 'done') {
  const board = workflowFixture();
  const task = board.tasks.get('t_d')!;
  board.tasks.set(task.id, { ...task, status });
  board.handoffs.set(task.id, { summary: '已提交实现', metadata: {}, completedAt: 10 });
  if (status === 'done') board.events.push({
    seq: 20, chainId: task.chainId, taskId: task.id, kind: 'task/completed',
    payload: { summary: '已提交实现', metadata: {}, completedAt: 10 }, author: 'd', at: 10,
  });
  const snapshot: BoardClientSnapshot = {
    board, lastSeq: 20, connection: 'ready', lastSuccessAt: 10, error: null, actionError: null,
  };
  const store: BoardStore = {
    start: vi.fn(async () => {}), stop: vi.fn(), retry: vi.fn(async () => {}),
    subscribe: () => () => {}, getSnapshot: () => snapshot, postAction: vi.fn(async () => ({})),
  };
  return { board, store };
}

describe('conversation completion receipt', () => {
  it('shows a paused status without asking the user to continue for the matching interrupted V2 card', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    board.tasks.set(task.id, { ...task, status: 'interrupted' });
    board.runtime.adoptedChains.set(task.chainId, DEFAULT_RUNTIME_POLICY);
    board.runtime.currentByTarget.set(runtimeTargetKey(target), {
      target, roundId: 'round', attemptId: 'attempt', interruptionId: 'stop',
    });
    board.runtime.interruptions.set('stop', {
      id: 'stop', identity: null, target, code: 'user-cancelled', category: 'session-protocol',
      source: 'host', confidence: 'verified', detail: 'user stopped', evidenceRefs: [],
    });
    const view = render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('已暂停');
    expect(status.textContent).not.toContain('继续');
    expect(status.textContent).not.toContain('看板');
    view.rerender(<CompletionReceipt session={{ sessionId: 'kbn-t_other' }} store={store} />);
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
    board.tasks.set(task.id, { ...task, status: 'running' });
    view.rerender(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
  });
  it('reads the interruption from the actual board snapshot wire format', async () => {
    const { board } = fixture('running');
    const task = board.tasks.get('t_d')!;
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    board.tasks.set(task.id, { ...task, status: 'interrupted' });
    board.runtime.adoptedChains.set(task.chainId, DEFAULT_RUNTIME_POLICY);
    board.runtime.currentByTarget.set(runtimeTargetKey(target), {
      target, roundId: 'round', attemptId: 'attempt', interruptionId: 'stop',
    });
    board.runtime.interruptions.set('stop', {
      id: 'stop', identity: null, target, code: 'host-interrupted', category: 'environment-unavailable',
      source: 'host', confidence: 'verified', detail: 'lock timeout while resuming', evidenceRefs: [],
    });
    const source: EventSourceLike = { onopen: null, onmessage: null, onerror: null, close: vi.fn() };
    const store = createBoardStore({
      fetchImpl: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          chains: [...board.chains.values()], tasks: [...board.tasks.values()],
          specCards: [], handoffs: [], auditWarnings: [], events: board.events,
          runtime: runtimeIndexToWire(board.runtime), lastSeq: 20,
        }),
      })) as unknown as typeof fetch,
      eventSourceFactory: () => source,
    });
    await store.start();
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('系统处理中');
    expect(status.textContent).not.toContain('继续');
    store.stop();
  });
  it('does not advise continuation for an unadopted V2 chain or without a current interruption', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'interrupted' });
    const view = render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
    board.runtime.adoptedChains.set(task.chainId, DEFAULT_RUNTIME_POLICY);
    view.rerender(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
  });
  it('distinguishes card completion from chain completion in the conversation', () => {
    const { store } = fixture();
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('卡片已完成');
    expect(status.textContent).toContain('整链状态：进行中');
    expect(status.textContent).not.toContain('整链完成');
  });
});
