// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CompletionReceipt } from '../../client/CompletionReceipt.js';
import { createBoardStore, type BoardClientSnapshot, type BoardStore, type EventSourceLike } from '../../client/board-store.js';
import { workflowFixture } from './workflow-fixtures.js';
import { runtimeIndexToWire, runtimeTargetKey } from '../../src/domain/runtime-execution.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { ChainStatus } from '../../src/domain/types.js';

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
    expect(status.textContent).toContain('中断');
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
  it('shows card completion as a single dismissible success line', () => {
    const { store } = fixture();
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('卡片已完成');
    expect(status.textContent).toContain('✓');
    expect(status.textContent).not.toContain('整链状态');
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
  });

  it('keeps the completed card notice compact while the chain remains pending', () => {
    const { board, store } = fixture();
    board.chains.get('ch_running')!.status = 'awaiting-human-acceptance' as ChainStatus;
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('卡片已完成');
    expect(status.textContent).not.toContain('整链');
  });

  it('turns a human-decision failure into a decision with facts, options, suggestion and consequence', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'failed' });
    board.events.push({
      seq: 30, chainId: task.chainId, taskId: task.id, kind: 'task/failed',
      payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
      author: 'system', at: 30,
    });
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('待你决定');
    expect(status.textContent).not.toContain('执行失败');
    fireEvent.click(screen.getByRole('button', { name: '展开待你决定详情' }));
    const decision = screen.getByRole('note', { name: '待你决定' });
    expect(decision.textContent).toContain('事实：');
    expect(decision.textContent).toContain('现有选项：');
    expect(decision.textContent).toContain('建议：');
    expect(decision.textContent).toContain('不处理的后果：');
    expect(decision.textContent).not.toContain('截止时间');
  });

  it('collapses a decision receipt to one summary line and expands it into a scrollable body', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'failed' });
    board.events.push({
      seq: 30, chainId: task.chainId, taskId: task.id, kind: 'task/failed',
      payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
      author: 'system', at: 30,
    });
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    const toggle = screen.getByRole('button', { name: '展开待你决定详情' });
    const bodyId = toggle.getAttribute('aria-controls')!;
    const body = document.getElementById(bodyId)!;
    // Collapsed: one line with the title and a truncated summary, the detail body hidden.
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('待你决定');
    expect(toggle.textContent).toContain('plan-revision-required: needs approval');
    expect(toggle.textContent).toContain('展开');
    expect(status.className).not.toContain('dsh-kb-completion-receipt--expanded');
    expect(body.hidden).toBe(true);
    expect(body.textContent).toContain('事实：');
    // The close button stays on the compact row and dismisses the whole receipt.
    const close = screen.getByRole('button', { name: '关闭提示' });
    expect(toggle.parentElement?.contains(close)).toBe(true);
    // Expand: the body becomes visible with the full fact, options and consequence.
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '收起待你决定详情' }).getAttribute('aria-expanded')).toBe('true');
    expect(body.hidden).toBe(false);
    expect(body.textContent).toContain('整链状态：');
    expect(body.textContent).toContain('当前等待：');
    expect(body.textContent).toContain('下一步：');
    expect(screen.getByRole('status', { name: '任务状态' }).className)
      .toContain('dsh-kb-completion-receipt--expanded');
    // Collapse again returns to the single summary line.
    fireEvent.click(screen.getByRole('button', { name: '收起待你决定详情' }));
    expect(body.hidden).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
  });

  it('keeps the collapsed decision summary on one line even when the reason is long', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'blocked' });
    board.events.push({
      seq: 30, chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
      payload: { reason: 'approved method cannot execute; '.repeat(20), category: 'plan-revision-required', owner: 'human-decision' },
      author: 'system', at: 30,
    });
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const toggle = screen.getByRole('button', { name: '展开待你决定详情' });
    const summary = toggle.querySelector('.dsh-kb-completion-receipt__summary') as HTMLElement;
    expect(summary.textContent).toContain('approved method cannot execute');
    expect(toggle.textContent).toContain('展开');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)!.hidden).toBe(true);
  });

  it('shows a model-unavailable interruption as system recovery rather than an empty human decision', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const identity = { target, roundId: 'round', attemptId: 'attempt', sessionId: task.sessionId };
    board.tasks.set(task.id, { ...task, status: 'interrupted' });
    board.runtime.adoptedChains.set(task.chainId, DEFAULT_RUNTIME_POLICY);
    board.runtime.currentByTarget.set(runtimeTargetKey(target), {
      target, roundId: 'round', attemptId: 'attempt', interruptionId: 'stop-model',
    });
    board.runtime.interruptions.set('stop-model', {
      id: 'stop-model', identity, target, code: 'model-unavailable', category: 'environment-unavailable',
      source: 'host', confidence: 'verified', detail: 'model-unavailable: provider offline', evidenceRefs: [],
    });
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('中断');
    expect(status.textContent).toContain('model-unavailable: provider offline');
    expect(status.textContent).not.toContain('待你决定');
  });

  it('points a formal D revision decision at the D card Ask Me candidate', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'blocked' });
    board.events.push(
      { seq: 30, chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
        payload: { reason: 'approved method cannot execute', category: 'plan-revision-required', owner: 'human-decision',
          failureFact: { code: 'revision-approval-required', owner: 'human-decision', category: 'plan-revision-required',
            nextAction: 'Review candidate rev-receipt-7 in the owning session using Ask Me before resuming D.' } },
        author: 'system', at: 30 },
      { seq: 31, chainId: task.chainId, taskId: task.id, kind: 'task/commented',
        payload: { body: '[revision-request] candidateId=rev-receipt-7; waiting for Ask Me.' }, author: 'system', at: 31 },
    );
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: '展开待你决定详情' }));
    const decision = screen.getByRole('note', { name: '待你决定' });
    expect(decision.textContent).toContain('待批准方法修订');
    expect(decision.textContent).toContain('在原 D 卡会话通过 Ask Me 批准或拒绝，输入 /resume 可重开弹窗（rev-receipt-7）');
    expect(decision.textContent).not.toContain('等待 D 通过受控修订路径');
  });

  it('recovers a pending revision candidate from persisted events when the board has no contract index', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'blocked' });
    const candidate = {
      id: 'rev-from-events-1',
      ref: { id: 'rev-from-events-1', revision: 1, digest: 'a'.repeat(64) },
      artifact: { path: 'objects/c.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
      requestingTaskId: task.id,
    };
    board.events.push(
      { seq: 30, chainId: task.chainId, taskId: task.id, kind: 'contract/revision-requested',
        payload: { candidate, oldRefs: {} }, author: 'system', at: 30 },
      { seq: 31, chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
        payload: { reason: 'revision awaits approval', category: 'plan-revision-required', owner: 'human-decision',
          failureFact: { code: 'revision-approval-required', owner: 'human-decision', category: 'plan-revision-required' } },
        author: 'd', at: 31 },
    );
    // No contracts on the board snapshot, exactly like the wire hydrate path.
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: '展开待你决定详情' }));
    const decision = screen.getByRole('note', { name: '待你决定' });
    expect(decision.textContent).toContain('在原 D 卡会话通过 Ask Me 批准或拒绝，输入 /resume 可重开弹窗（rev-from-events-1）');
  });

  it('shows system-managed waiting as a single dismissible error line', () => {
    const { board, store } = fixture('running');
    const task = board.tasks.get('t_d')!;
    board.tasks.set(task.id, { ...task, status: 'blocked' });
    board.events.push({
      seq: 30, chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
      payload: { reason: 'lock timeout while acquiring task lock', category: 'environment', owner: 'agent' },
      author: 'system', at: 30,
    });
    render(<CompletionReceipt session={{ sessionId: 'kbn-t_d' }} store={store} />);
    const status = screen.getByRole('status', { name: '任务状态' });
    expect(status.textContent).toContain('系统处理中');
    expect(status.textContent).toContain('!');
    expect(status.textContent).not.toContain('当前等待');
    expect(status.textContent).not.toMatch(/继续|解除阻塞|修字段|重跑/);
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByRole('status', { name: '任务状态' })).toBeNull();
  });
});
