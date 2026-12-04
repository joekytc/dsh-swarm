// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { KanbanBoard, createBoardViewState } from '../../client/KanbanBoard.js';
import { KanbanTab } from '../../client/KanbanTab.js';
import { workflowFixture } from './workflow-fixtures.js';
import type { BoardClientSnapshot } from '../../client/board-store.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState({}, '');
});

function boardSnapshot(): BoardClientSnapshot {
  const board = workflowFixture();
  board.chains.get('ch_running')!.executionContractVersion = 2;
  board.chains.get('ch_done')!.executionContractVersion = 2;
  // 其余链保持旧版：默认视图只展示 V2 链，旧链需从「历史链」入口只读查看。
  board.chains.get('ch_blocked')!.executionContractVersion = null;
  board.chains.get('ch_archived')!.executionContractVersion = null;
  return { board, lastSeq: 9, connection: 'ready', lastSuccessAt: 1, error: null, actionError: null };
}

describe('board view state', () => {
  it('shows V2 by default and historical chains read-only, including archived chains', () => {
    const viewState = createBoardViewState();
    const postAction = vi.fn(async () => ({}));
    render(<KanbanBoard snapshot={boardSnapshot()} viewState={viewState} postAction={postAction} />);
    expect(screen.getByText('用户登录重构')).toBeTruthy();
    expect(screen.queryByText('对话导出失败修复')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '历史链' }));
    expect(screen.getByText('对话导出失败修复')).toBeTruthy();
    expect(screen.getByText('归档演示链路')).toBeTruthy();
    expect(screen.queryByText('用户登录重构')).toBeNull();
    expect(screen.queryByRole('button', { name: '删除需求' })).toBeNull();
    expect(screen.queryByRole('button', { name: '改链标题' })).toBeNull();
    expect(postAction).not.toHaveBeenCalled();
  });

  it('retains filters, expansion, scroll and detail when its view is remounted', () => {
    const viewState = createBoardViewState();
    const props = { snapshot: boardSnapshot(), viewState, postAction: async () => ({}) };
    const first = render(<KanbanBoard {...props} />);
    const scrollContainer = document.querySelector<HTMLElement>('.dsh-kb-tab-body')!;
    scrollContainer.scrollTop = 91;
    fireEvent.scroll(scrollContainer);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索链路' }), { target: { value: '用户' } });
    first.unmount();

    const second = render(<KanbanBoard {...props} />);
    expect((screen.getByRole('textbox', { name: '搜索链路' }) as HTMLInputElement).value).toBe('用户');
    expect(document.querySelector<HTMLElement>('.dsh-kb-tab-body')!.scrollTop).toBe(91);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索链路' }), { target: { value: '' } });
    fireEvent.click(screen.getByText('t_d'));
    expect(screen.getByRole('button', { name: '返回任务列表' })).toBeTruthy();
    second.unmount();

    render(<KanbanBoard {...props} />);
    expect(screen.getByRole('button', { name: '返回任务列表' })).toBeTruthy();
    expect(viewState.selectedId).toBe('t_d');
  });

  it('shows an explicit empty state for history', () => {
    const snapshot = boardSnapshot();
    for (const chain of snapshot.board!.chains.values()) chain.executionContractVersion = 2;
    render(<KanbanBoard snapshot={snapshot} viewState={createBoardViewState()} postAction={async () => ({})} />);
    fireEvent.click(screen.getByRole('button', { name: '历史链' }));
    expect(screen.getByText('暂无历史需求链')).toBeTruthy();
  });

  it('retains chain expansion and status filters across remounts', () => {
    const viewState = createBoardViewState();
    const props = { snapshot: boardSnapshot(), viewState, postAction: async () => ({}) };
    const first = render(<KanbanBoard {...props} />);
    const title = screen.getByText('用户登录重构').closest('[role=button]')!;
    fireEvent.click(title);
    expect(title.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '执行中' }));
    first.unmount();
    render(<KanbanBoard {...props} />);
    expect(screen.getByText('用户登录重构').closest('[role=button]')?.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: '执行中' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('does not expose a previous snapshot before reloading a remounted tab', async () => {
    const board = boardSnapshot().board!;
    const wire = {
      chains: [...board.chains.values()], tasks: [...board.tasks.values()],
      specCards: [], handoffs: [], auditWarnings: [], events: board.events, lastSeq: 9,
    };
    let finishSecond: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(wire), { status: 200 }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishSecond = resolve; }));
    class FakeEventSource {
      onopen = null;
      onmessage = null;
      onerror = null;
      close() {}
    }
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', FakeEventSource);
    const first = render(<KanbanTab />);
    await screen.findByText('用户登录重构');
    fireEvent.change(screen.getByRole('textbox', { name: '搜索链路' }), { target: { value: '用户' } });
    first.unmount();
    render(<KanbanTab />);
    expect(screen.queryByText('用户登录重构')).toBeNull();
    expect(screen.getByText('加载看板…')).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    finishSecond!(new Response(JSON.stringify(wire), { status: 200 }));
    await waitFor(() => expect(screen.getByText('用户登录重构')).toBeTruthy());
  });
});
