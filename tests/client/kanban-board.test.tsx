// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { KanbanBoard } from '../../client/KanbanBoard.js';
import { createBoardStore } from '../../client/board-store.js';
import type { BoardClientSnapshot } from '../../client/board-store.js';
import { workflowFixture } from './workflow-fixtures.js';

function snapshot(over: Partial<BoardClientSnapshot> = {}): BoardClientSnapshot {
  return { board: workflowFixture(), lastSeq: 9, connection: 'ready', lastSuccessAt: 1, error: null, actionError: null, ...over };
}

describe('KanbanBoard', () => {
  it('toggles chain expansion when the title is clicked again', () => {
    history.replaceState({}, '');
    render(<KanbanBoard snapshot={snapshot()} postAction={async () => ({})} />);
    const title = screen.getByRole('button', { name: /用户登录重构/ });
    expect(title.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(title);
    expect(title.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(title);
    expect(title.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the archived task detail read-only until returning to the list', () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    for (const t of fixture.tasks.values()) if (t.chainId === 'ch_running') t.status = 'archived';
    const { unmount } = render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={async () => ({})} />);
    expect(screen.getByRole('button', { name: '返回任务列表' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '概览' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '添加评论' })).toBeNull();
    unmount();
  });

  it('posts human merge confirmation with its required reason', async () => {
    history.replaceState({}, '');
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.status = 'awaiting-merge-confirm';
    const postAction = vi.fn(async () => ({}));
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={postAction} />);
    fireEvent.click(screen.getByRole('button', { name: '确认合入' }));
    fireEvent.change(screen.getByLabelText('合入确认理由'), { target: { value: 'checked diff' } });
    fireEvent.click(screen.getByRole('button', { name: '提交合入确认' }));
    expect(await screen.findByText(/已确认，合入开始/)).toBeTruthy();
    expect(postAction).toHaveBeenCalledWith({ type: 'confirm-merge', chainId: 'ch_running', reason: 'checked diff' });
  });
  it('keeps committed waiver cancellation warning visible with failed session IDs', async () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    Object.assign(fixture.tasks.get('t_p')!, { assignee: 'pt', mode: 'review-plan' });
    fixture.events.push({ seq: 10, chainId: 'ch_running', taskId: 't_p', kind: 'review/failed', payload: {}, author: 'system', at: 10 });
    const store = createBoardStore({ fetchImpl: async () => new Response(JSON.stringify({ ok: true, committed: true,
      cancellationFailures: [{ taskId: 't_rework', sessionId: 'kbn-t_rework', code: 'cancel-failed' }] }), { status: 200 }) });
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={action => store.postAction(action)} />);
    fireEvent.click(screen.getByRole('button', { name: '豁免评审' }));
    fireEvent.change(screen.getByLabelText('豁免理由'), { target: { value: 'accept plan' } });
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    const warning = await screen.findByRole('alert');
    expect(warning.textContent).toMatch(/豁免已提交.*仍可能运行.*手动停止.*kbn-t_rework/);
    expect(screen.getByRole('button', { name: '已豁免' }).getAttribute('disabled')).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(screen.getByRole('dialog', { name: '豁免评审' })).toBeTruthy();
    expect(store.getSnapshot().actionError).toBeNull();
  });

  it('does not submit a committed waiver again when Enter is pressed', async () => {
    history.replaceState({ kanbanTaskId: 't_p' }, '');
    const fixture = workflowFixture();
    Object.assign(fixture.tasks.get('t_p')!, { assignee: 'pt', mode: 'review-plan' });
    fixture.events.push({ seq: 10, chainId: 'ch_running', taskId: 't_p', kind: 'review/failed', payload: {}, author: 'system', at: 10 });
    const store = createBoardStore({ fetchImpl: async () => new Response(JSON.stringify({ ok: true, committed: true,
      cancellationFailures: [{ taskId: 't_rework', sessionId: 'kbn-t_rework', code: 'cancel-failed' }] }), { status: 200 }) });
    const postAction = vi.fn((action: unknown) => store.postAction(action));
    render(<KanbanBoard snapshot={snapshot({ board: fixture })} postAction={postAction} />);
    fireEvent.click(screen.getByRole('button', { name: '豁免评审' }));
    fireEvent.change(screen.getByLabelText('豁免理由'), { target: { value: 'accept plan' } });
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(postAction).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText('豁免理由'), { key: 'Enter' });
    expect(postAction).toHaveBeenCalledTimes(1);
  });

});
