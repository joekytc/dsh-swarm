// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { WorkflowRail } from '../../client/WorkflowRail.js';
import { deriveWorkflowBoard, type ChainFilter } from '../../client/workflow-model.js';
import { workflowFixture } from './workflow-fixtures.js';
import { setSessionsService } from '../../client/session-bridge.js';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';

function fakeSessions(ids: string[], open: ReturnType<typeof vi.fn> = vi.fn()): ISessions {
  const byId = Object.fromEntries(ids.map((id) => [id, { id, displayTitle: id, running: false, blank: false, updatedAt: 0 }]));
  const search = vi.fn(async (_query: string, _signal: AbortSignal) => ({
    ok: true as const,
    value: { items: [], hasMore: false },
  }));
  return { open, list: { getSnapshot: () => ({ ids, byId, phase: 'ready' }), subscribe: () => () => {} }, search } as unknown as ISessions;
}

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeEach(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => {
  setSessionsService(null);
  delete actEnvironment.IS_REACT_ACT_ENVIRONMENT;
});

const views = () => deriveWorkflowBoard(workflowFixture(), { selectedTaskId: null, now: 10_000 });

function railProps(over: Partial<Parameters<typeof WorkflowRail>[0]> = {}) {
  return {
    chains: views(), collapsedChainIds: new Set<string>(), query: '',
    statusFilter: new Set<ChainFilter>(), onToggleFilter: () => {}, onToggleChain: () => {}, onOpenTask: () => {}, ...over,
  };
}

describe('WorkflowRail', () => {
  it('shows system closeout status instead of asking the user to retry closeout', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.status = 'awaiting-merge-confirm';
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    fixture.auditWarnings.set('ch_running', {
      evidence: [{ source: 'contract-publication', detail: 'page unavailable', paths: [] }],
      warnedAt: 1, warnedSeq: 1,
      confirmedAt: null,
      confirmedBy: null,
      confirmedSeq: null,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    render(<WorkflowRail {...railProps({
      chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }),
    })} />);
    expect(screen.getByText('系统收尾中')).toBeTruthy();
    expect(screen.getByText(/page unavailable/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试收尾' })).toBeNull();
  });

  it('shows the persisted remote uncertainty on the chain', () => {
    const fixture = workflowFixture();
    fixture.events.push({ seq: 200, chainId: 'ch_running', taskId: 't_d', kind: 'chain/closeout-stage', author: 'system', at: 200, payload: {
      stage: 'remote-uncertain', binding: { repoDir: '/repo', targetBranch: 'dev', featureBranch: 'feature', worktreeDir: '/work', deliveryCommit: 'abc' },
    } });
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.getByText('远端合入结果待核验')).toBeTruthy();
  });

  it('主 Agent 会话入口打开需求澄清会话且不触发链折叠', () => {
    const fixture = workflowFixture();
    const chain = fixture.chains.get('ch_running')!;
    chain.ownerSessionId = 'clarify-chain-session';
    const onToggleChain = vi.fn();
    const open = vi.fn();
    setSessionsService(fakeSessions(['clarify-chain-session'], open));
    const onOpenView = vi.fn();
    const collapsedChainIds = new Set(['ch_running']);

    render(<WorkflowRail {...railProps({
      chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }),
      collapsedChainIds, onToggleChain, onOpenView,
    })} />);
    const title = screen.getByRole('button', { name: /用户登录重构/ });
    expect(title.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(within(title.closest('section')!).getByRole('button', { name: '会话' }));

    expect(open).toHaveBeenCalledWith('clarify-chain-session');
    expect(onOpenView).toHaveBeenCalledWith('chat', 'clarify-chain-session');
    expect(onToggleChain).not.toHaveBeenCalled();
    expect(title.getAttribute('aria-expanded')).toBe('false');
  });

  it('存量逻辑别名不猜测目标，也不弹窗，只提示无法直接跳转', async () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.ownerSessionId = 'session_main';
    const open = vi.fn();
    const sessions = fakeSessions(['main-session-1'], open);
    setSessionsService(sessions);
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);

    const title = screen.getByRole('button', { name: /用户登录重构/ });
    fireEvent.click(within(title.closest('section')!).getByRole('button', { name: '会话' }));

    expect((await screen.findByRole('status')).textContent).toContain('没有可直接打开的主 Agent 会话 ID');
    expect(open).not.toHaveBeenCalled();
    expect(sessions.search).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '选择主 Agent 会话' })).toBeNull();
  });

  it('宿主导航抛错时用 toast 提示', async () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.ownerSessionId = 'main-session-1';
    const open = vi.fn(() => { throw new Error('navigation failed'); });
    setSessionsService(fakeSessions(['main-session-1'], open));
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);

    const title = screen.getByRole('button', { name: /用户登录重构/ });
    fireEvent.click(within(title.closest('section')!).getByRole('button', { name: '会话' }));

    expect((await screen.findByRole('status')).textContent).toContain('打开会话失败');
    expect(open).toHaveBeenCalledWith('main-session-1');
  });

  it('expands the active chain and leaves a blocked warning visible when collapsed', () => {
    const fixture = workflowFixture();
    fixture.tasks.get('t_d')!.title = '实现认证中间件';
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.getByRole('button', { name: /用户登录重构/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('实现认证中间件')).toBeTruthy();
    expect(screen.getAllByText(/kb-unreachable/).length).toBeGreaterThan(0);
    // 2026-09-15：警告行单行截断但带 title 全文（hover 可读全，不再"看不全"）
    expect(screen.getAllByText(/kb-unreachable/)[0]!.getAttribute('title')).toBe('kb-unreachable');
  });

  it('filters by task title without losing the blocked summary', () => {
    const fixture = workflowFixture();
    fixture.tasks.get('t_blocked')!.title = '补充外部 API 事实';
    fixture.tasks.get('t_d')!.title = '实现认证中间件';
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), query: '外部 API' })} />);
    expect(screen.getByText('补充外部 API 事实')).toBeTruthy();
    expect(screen.queryByText('实现认证中间件')).toBeNull();
    expect(screen.getAllByText(/kb-unreachable/).length).toBeGreaterThan(0);
  });

  it('hides archived chains unless the completed filter is active', () => {
    const fixture = workflowFixture();
    const { unmount } = render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.queryByText('归档演示链路')).toBeNull();
    unmount();
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['completed']) }), collapsedChainIds: new Set(), statusFilter: new Set(['completed']) })} />);
    expect(screen.getByText('归档演示链路')).toBeTruthy();
  });

  it('collapsed 面板默认全打开：所有链路展开 + 每条链路标题前有折叠箭头', () => {
    const fixture = workflowFixture();
    fixture.tasks.get('t_d')!.title = '实现认证中间件';
    // 受控组件需有状态驱动 onToggleChain 才生效——用有状态包装（默认 collapsed=空 → 全打开）
    const Wrapper = () => {
      const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
      return (
        <WorkflowRail
          chains={deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 })}
          collapsedChainIds={collapsed}
          query="" statusFilter={new Set<ChainFilter>()}
          onToggleFilter={() => {}}
          onToggleChain={(id) => setCollapsed((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; })}
          onOpenTask={() => {}}
        />
      );
    };
    render(<Wrapper />);
    // 默认全打开：ch_running 与 ch_blocked 都展开
    expect(screen.getByRole('button', { name: /用户登录重构/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /对话导出失败修复/ }).getAttribute('aria-expanded')).toBe('true');
    // 每条链路标题前有折叠箭头
    const chevrons = document.querySelectorAll('.dsh-kb-chain__chevron');
    expect(chevrons.length).toBeGreaterThanOrEqual(2);
    // 手动折叠 ch_running → 其任务隐藏、箭头状态旋转
    const runningTitle = screen.getByRole('button', { name: /用户登录重构/ });
    fireEvent.click(runningTitle);
    expect(runningTitle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('实现认证中间件')).toBeNull();
    fireEvent.click(runningTitle); // 再点恢复展开
    expect(runningTitle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('实现认证中间件')).toBeTruthy();
  });

  it('blocked 链恢复弹窗：文字按钮 + 空理由点击有校验反馈 + 成功明确提示（2026-09-15）', async () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_blocked')!.status = 'blocked';
    const onReopenChain = vi.fn(async () => {});
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), onReopenChain })} />);
    const trigger = screen.getByRole('button', { name: '人工恢复链路' });
    expect(trigger.textContent).toBe('恢复'); // 文字按钮（非裸符号）
    fireEvent.click(trigger);
    // 空理由点击 → 校验反馈（不得静默无反应）
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    expect(screen.getByText('请填写恢复理由（必填，用于审计留痕）')).toBeTruthy();
    expect(onReopenChain).not.toHaveBeenCalled();
    // 填理由 → 成功后明确提示
    fireEvent.change(screen.getByLabelText('恢复理由'), { target: { value: '人工裁决恢复原链' } });
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText(/编排器将继续推进/)).toBeTruthy();
    expect(onReopenChain).toHaveBeenCalledWith('ch_blocked', '人工裁决恢复原链');
  });

  it('shows a pending merge state without a manual confirmation button', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.status = 'awaiting-merge-confirm';
    fixture.chains.get('ch_running')!.executionContractVersion = 2;
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.getByText('系统收尾中')).toBeTruthy();
    expect(screen.getByRole('button', { name: '合入待处理' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认合入' })).toBeNull();
  });

  it('keeps a system-managed chain fault visible as system work without recovery or decision actions', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_blocked')!.status = 'blocked';
    fixture.events.push({
      seq: 100, chainId: 'ch_blocked', taskId: null, kind: 'chain/blocked',
      payload: { reason: 'lock timeout while acquiring task lock' }, author: 'system', at: 10_000,
    });
    render(<WorkflowRail {...railProps({
      chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }),
      onReopenChain: async () => {},
    })} />);
    const section = screen.getByText('对话导出失败修复').closest('section')!;
    expect(section.textContent).toContain('系统处理中：lock timeout while acquiring task lock');
    expect(within(section).queryByRole('button', { name: '人工恢复链路' })).toBeNull();
    expect(within(section).queryByRole('note', { name: '待你决定' })).toBeNull();
    expect(section.textContent).not.toMatch(/继续|解除阻塞|修字段|重跑/);
  });

  it('shows one aggregated decision with options, suggestion and consequence on a human-decision chain', () => {
    const fixture = workflowFixture();
    fixture.tasks.get('t_blocked')!.status = 'blocked';
    fixture.events.push({
      seq: 100, chainId: 'ch_blocked', taskId: 't_blocked', kind: 'task/blocked',
      payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
      author: 'system', at: 10_000,
    });
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    const section = screen.getByText('对话导出失败修复').closest('section')!;
    expect(within(section).getAllByText('待你决定').length).toBeGreaterThan(0);
    const decisions = within(section).getAllByRole('note', { name: '待你决定' });
    expect(decisions).toHaveLength(1);
    const text = decisions[0]!.textContent ?? '';
    expect(text).toContain('需修订已批准计划');
    expect(text).toContain('事实：');
    expect(text).toContain('现有选项：');
    expect(text).toContain('建议：');
    expect(text).toContain('不处理的后果：');
    expect(text).not.toContain('截止时间');
    expect(within(section).getAllByLabelText('当前等待与下一步').some(element =>
      (element.textContent ?? '').includes('当前等待：等待你的决定'))).toBe(true);
  });

  it('shows pending human acceptance as the current waiting object and next step', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_running')!.status = 'awaiting-human-acceptance';
    fixture.acceptances = {
      candidates: new Map([['ch_running', {
        chainId: 'ch_running', round: 1, candidateDigest: 'c'.repeat(64), finalDTaskId: 't_d', dtReviewTaskId: 't_dt',
        contractRefs: ['plan-v2'],
        scenarios: [{ ref: 'S-1', expected: '登录成功', operation: '打开页面', mandatory: true }],
      }]]),
      drafts: new Map(), acceptances: new Map(), batches: new Map(),
    };
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    const section = screen.getByText('用户登录重构').closest('section')!;
    expect(within(section).getAllByText('待人工验收').length).toBeGreaterThan(0);
    expect(within(section).getAllByLabelText('当前等待与下一步').some(element =>
      (element.textContent ?? '').includes('当前等待：等待人工验收'))).toBe(true);
    expect(within(section).getByRole('note', { name: '待你决定' }).textContent).toContain('1 个必验场景');
  });

  it('恢复请求在途：按钮显示「恢复中…」且禁用（防重复提交）', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_blocked')!.status = 'blocked';
    const onReopenChain = vi.fn(() => new Promise<void>(() => { /* 永不 resolve：保持上途态 */ }));
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), onReopenChain })} />);
    fireEvent.click(screen.getByRole('button', { name: '人工恢复链路' }));
    fireEvent.change(screen.getByLabelText('恢复理由'), { target: { value: '在途态' } });
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    const busy = screen.getByRole('button', { name: '恢复中…' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('非 blocked 链不显示人工恢复按钮', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_blocked')!.status = 'executing';
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), onReopenChain: async () => {} })} />);
    expect(screen.queryByRole('button', { name: '人工恢复链路' })).toBeNull();
  });

  it('emits the status-filter toggle', () => {
    const onToggleFilter = vi.fn();
    render(<WorkflowRail {...railProps({ onToggleFilter })} />);
    fireEvent.click(screen.getByRole('button', { name: '执行中' }));
    expect(onToggleFilter).toHaveBeenCalledWith('executing');
  });

  it('renders an empty state with guidance when there are no chains', () => {
    render(<WorkflowRail {...railProps({ chains: [] })} />);
    expect(screen.getByText(/暂无看板任务，输入 \/plan:/)).toBeTruthy();
  });

  it('shows a no-match state while searching an empty board', () => {
    render(<WorkflowRail {...railProps({ chains: [], query: 'zzz' })} />);
    expect(screen.getByText('无匹配链路')).toBeTruthy();
  });

  it('chain rename: pencil opens modal, save triggers onRenameChain(chainId, title)', () => {
    const onRenameChain = vi.fn();
    render(<WorkflowRail {...railProps({ onRenameChain: onRenameChain as never })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    fireEvent.click(runningSection.querySelector('.dsh-kb-chain__rename') as HTMLElement);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '【需求】新' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onRenameChain).toHaveBeenCalledWith('ch_running', '【需求】新');
  });

  it('chain rename modal cancel closes without calling onRenameChain', () => {
    const onRenameChain = vi.fn();
    render(<WorkflowRail {...railProps({ onRenameChain: onRenameChain as never })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    fireEvent.click(runningSection.querySelector('.dsh-kb-chain__rename') as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onRenameChain).not.toHaveBeenCalled();
  });

  it('chain rename: 铅笔按钮键盘 Enter/Space 不触发折叠切换（keydown stopPropagation）', () => {
    const Wrapper = () => {
      const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
      return (
        <WorkflowRail
          chains={views()}
          collapsedChainIds={collapsed}
          query="" statusFilter={new Set<ChainFilter>()}
          onToggleFilter={() => {}}
          onToggleChain={(id) => setCollapsed((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; })}
          onOpenTask={() => {}}
          onRenameChain={() => {}}
        />
      );
    };
    render(<Wrapper />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    const pencil = runningSection.querySelector('.dsh-kb-chain__rename') as HTMLElement;
    fireEvent.keyDown(pencil, { key: 'Enter' });
    fireEvent.keyDown(pencil, { key: ' ' });
    // 未触发折叠：链仍展开、任务仍可见
    expect(screen.getByRole('button', { name: /用户登录重构/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByText('t_d')).not.toBeNull();
  });


  it('chain delete: hover 删除按钮打开二次确认，确认后 onDeleteChain(chainId)', () => {
    const onDeleteChain = vi.fn().mockResolvedValue(undefined);
    render(<WorkflowRail {...railProps({ onDeleteChain: onDeleteChain as never })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    fireEvent.click(runningSection.querySelector('.dsh-kb-chain__delete') as HTMLElement);
    expect(screen.getByText(/不可恢复/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(onDeleteChain).toHaveBeenCalledWith('ch_running');
  });

  it('chain delete: 取消不触发 onDeleteChain', () => {
    const onDeleteChain = vi.fn().mockResolvedValue(undefined);
    render(<WorkflowRail {...railProps({ onDeleteChain: onDeleteChain as never })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    fireEvent.click(runningSection.querySelector('.dsh-kb-chain__delete') as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText(/不可恢复/)).toBeNull();
    expect(onDeleteChain).not.toHaveBeenCalled();
  });

  it('chain delete: onDeleteChain 失败时弹窗保留并展示错误', async () => {
    const onDeleteChain = vi.fn().mockRejectedValue(new Error('permission denied'));
    render(<WorkflowRail {...railProps({ onDeleteChain: onDeleteChain as never })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    fireEvent.click(runningSection.querySelector('.dsh-kb-chain__delete') as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(screen.getByText(/删除失败/)).toBeTruthy());
    expect(screen.getByText(/不可恢复/)).toBeTruthy(); // 弹窗未关
  });

  it('retains the audit warning and manual disposition for V2', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_done')!.executionContractVersion = 2;
    fixture.auditWarnings.set('ch_done', {
      evidence: [{ source: 'main-session-scan', detail: '主 agent 疑似越权写工作区产物', paths: ['/x/leak.md'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    const onConfirmAudit = vi.fn();
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), onConfirmAudit })} />);
    expect(screen.getByText(/越权写/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /确认产物归属/ }));
    expect(onConfirmAudit).toHaveBeenCalledWith('ch_done');
  });

  it('shows publication evidence failure without labelling it as unauthorized writes or offering artifact confirmation', () => {
    const fixture = workflowFixture();
    fixture.chains.get('ch_done')!.executionContractVersion = 2;
    fixture.auditWarnings.set('ch_done', {
      evidence: [{ source: 'contract-publication', detail: 'publication record unavailable', paths: ['t_w3'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }), onConfirmAudit: vi.fn() })} />);
    expect(screen.getByText(/contract-publication：publication record unavailable/)).toBeTruthy();
    expect(screen.queryByText(/越权写/)).toBeNull();
    expect(screen.queryByRole('button', { name: /确认产物归属/ })).toBeNull();
  });

  it('hides the audit warning once confirmed', () => {
    const fixture = workflowFixture();
    fixture.auditWarnings.set('ch_done', {
      evidence: [{ source: 'main-session-scan', detail: 'x', paths: ['/x'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: 1000, confirmedBy: 'human', confirmedSeq: 11,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.queryByText(/越权写/)).toBeNull();
  });

  it('renders a closed audit finding as a neutral note instead of a blocking warning', () => {
    const fixture = workflowFixture();
    fixture.auditWarnings.set('ch_done', {
      evidence: [{ source: 'contract-publication', detail: 'publication record unavailable', paths: ['t_w3'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: 1000, resolvedSeq: 11, resolvedBy: 'system',
    });
    render(<WorkflowRail {...railProps({ chains: deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000 }) })} />);
    expect(screen.getByText(/审计复核通过/)).toBeTruthy();
    expect(screen.queryByText(/publication record unavailable/)).toBeNull();
  });

  it('highlights the related path cards of the selected chain only', () => {
    const fixture = workflowFixture();
    const views = deriveWorkflowBoard(fixture, { selectedTaskId: 't_w2', now: 10_000 });
    render(<WorkflowRail {...railProps({ chains: views, collapsedChainIds: new Set() })} />);
    const runningSection = screen.getByText('用户登录重构').closest('section')!;
    expect(runningSection.querySelectorAll('.dsh-kb-task--related').length).toBe(4);
    const blockedSection = screen.getByText('对话导出失败修复').closest('section')!;
    expect(blockedSection.querySelectorAll('.dsh-kb-task--related').length).toBe(0);
  });

  it('状态筛选 chips：多选并集过滤链路（执行中/阻塞/失败/已完成）', () => {
    const fixture = workflowFixture();
    const Wrapper = () => {
      const [filter, setFilter] = useState<Set<ChainFilter>>(new Set());
      return (
        <WorkflowRail
          chains={deriveWorkflowBoard(fixture, { selectedTaskId: null, now: 10_000, statusFilter: filter })}
          collapsedChainIds={new Set()}
          query=""
          statusFilter={filter}
          onToggleFilter={(f) => setFilter((prev) => { const n = new Set(prev); if (n.has(f)) n.delete(f); else n.add(f); return n; })}
          onToggleChain={() => {}}
          onOpenTask={() => {}}
        />
      );
    };
    render(<Wrapper />);
    // 五个筛选 chip 都在
    for (const label of ['执行中', '合入待处理', '阻塞', '失败', '已完成']) expect(screen.getByRole('button', { name: label })).toBeTruthy();
    // 默认全部显示（ch_running + ch_blocked + ch_done 均可见，ch_archived 隐藏）
    expect(screen.getByText('用户登录重构')).toBeTruthy();
    expect(screen.getByText('对话导出失败修复')).toBeTruthy();
    expect(screen.queryByText('归档演示链路')).toBeNull();
    // 点「阻塞」→ 只剩 ch_blocked；再点「执行中」→ 并集（ch_blocked + ch_running）
    fireEvent.click(screen.getByRole('button', { name: '阻塞' }));
    expect(screen.queryByText('用户登录重构')).toBeNull();
    expect(screen.getByText('对话导出失败修复')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '执行中' }));
    expect(screen.getByText('用户登录重构')).toBeTruthy();
    expect(screen.getByText('对话导出失败修复')).toBeTruthy();
    // 再点「阻塞」取消 → 只剩执行中
    fireEvent.click(screen.getByRole('button', { name: '阻塞' }));
    expect(screen.queryByText('对话导出失败修复')).toBeNull();
    expect(screen.getByText('用户登录重构')).toBeTruthy();
    // 点「已完成」→ 显示 ch_done / ch_archived（归档）
    fireEvent.click(screen.getByRole('button', { name: '已完成' }));
    expect(screen.getByText('归档演示链路')).toBeTruthy();
  });
});
