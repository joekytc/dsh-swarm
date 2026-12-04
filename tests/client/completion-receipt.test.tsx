// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { CompletionReceipt, createConnectionScopedCompletionReceipt } from '../../client/CompletionReceipt.js';
import { createBoardConnectionScope } from '../../client/KanbanTab.js';
import { createBoardStore, type BoardClientSnapshot, type BoardStore, type EventSourceLike } from '../../client/board-store.js';
import { workflowFixture } from './workflow-fixtures.js';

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
  it('renders the persisted handoff in the matching role session', () => {
    const { store } = fixture();
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.getByRole('status', { name: '完成回执' }).textContent).toContain('已提交实现');
  });

  it('does not show success for a dry run, failed completion, or a different session', () => {
    const { store } = fixture('running');
    const view = render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
    view.rerender(<CompletionReceipt session={{ sessionId: 'unrelated-session' }} store={fixture().store} />);
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
  });

  it('requires a persisted completion event and never labels W3 as merged', () => {
    const { board, store } = fixture();
    board.events = board.events.filter(event => event.kind !== 'task/completed');
    const view = render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
    board.events.push({ seq: 21, chainId: 'ch_running', taskId: 't_d', kind: 'task/completed',
      payload: { summary: '已提交实现', metadata: {}, completedAt: 10 }, author: 'd', at: 10 });
    view.rerender(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.getByRole('status', { name: '完成回执' }).textContent).not.toContain('已合入');
  });

  it('shows a receipt when the real board store receives the completion event', async () => {
    const { board } = fixture('running');
    board.handoffs.clear();
    const source: EventSourceLike = { onopen: null, onmessage: null, onerror: null, close: vi.fn() };
    const store = createBoardStore({
      fetchImpl: vi.fn(async () => ({
        ok: true,
        json: async () => ({
          chains: [...board.chains.values()], tasks: [...board.tasks.values()],
          specCards: [...board.specCards.values()], handoffs: [], auditWarnings: [],
          events: board.events, lastSeq: 20,
        }),
      })) as unknown as typeof fetch,
      eventSourceFactory: () => source,
    });
    await store.start();
    const view = render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
    act(() => source.onmessage?.({ data: JSON.stringify({
      seq: 21, chainId: board.tasks.get('t_d')!.chainId, taskId: 't_d',
      kind: 'task/completed', payload: { summary: '交付已记录', metadata: {}, completedAt: 21 },
      author: 'd', at: 21,
    }) } as MessageEvent<string>));
    await waitFor(() => expect(screen.getByRole('status', { name: '完成回执' }).textContent).toContain('交付已记录'));
    view.rerender(<CompletionReceipt session={{ sessionId: 'kbn-t_other' }} store={store} />);
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
    store.stop();
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('removes a mounted receipt on disconnect and reloads after reconnect', async () => {
    const { board } = fixture();
    let generation: { id: number } | undefined = { id: 1 };
    const listeners = new Set<() => void>();
    const scope = createBoardConnectionScope({
      getSnapshot: () => generation,
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      chains: [...board.chains.values()], tasks: [...board.tasks.values()],
      specCards: [...board.specCards.values()],
      handoffs: [...board.handoffs.entries()].map(([id, handoff]) => ({ id, ...handoff })),
      auditWarnings: [], events: board.events, lastSeq: 20,
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', class { close() {} });
    const Receipt = createConnectionScopedCompletionReceipt(scope);
    render(<Receipt session={{ sessionId: 'kbn-t_d' }} />);
    await screen.findByRole('status', { name: '完成回执' });
    act(() => { generation = undefined; listeners.forEach(listener => listener()); });
    expect(screen.queryByRole('status', { name: '完成回执' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    act(() => { generation = { id: 2 }; listeners.forEach(listener => listener()); });
    await screen.findByRole('status', { name: '完成回执' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    scope.dispose();
    vi.unstubAllGlobals();
  });
});
