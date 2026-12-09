// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createBoardConnectionScope, createConnectionScopedKanbanTab } from '../../client/KanbanTab.js';
import { workflowFixture } from './workflow-fixtures.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture() {
  let generation: { id: number } | undefined = { id: 1 };
  const listeners = new Set<() => void>();
  const source = {
    getSnapshot: () => generation,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    set(value: { id: number } | undefined) {
      generation = value;
      for (const listener of [...listeners]) listener();
    },
  };
  const board = workflowFixture();
  const wire = {
    chains: [...board.chains.values()], tasks: [...board.tasks.values()],
    specCards: [], handoffs: [], auditWarnings: [], events: board.events, lastSeq: 9,
  };
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(wire), { status: 200 }));
  class FakeEventSource {
    onopen = null;
    onmessage = null;
    onerror = null;
    close() {}
  }
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('EventSource', FakeEventSource);
  const scope = createBoardConnectionScope(source);
  const Component = createConnectionScopedKanbanTab(scope);
  return { source, scope, Component, fetchMock };
}

describe('connection-scoped kanban', () => {
  it('shows the last snapshot and restores view state while refreshing on return', async () => {
    const { scope, Component, fetchMock } = fixture();
    const first = render(<Component />);
    await screen.findByText('用户登录重构');
    fireEvent.change(screen.getByRole('textbox', { name: '搜索链路' }), { target: { value: '用户' } });
    first.unmount();
    const second = render(<Component />);
    expect(screen.getByText('用户登录重构')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: '搜索链路' }) as HTMLInputElement).value).toBe('用户');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    second.unmount();
    scope.dispose();
  });

  it('does not reuse a previous generation snapshot after disconnect or replacement', async () => {
    const { source, scope, Component } = fixture();
    const first = render(<Component />);
    await screen.findByText('用户登录重构');
    first.unmount();
    act(() => source.set(undefined));
    act(() => source.set({ id: 2 }));
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    render(<Component />);
    expect(screen.queryByText('用户登录重构')).toBeNull();
    expect(screen.getByText('加载看板…')).toBeTruthy();
    scope.dispose();
  });

  it('clears a mounted board on disconnect without issuing another request', async () => {
    const { source, scope, Component, fetchMock } = fixture();
    render(<Component />);
    await screen.findByText('用户登录重构');
    const count = fetchMock.mock.calls.length;
    act(() => source.set(undefined));
    expect(screen.queryByText('用户登录重构')).toBeNull();
    expect(screen.getByText('等待连接…')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(count);
    scope.dispose();
  });
});
