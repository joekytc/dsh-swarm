// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TaskDrawer } from '../../client/TaskDrawer.js';
import type { Chain, KanbanEvent, Task, Handoff, SpecCard } from '../../src/domain/types.js';

const events: KanbanEvent[] = [
  { seq: 0, chainId: 'ch_1', taskId: 't_1', kind: 'task/created', payload: {}, author: 'v', at: 0 },
  { seq: 1, chainId: 'ch_1', taskId: 't_1', kind: 'task/claimed', payload: {}, author: 'system', at: 1 },
  { seq: 2, chainId: 'ch_1', taskId: 't_1', kind: 'task/completed', payload: { summary: 'ok' }, author: 'w', at: 2 },
];
const handoff: Handoff = { summary: 'synced', metadata: { kb_url: 'http://x', changed_files: ['a.md'] }, completedAt: 2 };
const task: Task = { id: 't_1', chainId: 'ch_1', title: 'w2', body: '', assignee: 'w', status: 'done', mode: 'kb', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_1', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
const chain: Chain = { id: 'ch_1', title: '用户登录重构', status: 'executing', rootTaskId: task.id, specCardId: 'sc_1', ownerSessionId: 's', workspaceDir: null, createdAt: 0 };
const specCard: SpecCard = {
  id: 'sc_1', chainId: chain.id, status: 'approved',
  sections: { problem: 'Problem text', solution: 'Solution text', user_stories: ['Story'], impl_decisions: ['Decision'], testing: 'Testing text', out_of_scope: 'Out text' },
  attachments: [], targetBranch: null, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
};

function renderDetail(over: Partial<Parameters<typeof TaskDrawer>[0]> = {}) {
  return render(
    <TaskDrawer
      task={task} chain={chain} events={events} handoff={handoff} parentHandoffs={[]}
      specCard={specCard} upstream={[]} downstream={[]} onComment={() => {}} onAction={() => {}} onClose={() => {}}
      {...over}
    />,
  );
}

describe('TaskDrawer', () => {
  it('shows the persisted completion receipt without inventing a next step', () => {
    renderDetail();
    const receipt = screen.getByRole('region', { name: '完成回执' });
    expect(receipt.textContent).toContain('synced');
    expect(receipt.textContent).toContain('下一处理方：未知（无持久路由记录）');
    expect(receipt.textContent).not.toContain('整链完成');
  });

  it.each([
    ['d', 'execute'], ['dt', 'review-impl'], ['w', 'kb'],
  ] as const)('shows the persisted receipt for %s/%s', (assignee, mode) => {
    renderDetail({ task: { ...task, assignee, mode } });
    expect(screen.getByRole('region', { name: '完成回执' }).textContent).toContain(handoff.summary);
  });

  it('does not show a completion receipt for an unfinished task', () => {
    renderDetail({ task: { ...task, status: 'running' }, handoff: null });
    expect(screen.queryByRole('region', { name: '完成回执' })).toBeNull();
  });

  it('continues an interrupted card using its current runtime action', async () => {
    const onAction = vi.fn().mockResolvedValue({ ok: true });
    const target = { kind: 'task' as const, chainId: 'ch_1', taskId: 't_1' };
    renderDetail({ task: { ...task, status: 'interrupted' }, continueAction: { target, interruptionId: 'interrupt-1' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({
      type: 'continue', taskId: 't_1', target, expectedInterruptionId: 'interrupt-1', requestId: expect.any(String),
    }));
    expect(await screen.findByText('已提交继续请求，等待系统派发。')).toBeTruthy();
  });

  it('rotates a vanished session only through the human action', async () => {
    const onAction = vi.fn().mockResolvedValue({ ok: true });
    const target = { kind: 'task' as const, chainId: 'ch_1', taskId: 't_1' };
    renderDetail({
      task: { ...task, status: 'interrupted' }, onAction,
      rotateSessionAction: { target, interruptionId: 'session-gone', sessionId: task.sessionId },
    });
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '换新会话继续' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({
      type: 'rotate-session', taskId: 't_1', requestId: expect.any(String),
    }));
    expect(await screen.findByText('已换新会话，等待系统派发。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '已换新会话' })).toHaveProperty('disabled', true);
  });

  it('keeps failed comments and sends edited continuation notes with a new request id', async () => {
    const onComment = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    const onAction = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true });
    renderDetail({ task: { ...task, status: 'interrupted' }, onComment, onAction,
      continueAction: { target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, interruptionId: 'int' } });
    fireEvent.click(screen.getByRole('tab', { name: '评论' }));
    const comment = screen.getByLabelText('添加评论') as HTMLTextAreaElement;
    fireEvent.change(comment, { target: { value: '补充事实' } });
    fireEvent.keyDown(comment, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(comment, { key: 'Enter', shiftKey: true });
    expect(onComment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('发送评论'));
    expect(await screen.findByText(/评论发送失败/)).toBeTruthy();
    expect(comment.value).toBe('补充事实');
    fireEvent.click(screen.getByText('发送评论'));
    expect(await screen.findByText(/评论已发送/)).toBeTruthy();
    expect(comment.value).toBe('');
    expect(onAction).not.toHaveBeenCalled();
    const note = screen.getByLabelText('续跑说明');
    for (const value of ['先核对', '先核对两仓']) {
      fireEvent.change(note, { target: { value } });
      fireEvent.click(screen.getByText('继续'));
      expect(onAction.mock.calls.at(-1)![0].continuationNote).toBe(value);
      await screen.findByText(value === '先核对' ? /继续失败/ : /已提交继续请求/);
    }
    expect(onAction.mock.calls[0]![0].requestId).not.toBe(onAction.mock.calls[1]![0].requestId);
  });

  it('reuses the request id after a continuation error', async () => {
    const onAction = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: true });
    renderDetail({
      task: { ...task, status: 'interrupted' },
      continueAction: { target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, interruptionId: 'interrupt-1' },
      onAction,
    });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(await screen.findByText(/继续失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(await screen.findByText('已提交继续请求，等待系统派发。')).toBeTruthy();
    expect(onAction.mock.calls[1]![0].requestId).toBe(onAction.mock.calls[0]![0].requestId);
  });

  it('does not expose continue without a current action or on a read-only card', () => {
    const { rerender } = renderDetail({ task: { ...task, status: 'interrupted' } });
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    rerender(<TaskDrawer task={{ ...task, status: 'interrupted' }} chain={chain} events={events} handoff={null}
      parentHandoffs={[]} specCard={specCard} upstream={[]} downstream={[]} onComment={() => {}} onAction={() => {}} onClose={() => {}}
      readOnly continueAction={{ target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, interruptionId: 'interrupt-1' }} />);
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  });

  it('submits the sole supported recovery action for a V2 blocked task', async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    renderDetail({ task: { ...task, status: 'blocked', blockedEpochId: 'epoch' }, dispositions: ['continue'], onAction });
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByRole('radio', { checked: true })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '服务已恢复' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'continue', expectedBlockEpochId: 'epoch' }));
    expect(await screen.findByText(/已解除阻塞/)).toBeTruthy();
  });
  it('renders overview first and exposes all five tabs', () => {
    renderDetail();
    expect(screen.getByRole('tab', { name: '概览', selected: true })).toBeTruthy();
    for (const name of ['轨迹', '交接', '规格', '评论']) expect(screen.getByRole('tab', { name })).toBeTruthy();
    expect(screen.getByText('W / wiki-bridge')).toBeTruthy();
  });

  it('shows structured handoff evidence and approved spec as read-only', () => {
    renderDetail();
    fireEvent.click(screen.getByRole('tab', { name: '交接' }));
    expect(screen.getAllByText('synced').length).toBeGreaterThan(0);
    expect(screen.getByText((content) => content.includes('a.md'))).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '规格' }));
    expect(screen.getAllByText(/Problem/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('textbox', { name: /Problem/ })).toBeNull();
  });

  it('shows only actions legal for the current task status', () => {
    renderDetail();
    expect(screen.queryByRole('button', { name: '阻塞' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
    expect(screen.getByRole('button', { name: '归档' })).toBeTruthy();
  });

  it('does not expose the generic archive action on a blocked card', () => {
    renderDetail({ task: { ...task, status: 'blocked' } });
    expect(screen.getByRole('button', { name: '解除阻塞' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
  });

  it.each([
    ['blocked', 'lock timeout while acquiring task lock', 'environment', 'agent'],
    ['failed', 'stale-session: session invalidated', 'environment', 'agent'],
  ] as const)('hides manual archive on a system-managed %s card', (status, reason, category, owner) => {
    const kind = status === 'failed' ? 'task/failed' : 'task/blocked';
    renderDetail({
      task: { ...task, status },
      events: [...events, {
        seq: 10, chainId: 'ch_1', taskId: 't_1', kind,
        payload: { reason, category, owner }, author: 'system', at: 10,
      }],
    });
    expect(screen.getByText('系统处理中')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
  });

  it('解除阻塞先选处置再填说明，成功后提交 epoch 与 requestId 并显示反馈', async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    renderDetail({ task: { ...task, status: 'blocked', blockedEpochId: 'blocked-epoch-1' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    expect(screen.getByRole('dialog', { name: '解除阻塞' })).toBeTruthy();
    expect((screen.getByLabelText('补充说明') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(screen.getByText('请先选择处置方式')).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: /我改好了外部条件/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(screen.getByText('请填写补充说明（必填，用于审计留痕）')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '依赖服务已经恢复' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(onAction).toHaveBeenCalledOnce();
    const action = onAction.mock.calls[0]![0] as Record<string, unknown>;
    expect(action).toMatchObject({
      type: 'unblock', taskId: 't_1', reason: '依赖服务已经恢复', disposition: 'external-fixed',
      expectedBlockEpochId: 'blocked-epoch-1',
    });
    expect(typeof action['requestId']).toBe('string');
    expect(await screen.findByText(/已解除阻塞/)).toBeTruthy();
  });

  it('解除请求失败后重试复用同一 requestId 和 block epoch', async () => {
    const onAction = vi.fn().mockRejectedValueOnce(new Error('temporary network failure')).mockResolvedValueOnce(undefined);
    renderDetail({ task: { ...task, status: 'blocked', blockedEpochId: 'blocked-epoch-retry' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    fireEvent.click(screen.getByRole('radio', { name: /继续修/ }));
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '继续处理已记录问题' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/解除阻塞失败/)).toBeTruthy();
    const firstRequest = onAction.mock.calls[0]![0] as Record<string, unknown>;

    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/已解除阻塞/)).toBeTruthy();
    const secondRequest = onAction.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondRequest['requestId']).toBe(firstRequest['requestId']);
    expect(secondRequest['expectedBlockEpochId']).toBe('blocked-epoch-retry');
  });

  it('失败后修改处置内容会生成新的幂等请求号', async () => {
    const onAction = vi.fn().mockRejectedValueOnce(new Error('temporary network failure')).mockResolvedValueOnce(undefined);
    renderDetail({ task: { ...task, status: 'blocked', blockedEpochId: 'blocked-epoch-edited' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    fireEvent.click(screen.getByRole('radio', { name: /继续修/ }));
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '第一条继续说明' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/解除阻塞失败/)).toBeTruthy();
    const firstRequest = onAction.mock.calls[0]![0] as Record<string, unknown>;

    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '修改后的继续说明' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/已解除阻塞/)).toBeTruthy();
    const secondRequest = onAction.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondRequest['reason']).toBe('修改后的继续说明');
    expect(secondRequest['requestId']).not.toBe(firstRequest['requestId']);
  });

  it('解除失败时显示错误且绝不显示成功，也不会关闭处置弹层', async () => {
    const onAction = vi.fn().mockRejectedValue(new Error('server rejected'));
    renderDetail({ task: { ...task, status: 'blocked' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    fireEvent.click(screen.getByRole('radio', { name: /继续修/ }));
    fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: 'fix the failing check' } });
    fireEvent.click(screen.getByRole('button', { name: '确认解除' }));
    expect(await screen.findByText(/解除阻塞失败/)).toBeTruthy();
    expect(screen.queryByText(/已解除阻塞/)).toBeNull();
    expect(screen.getByRole('dialog', { name: '解除阻塞' })).toBeTruthy();
  });

  it('评审卡 fail 后豁免弹窗：空理由点击有校验反馈 + 提交 waive-review + 成功提示（2026-09-15）', async () => {
    const reviewTask: Task = { ...task, id: 't_pt', title: '计划复审', assignee: 'pt', mode: 'review-plan', status: 'done' };
    const reviewEvents: KanbanEvent[] = [
      ...events,
      { seq: 3, chainId: 'ch_1', taskId: 't_pt', kind: 'review/failed', payload: { reviewTaskId: 't_pt', targetTaskId: 't_1' }, author: 'system', at: 3 },
    ];
    const onAction = vi.fn();
    renderDetail({ task: reviewTask, events: reviewEvents, onAction });
    // 2026-09-15：改为弹窗确认——header 内不得出现行内输入框/弹窗
    expect(screen.queryByLabelText('豁免理由')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '豁免评审' }));
    expect(screen.getByRole('dialog', { name: '豁免评审' })).toBeTruthy();
    // 空理由点击 → 校验反馈（不得静默无反应）
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    expect(screen.getByText('请填写豁免理由（必填，用于审计留痕）')).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();
    // 填理由 → 提交 + 成功提示
    fireEvent.change(screen.getByLabelText('豁免理由'), { target: { value: '非业务阻塞' } });
    fireEvent.click(screen.getByRole('button', { name: '确认豁免' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'waive-review', taskId: 't_pt', reason: '非业务阻塞' });
    expect(await screen.findByText(/链路将继续推进/)).toBeTruthy();
  });

  it('非评审卡（或评审已 waived）不显示豁免评审按钮', () => {
    renderDetail();
    expect(screen.queryByRole('button', { name: '豁免评审' })).toBeNull();
    const waivedTask: Task = { ...task, id: 't_pt', title: '计划复审', assignee: 'pt', mode: 'review-plan', status: 'done' };
    const waivedEvents: KanbanEvent[] = [
      ...events,
      { seq: 3, chainId: 'ch_1', taskId: 't_pt', kind: 'review/failed', payload: {}, author: 'system', at: 3 },
      { seq: 4, chainId: 'ch_1', taskId: 't_pt', kind: 'review/waived', payload: {}, author: 'human', at: 4 },
    ];
    renderDetail({ task: waivedTask, events: waivedEvents });
    expect(screen.queryByRole('button', { name: '豁免评审' })).toBeNull();
  });

  it('shows retry for failed tasks', () => {
    const onAction = vi.fn();
    renderDetail({ task: { ...task, status: 'failed' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'retry', taskId: 't_1' });
  });

  it.each([
    ['lock timeout while acquiring task lock', 'lock timeout'],
    ['stale-session: session invalidated', 'stale-session'],
    ['transient io while reading snapshot', 'transient io'],
    ['snapshot invalid after reload', 'snapshot invalid'],
    ['kb-unreachable: linkage failed', 'kb-unreachable'],
    ['field error: metadata.worktree_dir invalid', 'field error'],
    ['plugin exception: handler crashed', 'plugin exception'],
    ['unauthorized but system retry scheduled', 'unauthorized but system retry'],
  ])('keeps recoverable system fault visible without asking the user to continue, unblock, fix fields or rerun: %s', (reason, label) => {
    const onAction = vi.fn();
    const { unmount } = renderDetail({
      task: { ...task, status: 'blocked' },
      events: [...events, { seq: 10, chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked', payload: { reason, category: 'environment', owner: 'agent' }, author: 'system', at: 10 }],
      dispositions: ['continue'],
      onAction,
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain(label);
    expect(text).toContain('系统正在处理，无需操作');
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    expect(text).not.toContain('修字段');
    expect(text).not.toContain('重跑');
    unmount();
  });

  it('keeps a real human decision and its risk visible instead of hiding it', () => {
    const onAction = vi.fn();
    renderDetail({
      task: { ...task, status: 'blocked' },
      events: [...events, { seq: 10, chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked',
        payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
        author: 'system', at: 10 }],
      dispositions: ['continue'],
      onAction,
    });
    expect(screen.getByText(/需要你决定：plan-revision-required/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '解除阻塞' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '解除阻塞' }).closest('div')).toBeTruthy();
  });

  it('renders D formal revision approval as a D card Ask Me decision without an ordinary unblock', () => {
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    renderDetail({
      task: { ...task, status: 'blocked', assignee: 'd', mode: 'execute' },
      events: [
        ...events,
        { seq: 20, chainId: chain.id, taskId: task.id, kind: 'task/blocked',
          payload: { reason: 'approved method cannot execute', category: 'plan-revision-required', owner: 'human-decision',
            failureFact: { code: 'revision-approval-required', owner: 'human-decision', category: 'plan-revision-required',
              nextAction: 'Review candidate rev-ui-9 in the owning session using Ask Me before resuming D.' } },
          author: 'system', at: 20 },
        { seq: 21, chainId: chain.id, taskId: task.id, kind: 'task/commented',
          payload: { body: '[revision-request] candidateId=rev-ui-9; waiting for Ask Me.' }, author: 'system', at: 21 },
      ],
      runtime: { v2: true, chainId: chain.id, taskId: task.id, lifecycle: 'blocked', activity: 'blocked',
        delivery: null, identity: null, stop: null, waitingFor: null, actions: [{ kind: 'none' }] },
      dispositions: [],
    });
    const text = screen.getByRole('note', { name: '待你决定' }).textContent ?? '';
    expect(text).toContain('待批准方法修订');
    expect(text).toContain('在原 D 卡会话通过 Ask Me 批准或拒绝，输入 /resume 可重开弹窗（rev-ui-9）');
    expect(text).toContain('Ask Me');
    expect(text).not.toContain('等待 D 通过受控修订路径');
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
  });

  it('exposes the server-qualified budget continuation as an explicit finite-window approval', async () => {
    const onAction = vi.fn().mockResolvedValue({ ok: true });
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    renderDetail({
      task: { ...task, status: 'interrupted', assignee: 'd', mode: 'execute' },
      events: [...events, { seq: 10, chainId: chain.id, taskId: task.id, kind: 'runtime/interrupted',
        payload: { id: 'int-green', code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'contract true-green failure budget exhausted: 5/5 for obligation-a',
          evidenceRefs: ['quality-obligation:obligation-a'] }, author: 'system', at: 10 }],
      runtime: { v2: true, chainId: chain.id, taskId: task.id, lifecycle: 'interrupted', activity: 'interrupted',
        delivery: null, identity: null,
        stop: { code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'contract true-green failure budget exhausted: 5/5 for obligation-a',
          evidenceRefs: ['quality-obligation:obligation-a'] },
        waitingFor: null,
        actions: [{ kind: 'continue', target, interruptionId: 'int-green', noteOptional: true }] },
      continueAction: { target, interruptionId: 'int-green' },
      onAction,
    });
    fireEvent.click(screen.getByRole('button', { name: '批准追加验证预算' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({
      type: 'continue', taskId: task.id, expectedInterruptionId: 'int-green',
    }));
    expect(await screen.findByText('已提交继续请求，等待系统派发。')).toBeTruthy();
    expect(screen.getByRole('note', { name: '待你决定' }).textContent).toContain('在任务卡批准追加有限验证预算');
  });

  it('does not promise a new window when the server action only clears a superseded gate', async () => {
    const onAction = vi.fn().mockResolvedValue({ ok: true });
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    const action = {
      kind: 'continue' as const, target, interruptionId: 'int-superseded',
      noteOptional: true, grantsWindow: false,
    };
    renderDetail({
      task: { ...task, status: 'interrupted', assignee: 'd', mode: 'execute' },
      events: [...events, { seq: 10, chainId: chain.id, taskId: task.id, kind: 'runtime/interrupted',
        payload: { id: 'int-superseded', code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'old GREEN window was superseded by the active contract',
          evidenceRefs: ['quality-obligation:obligation-a'] }, author: 'system', at: 10 }],
      runtime: {
        v2: true, chainId: chain.id, taskId: task.id, lifecycle: 'interrupted', activity: '中断',
        delivery: null, identity: null, waitingFor: null,
        stop: {
          code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'old GREEN window was superseded by the active contract',
          evidenceRefs: ['quality-obligation:obligation-a'],
        },
        actions: [action],
      },
      continueAction: action,
      onAction,
    });
    expect(screen.queryByRole('button', { name: '批准追加验证预算' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清理旧门禁并继续' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({
      type: 'continue', taskId: task.id, expectedInterruptionId: 'int-superseded',
    }));
    expect(screen.getByRole('note', { name: '待你决定' }).textContent).toContain('不会追加新窗口');
  });

  it('offers a finite rework-window decision on a completed review card without reopening it', async () => {
    const onAction = vi.fn().mockResolvedValue({ ok: true });
    const reviewTask: Task = { ...task, assignee: 'dt', mode: 'review-impl', status: 'done' };
    const target = { kind: 'orchestration' as const, chainId: chain.id, phase: 'dt' as const };
    renderDetail({
      task: reviewTask,
      runtime: {
        v2: true, chainId: chain.id, taskId: reviewTask.id, lifecycle: 'done', activity: '完成',
        delivery: null, identity: null, waitingFor: null,
        stop: { code: 'rework-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'DT review lineage exhausted its rework window',
          evidenceRefs: ['rework-role:dt', 'rework-root:t_d'] },
        actions: [{ kind: 'continue', target, interruptionId: 'int-rework', noteOptional: true }],
      },
      continueAction: { target, interruptionId: 'int-rework' },
      onAction,
    });
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '续跑说明' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '批准新增返工窗口' }));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({
      type: 'continue', taskId: reviewTask.id, target, expectedInterruptionId: 'int-rework',
    }));
    expect(onAction.mock.calls.at(-1)![0]).not.toHaveProperty('continuationNote');
    expect(await screen.findByText('已提交继续请求，等待系统派发。')).toBeTruthy();
  });

  it('shows a model-unavailable V2 interruption as environment recovery instead of a human decision', () => {
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    renderDetail({
      task: { ...task, status: 'interrupted' },
      events: [...events, { seq: 10, chainId: chain.id, taskId: task.id, kind: 'runtime/interrupted',
        payload: { id: 'stop-model', code: 'model-unavailable', category: 'environment-unavailable',
          confidence: 'verified', detail: 'model-unavailable: provider offline', evidenceRefs: [] },
        author: 'system', at: 10 }],
      runtime: { v2: true, chainId: chain.id, taskId: task.id, lifecycle: 'interrupted', activity: 'interrupted',
        delivery: null, identity: null,
        stop: { code: 'model-unavailable', category: 'environment-unavailable', confidence: 'verified',
          detail: 'model-unavailable: provider offline', evidenceRefs: [] }, waitingFor: null,
        actions: [{ kind: 'continue', target, interruptionId: 'stop-model', noteOptional: true }] },
      continueAction: { target, interruptionId: 'stop-model' },
    });
    expect(screen.queryByRole('note', { name: '待你决定' })).toBeNull();
    expect(screen.getByRole('button', { name: '继续恢复' })).toBeTruthy();
    expect(screen.getByText(/model-unavailable: provider offline/)).toBeTruthy();
  });

  it('requires a second click before destructive archive fires', () => {
    const onAction = vi.fn();
    renderDetail({ task: { ...task, status: 'failed' }, onAction });
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认归档' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'archive', taskId: 't_1' });
  });

  it('shows full chain progress instead of misreporting it when an unrelated sibling is blocked', () => {
    const fixtureEvents: KanbanEvent[] = [
      ...events,
      { seq: 20, chainId: 'ch_1', taskId: 't_side', kind: 'task/blocked',
        payload: { reason: 'lock timeout while acquiring task lock', category: 'environment', owner: 'agent' },
        author: 'system', at: 20 },
    ];
    const sideTask: Task = { ...task, id: 't_side', title: '侧支任务', status: 'blocked', parents: [], children: [] };
    renderDetail({
      task, events: fixtureEvents, chainProgress: '系统处理中', upstream: [], downstream: [],
    });
    expect(screen.getAllByText('整链状态：系统处理中').length).toBeGreaterThan(0);
    const receipt = screen.getByRole('region', { name: '完成回执' });
    expect(receipt.textContent).toContain('整链状态：系统处理中');
    expect(receipt.textContent).toContain('当前等待：');
    expect(receipt.textContent).toContain('下一步：');
    void sideTask;
  });

  it('offers the current epoch recheck even when the diagnosis belongs to the system', () => {
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    renderDetail({
      task: { ...task, status: 'blocked', blockedEpochId: 'bound-epoch' },
      events: [...events, { seq: 10, chainId: chain.id, taskId: task.id, kind: 'task/blocked',
        payload: { reason: 'runner-interrupted: offline', owner: 'human-env', category: 'environment' }, author: 'system', at: 10 }],
      runtime: { v2: true, chainId: chain.id, taskId: task.id, lifecycle: 'blocked', activity: 'blocked',
        delivery: null, identity: null, stop: null, waitingFor: null,
        actions: [{ kind: 'disposition', target, dispositions: ['continue'], reasonRequired: true }] },
      dispositions: ['continue'],
    });
    expect(screen.getByLabelText('当前等待').textContent).not.toContain('自动恢复');
    fireEvent.click(screen.getByRole('button', { name: '解除阻塞' }));
    expect(screen.getByRole('radio', { name: /继续修/ })).toBeTruthy();
  });

  it('keeps system-managed diagnosis visible without a user decision or recovery buttons', () => {
    renderDetail({
      task: { ...task, status: 'blocked' },
      events: [...events, { seq: 10, chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked',
        payload: { reason: 'kb-unreachable: linkage failed', category: 'environment', owner: 'agent' },
        author: 'system', at: 10 }],
      dispositions: ['continue'],
    });
    expect(screen.queryByLabelText('待你决定')).toBeNull();
    const waiting = screen.getByLabelText('当前等待');
    expect(waiting.textContent).toContain('等待系统自动恢复');
    expect(waiting.textContent).toContain('无需操作');
    expect(screen.getByText(/kb-unreachable: linkage failed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除阻塞' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('renders one aggregated decision with fact, option, suggestion and consequence for a human decision', () => {
    renderDetail({
      task: { ...task, status: 'blocked' },
      events: [...events, { seq: 10, chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked',
        payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
        author: 'system', at: 10 }],
      dispositions: ['continue'],
    });
    const decisions = screen.getAllByRole('note', { name: '待你决定' });
    expect(decisions).toHaveLength(1);
    const text = decisions[0]!.textContent ?? '';
    expect(text).toContain('需修订已批准计划');
    expect(text).toContain('事实：');
    expect(text).toContain('现有选项：');
    expect(text).toContain('等待 D 通过受控修订路径提交方法修订结果');
    expect(text).toContain('建议：');
    expect(text).toContain('不处理的后果：');
    expect(text).not.toContain('截止时间');
  });

  it('does not offer a Continue action for a human-decision interruption with an old continue action', () => {
    renderDetail({
      task: { ...task, status: 'interrupted' },
      events: [...events, { seq: 10, chainId: 'ch_1', taskId: 't_1', kind: 'runtime/interrupted',
        payload: { id: 'int-green', code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
          detail: 'contract true-green failure budget exhausted: 5/5 for obligation-a',
          evidenceRefs: ['quality-obligation:obligation-a'] },
        author: 'system', at: 10 }],
      continueAction: { target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, interruptionId: 'int-green' },
    });
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
    expect(screen.getByText(/需要你决定/)).toBeTruthy();
    expect(screen.getByRole('note', { name: '待你决定' }).textContent).toContain('验证预算');
  });

  it('running 任务不显示任何操作按钮（操作收敛为非 running 态专属）', () => {
    const onAction = vi.fn();
    renderDetail({ task: { ...task, status: 'running' }, onAction });
    for (const name of ['完成', '阻塞', '确认完成', '确认阻塞', '归档', '解除阻塞', '重试']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(onAction).not.toHaveBeenCalled();
  });

  it('shows unread updates without switching tabs, and surfaces failed-action retry', () => {
    const onRetry = vi.fn();
    renderDetail({ unreadCount: 2, actionError: { taskId: 't_1', message: 'boom' }, onRetry });
    expect(screen.getByRole('tab', { name: '概览', selected: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: /2 条新更新/ })).toBeTruthy();
    expect(screen.getByText(/boom/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试操作' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('jumps to the timeline tab only when the unread badge is clicked', () => {
    renderDetail({ unreadCount: 1 });
    fireEvent.click(screen.getByRole('button', { name: /1 条新更新/ }));
    expect(screen.getByRole('tab', { name: '轨迹', selected: true })).toBeTruthy();
  });

  it('shows dependencies and retry info in the overview', () => {
    const parent: Task = {
      id: 't_p', chainId: 'ch_1', title: 'p-title', body: 'p body', assignee: 'p', status: 'done', mode: 'openspec',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-t_p', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
    };
    renderDetail({ task: { ...task, parents: ['t_p'], attempts: 2, status: 'failed' }, parentTasks: [parent] });
    expect(screen.getByText('p-title')).toBeTruthy();
    expect(screen.getByText(/2 次 · 可立即重试/)).toBeTruthy();
  });

  it('shows the parent task original text in the handoff tab', () => {
    const parent: Task = {
      id: 't_p', chainId: 'ch_1', title: 'p-title', body: 'p body 原文', assignee: 'p', status: 'done', mode: 'openspec',
      priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
      sessionId: 'kbn-t_p', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
    };
    renderDetail({ parentTasks: [parent] });
    fireEvent.click(screen.getByRole('tab', { name: '交接' }));
    expect(screen.getByText(/p body 原文/)).toBeTruthy();
  });

  it('renders spec card attachments in the spec tab', () => {
    renderDetail({
      specCard: { ...specCard, attachments: [{ name: 'repo.md', kind: 'file-prefetch', ref: '/workspace/repo.md' }] },
    });
    fireEvent.click(screen.getByRole('tab', { name: '规格' }));
    expect(screen.getByText('repo.md')).toBeTruthy();
    expect(screen.getByText('/workspace/repo.md')).toBeTruthy();
    expect(screen.getByText('file-prefetch')).toBeTruthy();
  });

  it('shows comment author and time in the comments tab', () => {
    const comment: KanbanEvent = {
      seq: 3, chainId: 'ch_1', taskId: 't_1', kind: 'task/commented', payload: { body: '返工：修复 X' }, author: 'human', at: 1000,
    };
    renderDetail({ events: [...events, comment] });
    fireEvent.click(screen.getByRole('tab', { name: '评论' }));
    expect(screen.getByText('human')).toBeTruthy();
    expect(screen.getByText(/返工：修复 X/)).toBeTruthy();
    expect(document.querySelector('.dsh-kb-detail time')).toBeTruthy();
  });

  it('styles the comment input as a dsh rounded send box', () => {
    renderDetail();
    fireEvent.click(screen.getByRole('tab', { name: '评论' }));
    const input = screen.getByRole('textbox', { name: '添加评论' });
    expect(input).toBeTruthy();
    expect(input.className).toContain('dsh-kb-comment-input');
    expect(input.getAttribute('placeholder')).toBe('添加评论，回车发送');
  });

  it('renders archived details as read-only without actions or comment input', () => {
    renderDetail({ task: { ...task, status: 'archived' }, readOnly: true });
    expect(screen.queryByRole('button', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '添加评论' })).toBeNull();
  });

  it('renders a human-readable timeline with labels, authors and summaries', () => {
    renderDetail();
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.getByText('任务创建')).toBeTruthy();
    expect(screen.getByText('任务认领')).toBeTruthy();
    expect(screen.getByText('任务完成')).toBeTruthy();
    expect(screen.getByText('wiki-bridge')).toBeTruthy();
    expect(screen.getByText('ok')).toBeTruthy();
  });

  it('highlights exception events in the timeline', () => {
    const blocked: KanbanEvent = {
      seq: 9, chainId: 'ch_1', taskId: 't_1', kind: 'task/blocked', payload: { reason: 'gave_up: max retries' }, author: 'system', at: 9,
    };
    renderDetail({ events: [...events, blocked] });
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.getByText('任务阻塞')).toBeTruthy();
    expect(screen.getByText('gave_up: max retries')).toBeTruthy();
    expect(document.querySelector('.dsh-kb-timeline__item--exception')).toBeTruthy();
  });

  it('folds consecutive heartbeats into a single counted line', () => {
    const heartbeats: KanbanEvent[] = [
      { seq: 4, chainId: 'ch_1', taskId: 't_1', kind: 'task/heartbeat', payload: {}, author: 'w', at: 4 },
      { seq: 5, chainId: 'ch_1', taskId: 't_1', kind: 'task/heartbeat', payload: {}, author: 'w', at: 5 },
      { seq: 6, chainId: 'ch_1', taskId: 't_1', kind: 'task/heartbeat', payload: {}, author: 'w', at: 6 },
    ];
    renderDetail({ events: [...events, ...heartbeats] });
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.getByText('任务心跳（3 次）')).toBeTruthy();
  });

  it('D(execute) 卡轨迹并入链级事件（链级转接点可见）', () => {
    const dTask: Task = { ...task, id: 't_d', title: '实现卡', assignee: 'd', mode: 'execute' };
    const dEvents: KanbanEvent[] = [
      { seq: 1, chainId: 'ch_1', taskId: 't_d', kind: 'task/created', payload: {}, author: 'v', at: 1 },
      { seq: 3, chainId: 'ch_1', taskId: 't_d', kind: 'task/completed', payload: { summary: 'ok' }, author: 'd', at: 3 },
      { seq: 4, chainId: 'ch_1', taskId: null, kind: 'chain/completed', payload: {}, author: 'system', at: 4 },
    ];
    renderDetail({ task: dTask, events: dEvents });
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.getByText('链路完成')).toBeTruthy();
    expect(screen.getByText('任务完成')).toBeTruthy();
  });

  it('非 D 卡轨迹不含链级事件（现状回归）', () => {
    const withChain: KanbanEvent[] = [
      ...events,
      { seq: 9, chainId: 'ch_1', taskId: null, kind: 'chain/completed', payload: {}, author: 'system', at: 9 },
    ];
    renderDetail({ events: withChain });
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.queryByText('链路完成')).toBeNull();
  });

  it('合入留痕评论在轨迹中显示为转接点（合入完成）而非普通评论', () => {
    const mergeComment: KanbanEvent = {
      seq: 3, chainId: 'ch_1', taskId: 't_1', kind: 'task/commented', payload: { body: '[merge-done] merged feat → main hash=abc' }, author: 'system', at: 3,
    };
    renderDetail({ events: [...events, mergeComment] });
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }));
    expect(screen.getByText('合入完成')).toBeTruthy();
    expect(screen.getByText('merged feat → main hash=abc')).toBeTruthy();
    expect(document.querySelector('.dsh-kb-timeline__item--success')).toBeTruthy();
  });
});
