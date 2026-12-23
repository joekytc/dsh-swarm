import { describe, it, expect } from 'vitest';
import { chainFilterStateOf, contractEvidenceOf, deriveWorkflowBoard, phaseOf } from '../../client/workflow-model.js';
import {
  chainAttentionKind, chainDecisionOf, chainProgressLabel, recoveryAttentionOfReason, taskAttentionOf, taskDecisionOf, taskProgressLabel, taskWaitingOf,
} from '../../client/workflow-model.js';
import { buildRuntimeView } from '../../src/dispatcher/runtime-view.js';
import { workflowFixture } from './workflow-fixtures.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { codeState } from '../helpers/contract-execution-fixture.js';
import type { KanbanEvent } from '../../src/domain/types.js';

describe('workflow model', () => {
  it('projects closeout progress and clears failures only after their recorded recovery', () => {
    const state = workflowFixture();
    const binding = { repoDir: '/repo', targetBranch: 'dev', featureBranch: 'feature', worktreeDir: '/work', deliveryCommit: 'abc' };
    const event = (seq: number, kind: 'chain/closeout-stage' | 'task/commented', payload: Record<string, unknown>) =>
      ({ seq, chainId: 'ch_running', taskId: 't_d', kind, payload, author: 'system', at: seq } as const);
    const view = () => deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find(item => item.chain.id === 'ch_running')!;
    state.events = [...state.events, event(101, 'chain/closeout-stage', { stage: 'remote-uncertain', binding })];
    expect(view().closeoutStatus).toBe('远端合入结果待核验');
    state.events.push(event(102, 'chain/closeout-stage', { stage: 'remote-verified', binding }));
    state.events.push(event(103, 'task/commented', { body: '[ff-conflict] files preserved' }));
    expect(view().closeoutStatus).toBe('远端已合入，本地同步待处理');
    expect(view().mergeWarnings).toContain('本地同步异常：files preserved');
    state.events.push(event(104, 'chain/closeout-stage', { stage: 'workspace-synced', binding }));
    state.events.push(event(105, 'task/commented', { body: '[merge-cleanup-failed] kept' }));
    expect(view().mergeWarnings).toEqual(['清理异常：kept']);
    state.events.push(event(106, 'chain/closeout-stage', { stage: 'cleanup-completed', binding }));
    expect(view().closeoutStatus).toBe('远端已合入，本地已同步，临时资源已清理');
    expect(view().mergeWarnings).toEqual([]);
  });

  it('shows persisted merge issues and clears an earlier merge failure after verified merge', () => {
    const state = workflowFixture();
    state.events = [...state.events,
      { seq: 101, chainId: 'ch_running', taskId: 't_d', kind: 'task/commented', payload: { body: '[merge-failed] remote verification failed' }, author: 'system', at: 101 },
      { seq: 102, chainId: 'ch_running', taskId: 't_d', kind: 'task/commented', payload: { body: '[merge-done] verified' }, author: 'system', at: 102 },
      { seq: 103, chainId: 'ch_running', taskId: 't_d', kind: 'task/commented', payload: { body: '[ff-conflict] local files preserved' }, author: 'system', at: 103 },
      { seq: 104, chainId: 'ch_running', taskId: 't_d', kind: 'task/commented', payload: { body: '[merge-cleanup-failed] worktree preserved' }, author: 'system', at: 104 },
      { seq: 105, chainId: 'ch_running', taskId: 't_d', kind: 'task/commented', payload: { body: '[merge-cleanup-failed] temporary worktree preserved' }, author: 'system', at: 105 },
    ];
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find(item => item.chain.id === 'ch_running')!;
    expect(view.mergeWarnings).toEqual([
      '本地同步异常：local files preserved',
      '清理异常：worktree preserved',
      '清理异常：temporary worktree preserved',
    ]);
  });

  it('orders blocked before executing and never relates another chain', () => {
    const state = workflowFixture();
    const view = deriveWorkflowBoard(state, { selectedTaskId: 't_d', now: 10_000 });
    expect(view.map((item) => item.chain.id)).toEqual(['ch_blocked', 'ch_running', 'ch_done']);
    expect(view.find((item) => item.chain.id === 'ch_running')!.tasks.find((item) => item.task.id === 't_d')!.selected).toBe(true);
    expect(view.find((item) => item.chain.id === 'ch_blocked')!.tasks.every((item) => item.related === false)).toBe(true);
  });

  it('derives R20 labels and line semantics', () => {
    const view = deriveWorkflowBoard(workflowFixture(), { selectedTaskId: null, now: 10_000 });
    const tasks = view.find((item) => item.chain.id === 'ch_running')!.tasks;
    expect(tasks.map((item) => item.phase)).toEqual(['P', 'W2', 'D', 'W3']);
    expect(tasks.map((item) => item.lineState)).toEqual(['complete', 'complete', 'active', 'pending']);
  });

  it('exposes the blocked chain summary even when unrelated', () => {
    const view = deriveWorkflowBoard(workflowFixture(), { selectedTaskId: null, now: 10_000 });
    expect(view.find((item) => item.chain.id === 'ch_blocked')!.blockedSummary).toBe('kb-unreachable');
  });

  it('shows the board and the conversation the same runtime view of a card', () => {
    const state = workflowFixture();
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    for (const chainView of view) {
      for (const card of chainView.tasks) {
        // The board card and the conversation tool read the same projection.
        expect(card.runtime).toEqual(buildRuntimeView(state, card.task));
      }
    }
  });

  it('blockedSummary 状态驱动：历史阻塞恢复后不再显示（2026-09-15 修正）', () => {
    const state = workflowFixture();
    // t_blocked 已被 unblock 并 done —— 历史 task/blocked 事件仍在事件流里，但警告不得再粘住
    const t = state.tasks.get('t_blocked')!;
    state.tasks = new Map(state.tasks).set('t_blocked', { ...t, status: 'done' });
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(view.find((item) => item.chain.id === 'ch_blocked')!.blockedSummary).toBeNull();
  });

  it('blockedSummary 链级优先：链 blocked 时显示 chain/blocked 的 reason（真因）', () => {
    const state = workflowFixture();
    const c = state.chains.get('ch_blocked')!;
    state.chains = new Map(state.chains).set('ch_blocked', { ...c, status: 'blocked' });
    state.events = [
      ...state.events,
      { seq: 99, chainId: 'ch_blocked', taskId: null, kind: 'chain/blocked', payload: { reason: '[stall-watchdog] phase=pt 持续无进展，重唤醒 3 次未建卡' }, author: 'system', at: 9900 },
    ];
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(view.find((item) => item.chain.id === 'ch_blocked')!.blockedSummary)
      .toBe('[stall-watchdog] phase=pt 持续无进展，重唤醒 3 次未建卡');
  });

  it('blocked cards expose persisted diagnosis, counts and missing diagnosis as unknown', () => {
    const state = workflowFixture();
    const blocked = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 })
      .find((item) => item.chain.id === 'ch_blocked')!.tasks[0];
    expect(blocked.blockInfo).toMatchObject({ category: 'unknown', owner: 'unknown', blockCount: 1, unblockCount: 0 });

    state.events = [...state.events,
      { seq: 10, chainId: 'ch_blocked', taskId: 't_blocked', kind: 'task/unblocked', payload: { reason: 'retry', disposition: 'continue' }, author: 'human', at: 900 },
      { seq: 11, chainId: 'ch_blocked', taskId: 't_blocked', kind: 'task/blocked', payload: {
        reason: 'test failed', category: 'correctable-exhausted', owner: 'agent', blockCount: 2,
        diagnosis: { failedChecks: ['tests/a.test.ts > fails'], attempts: 1, firstSeenSeq: 8 },
      }, author: 'd', at: 1000 },
    ];
    const after = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 })
      .find((item) => item.chain.id === 'ch_blocked')!.tasks[0];
    expect(after.blockInfo).toMatchObject({
      category: 'correctable-exhausted', owner: 'agent', blockCount: 2, unblockCount: 1,
      lastDisposition: 'continue', lastResult: 'reblocked', failedChecks: ['tests/a.test.ts > fails'],
    });
  });

  it('keeps archived chains out of the active view and reveals them via 已完成 statusFilter', () => {
    const state = workflowFixture();
    const active = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(active.find((item) => item.chain.id === 'ch_archived')).toBeUndefined();
    const archived = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['completed']) });
    expect(archived.map((item) => item.chain.id)).toEqual(['ch_done', 'ch_archived']); // ch_done(completed, 最近活动 900) + ch_archived(aborted, 700)
    expect(archived.some((item) => item.chain.id === 'ch_archived' && item.tasks.map((t) => t.task.id).join() === 't_arch')).toBe(true);
  });

  it('状态筛选：执行中/阻塞/失败 多选并集过滤链路', () => {
    const state = workflowFixture();
    // 默认视图（空筛选）：ch_blocked、ch_running、ch_done（归档隐藏）
    const all = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(all.map((item) => item.chain.id)).toEqual(['ch_blocked', 'ch_running', 'ch_done']);
    // 执行中：ch_running（executing）
    const exec = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['executing']) });
    expect(exec.map((item) => item.chain.id)).toEqual(['ch_running']);
    // 阻塞：ch_blocked（含 blocked 任务）
    const blocked = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['blocked']) });
    expect(blocked.map((item) => item.chain.id)).toEqual(['ch_blocked']);
    // 执行中 + 阻塞 并集：两者都显示
    const both = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['executing', 'blocked']) });
    expect(both.map((item) => item.chain.id).sort()).toEqual(['ch_blocked', 'ch_running'].sort());
  });

  it('状态筛选：失败 链路（含 failed 任务）', () => {
    const state = workflowFixture();
    state.tasks.get('t_blocked')!.status = 'failed';
    const failed = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['failed']) });
    expect(failed.map((item) => item.chain.id)).toEqual(['ch_blocked']);
    // 空筛选默认视图不含该链之外的变化
    const all = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(all.map((item) => item.chain.id)).toContain('ch_blocked');
  });

  it('链级 blocked 终态：归入阻塞筛选且排序 rank 0', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_running')!;
    chain.status = 'blocked'; // 零任务 blocked 链（看门狗主拦截场景）
    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
    const st = chainFilterStateOf(chain, chainTasks);
    expect(st.blocked).toBe(true);
    expect(st.executing).toBe(false);
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(view.find((item) => item.chain.id === 'ch_running')!.sortRank).toBe(0);
    const blocked = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['blocked']) });
    expect(blocked.map((item) => item.chain.id)).toContain('ch_running');
  });

  it('awaiting merge has a distinct status and filter state', () => {
    const state = workflowFixture();
    state.chains.get('ch_running')!.status = 'awaiting-merge-confirm';
    const chainTasks = [...state.tasks.values()].filter((task) => task.chainId === 'ch_running');
    const status = chainFilterStateOf(state.chains.get('ch_running')!, chainTasks);
    expect(status.awaitingMergeConfirm).toBe(true);
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000, statusFilter: new Set(['awaiting-merge-confirm']) });
    expect(view.map((item) => item.chain.id)).toEqual(['ch_running']);
  });


  it('exposes audit view for completed chain with unconfirmed warning; null otherwise', () => {
    const state = workflowFixture();
    state.auditWarnings.set('ch_done', {
      evidence: [{ source: 'main-session-scan', detail: 'main wrote under workspaces', paths: ['/x/leak.md'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    const done = view.find((item) => item.chain.id === 'ch_done')!;
    expect(done.audit!.warned).toBe(true);
    expect(done.audit!.confirmed).toBe(false);
    expect(done.audit!.evidenceCount).toBe(1);
    const running = view.find((item) => item.chain.id === 'ch_running')!;
    expect(running.audit).toBeNull();
  });

  it('marks audit confirmed once the user confirms ownership', () => {
    const state = workflowFixture();
    state.auditWarnings.set('ch_done', {
      evidence: [{ source: 'main-session-scan', detail: 'd', paths: ['/x'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: 1000, confirmedBy: 'human', confirmedSeq: 11,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    const done = view.find((item) => item.chain.id === 'ch_done')!;
    expect(done.audit!.warned).toBe(true);
    expect(done.audit!.confirmed).toBe(true);
  });

  it('exposes the audit closure once the closeout audit passed again', () => {
    const state = workflowFixture();
    state.auditWarnings.set('ch_done', {
      evidence: [{ source: 'contract-publication', detail: 'stale', paths: ['t_w3'] }],
      warnedAt: 900, warnedSeq: 10, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: 1000, resolvedSeq: 11, resolvedBy: 'system',
    });
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    const done = view.find((item) => item.chain.id === 'ch_done')!;
    expect(done.audit!.resolved).toBe(true);
    expect(done.audit!.confirmed).toBe(false);
  });

  it('downgrades a completed chain cleanup failure to a notice instead of a blocking warning', () => {
    const state = workflowFixture();
    state.chains.get('ch_running')!.status = 'completed';
    const binding = { repoDir: '/repo', targetBranch: 'dev', featureBranch: 'feature', worktreeDir: '/work', deliveryCommit: 'abc' };
    const event = (seq: number, kind: 'chain/closeout-stage' | 'task/commented', payload: Record<string, unknown>) =>
      ({ seq, chainId: 'ch_running', taskId: 't_d', kind, payload, author: 'system', at: seq } as const);
    state.events = [...state.events,
      event(101, 'chain/closeout-stage', { stage: 'workspace-synced', binding }),
      event(102, 'task/commented', { body: '[merge-cleanup-failed] feature worktree preserved' }),
    ];
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find((item) => item.chain.id === 'ch_running')!;
    expect(view.mergeWarnings).toEqual([]);
    expect(view.closeoutNotices).toEqual(['临时资源已保留（不影响完成）：feature worktree preserved']);
    expect(view.closeoutStatus).toBe('远端已合入，本地已同步，临时资源已保留');
  });

  it('keeps the selected archived chain visible until returning to the list', () => {
    const state = workflowFixture();
    for (const t of state.tasks.values()) if (t.chainId === 'ch_running') t.status = 'archived';
    const selected = deriveWorkflowBoard(state, { selectedTaskId: 't_d', now: 10_000 });
    expect(selected.find((item) => item.chain.id === 'ch_running')).toBeTruthy();
    const back = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 });
    expect(back.find((item) => item.chain.id === 'ch_running')).toBeUndefined();
  });

  it('labels PT/DT review phases (plan review / impl review)', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_running')!;
    const base = [...state.tasks.values()].find((t) => t.chainId === chain.id)!;
    const ordered = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
    const pt = { ...base, id: 't_pt', assignee: 'pt' as const, mode: 'review-plan' as const };
    const dt = { ...base, id: 't_dt', assignee: 'dt' as const, mode: 'review-impl' as const };
    expect(phaseOf(pt, [...ordered, pt])).toBe('PT');
    expect(phaseOf(dt, [...ordered, dt])).toBe('DT');
  });

  it('classifies recoverable system faults as system-managed while keeping diagnostics visible', () => {
    const state = workflowFixture();
    const blocked = state.tasks.get('t_blocked')!;
    const cases = [
      'lock timeout while acquiring task lock',
      'stale-session: session invalidated',
      'transient io while reading snapshot',
      'snapshot invalid after reload',
      'kb-unreachable: linkage failed',
      'field error: metadata.worktree_dir invalid',
      'plugin exception: handler crashed',
      'unauthorized but system retry scheduled',
    ];
    for (const reason of cases) {
      const attention = taskAttentionOf({ ...blocked, status: 'blocked' }, [
        { seq: 1, chainId: blocked.chainId, taskId: blocked.id, kind: 'task/blocked', payload: { reason, category: 'environment', owner: 'agent' }, author: 'system', at: 1 },
      ]);
      expect(attention).toMatchObject({ kind: 'system', reason, waitingFor: 'system' });
      expect(taskProgressLabel({ ...blocked, status: 'blocked' }, [
        { seq: 1, chainId: blocked.chainId, taskId: blocked.id, kind: 'task/blocked', payload: { reason, category: 'environment', owner: 'agent' }, author: 'system', at: 1 },
      ])).toBe('系统处理中');
    }
  });

  it('keeps real human decisions and quality/budget risks visible', () => {
    const state = workflowFixture();
    const blocked = state.tasks.get('t_blocked')!;
    const events = [
      { seq: 1, chainId: blocked.chainId, taskId: blocked.id, kind: 'task/blocked' as const,
        payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
        author: 'system', at: 1 },
    ];
    expect(taskAttentionOf({ ...blocked, status: 'blocked' }, events)).toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
    expect(taskProgressLabel({ ...blocked, status: 'blocked' }, events)).toBe('待你决定');
  });

  it('does not let system keywords hide real approval, budget, exhaustion or structured human decisions', () => {
    const state = workflowFixture();
    const blocked = state.tasks.get('t_blocked')!;
    const cases: Array<{ reason: string; category?: string; owner?: string; failureFact?: Record<string, unknown> }> = [
      { reason: 'lockfile changed; needs approval before retry', category: 'environment', owner: 'agent' },
      { reason: 'session budget exhausted; adjust budget or scope', category: 'environment', owner: 'agent' },
      { reason: 'plugin retry budget exhausted: max retries', category: 'environment', owner: 'agent' },
      { reason: 'snapshot retained; plan revision requires approval', category: 'environment', owner: 'agent' },
      { reason: 'lock timeout after approval was revoked', category: 'environment', owner: 'agent' },
      { reason: 'field mismatch; budget adjustment required', category: 'environment', owner: 'agent' },
      { reason: 'plugin error; authorization required', category: 'environment', owner: 'agent' },
      { reason: 'session invalidated; user waived the review', category: 'environment', owner: 'agent' },
      { reason: 'lock timeout', failureFact: { category: 'permission-denied', owner: 'human-decision' } },
      { reason: 'plugin retry limit', category: 'real-quality-failure', owner: 'human-decision' },
    ];
    for (const item of cases) {
      const payload: Record<string, unknown> = { reason: item.reason };
      if (item.category) payload['category'] = item.category;
      if (item.owner) payload['owner'] = item.owner;
      if (item.failureFact) payload['failureFact'] = item.failureFact;
      const events = [
        { seq: 1, chainId: blocked.chainId, taskId: blocked.id, kind: 'task/blocked' as const,
          payload, author: 'system' as const, at: 1 },
      ];
      expect(taskAttentionOf({ ...blocked, status: 'blocked' }, events), item.reason)
        .toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
      expect(taskProgressLabel({ ...blocked, status: 'blocked' }, events), item.reason).toBe('待你决定');
    }
  });

  it('keeps real human decisions visible for interrupted runtime stops and chain blocks', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_blocked')!;
    const task = state.tasks.get('t_blocked')!;
    const stop = {
      code: 'host-interrupted', category: 'environment-unavailable', confidence: 'verified',
      detail: 'lock timeout after budget exhausted', evidenceRefs: [],
    } as const;
    const runtime = buildRuntimeView(state, { ...task, status: 'interrupted' });
    expect(taskAttentionOf({ ...task, status: 'interrupted' }, [], { ...runtime, stop }))
      .toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
    const chainEvents = [
      { seq: 1, chainId: chain.id, taskId: null, kind: 'chain/blocked' as const,
        payload: { reason: 'lock timeout; approval required' }, author: 'system' as const, at: 1 },
    ];
    expect(chainAttentionKind({ ...chain, status: 'blocked' }, [], chainEvents)).toBe('human-decision');
    expect(chainProgressLabel({ ...chain, status: 'blocked' }, chainEvents)).toBe('待你决定');
  });

  it('does not let failed infra flags hide approval or budget decisions', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    for (const reason of [
      'budget exhausted; approval required',
      'infra retry failed; budget exhausted',
      'runner crashed after approval was revoked',
    ]) {
      const events = [
        { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/failed' as const,
          payload: { reason, infra: true }, author: 'system' as const, at: 1 },
      ];
      expect(taskAttentionOf({ ...task, status: 'failed' }, events), reason)
        .toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
      expect(taskProgressLabel({ ...task, status: 'failed' }, events), reason).toBe('待你决定');
    }
  });

  it('keeps lock recovery system-managed unless a real decision is present', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const chain = state.chains.get(task.chainId)!;
    const events = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason: 'lock timeout while acquiring task lock', category: 'environment', owner: 'agent' },
        author: 'system' as const, at: 1 },
    ];
    expect(taskAttentionOf({ ...task, status: 'blocked' }, events)).toMatchObject({ kind: 'system', waitingFor: 'system' });
    expect(taskProgressLabel({ ...task, status: 'blocked' }, events)).toBe('系统处理中');
    const mixed = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason: 'lock timeout; budget exhausted', category: 'environment', owner: 'agent' },
        author: 'system' as const, at: 1 },
    ];
    expect(taskAttentionOf({ ...task, status: 'blocked' }, mixed)).toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
  });

  it('keeps human-env and genuine authorization retry system-managed', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const cases = [
      { reason: 'environment offline', category: 'environment', owner: 'human-env' },
      { reason: 'unauthorized but system retry scheduled', category: 'environment', owner: 'agent' },
      { reason: 'lock timeout; permission-denied recovery scheduled', category: 'environment', owner: 'agent' },
    ];
    for (const item of cases) {
      const events = [
        { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
          payload: { reason: item.reason, category: item.category, owner: item.owner },
          author: 'system' as const, at: 1 },
      ];
      expect(taskAttentionOf({ ...task, status: 'blocked' }, events), item.reason)
        .toMatchObject({ kind: 'system', waitingFor: 'system' });
    }
  });

  it('does not hide a human decision behind an earlier system-managed card', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_blocked')!;
    const systemTask = state.tasks.get('t_blocked')!;
    const humanTask = { ...systemTask, id: 't_human' };
    const events = [
      { seq: 1, chainId: chain.id, taskId: systemTask.id, kind: 'task/blocked' as const,
        payload: { reason: 'lock timeout', category: 'environment', owner: 'agent' }, author: 'system' as const, at: 1 },
      { seq: 2, chainId: chain.id, taskId: humanTask.id, kind: 'task/blocked' as const,
        payload: { reason: 'budget exhausted', category: 'real-quality-failure', owner: 'human-decision' },
        author: 'system' as const, at: 2 },
    ];
    expect(chainAttentionKind(chain, [systemTask, humanTask], events)).toBe('human-decision');
    expect(chainProgressLabel(chain, events, [systemTask, humanTask])).toBe('待你决定');
  });

  it('keeps pauses and genuine system recovery visible without misclassifying them', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const stop = {
      code: 'user-cancelled', category: 'session-protocol', confidence: 'verified',
      detail: 'user stopped after approval prompt', evidenceRefs: [],
    } as const;
    const runtime = buildRuntimeView(state, { ...task, status: 'interrupted' });
    expect(taskAttentionOf({ ...task, status: 'interrupted' }, [], { ...runtime, stop }))
      .toMatchObject({ kind: 'paused', waitingFor: null });
    expect(taskProgressLabel({ ...task, status: 'interrupted' }, [], { ...runtime, stop })).toBe('已暂停');
    const events = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason: 'lock timeout while acquiring task lock', category: 'environment', owner: 'agent' },
        author: 'system' as const, at: 1 },
    ];
    expect(taskAttentionOf({ ...task, status: 'blocked' }, events)).toMatchObject({ kind: 'system', waitingFor: 'system' });
    expect(taskProgressLabel({ ...task, status: 'blocked' }, events)).toBe('系统处理中');
  });

  it('distinguishes card completion, chain completion, pending approval, human acceptance and system closeout', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_running')!;
    expect(chainProgressLabel(chain, state.events)).toBe('进行中');
    expect(chainProgressLabel({ ...chain, status: 'completed' }, state.events)).toBe('整链完成');
    expect(chainProgressLabel({ ...chain, status: 'awaiting-human-acceptance' }, state.events)).toBe('待人工验收');
    expect(chainProgressLabel({ ...chain, status: 'awaiting-merge-confirm' }, state.events)).toBe('系统收尾中');
    expect(chainProgressLabel({ ...chain, status: 'planning' }, [
      { seq: 1, chainId: chain.id, taskId: null, kind: 'spec-card/created', payload: {}, author: 'p', at: 1 },
    ])).toBe('待审批');
    expect(chainAttentionKind({ ...chain, status: 'planning' }, [], [
      { seq: 1, chainId: chain.id, taskId: null, kind: 'spec-card/created', payload: {}, author: 'p', at: 1 },
    ])).toBe('human-decision');
    expect(chainProgressLabel(chain, state.events, [...state.tasks.values()].filter(task => task.chainId === chain.id))).toBe('进行中');
    expect(taskProgressLabel(state.tasks.get('t_d')!, state.events)).toBe('执行中');
  });

  it('keeps system-managed recovery out of user decisions and never asks the user to continue, unblock, fix fields or rerun', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const chain = state.chains.get(task.chainId)!;
    const events = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason: 'lock timeout while acquiring task lock', category: 'environment', owner: 'agent' },
        author: 'system' as const, at: 1 },
    ];
    const blocked = { ...task, status: 'blocked' as const };
    const attention = taskAttentionOf(blocked, events);
    expect(attention.kind).toBe('system');
    expect(taskDecisionOf(blocked, events, attention, null)).toBeNull();
    const waiting = taskWaitingOf(blocked, chain, events, null);
    expect(waiting.waitingFor).toBe('等待系统自动恢复');
    expect(waiting.nextStep).toContain('无需操作');
    expect(waiting.nextStep).not.toMatch(/继续|解除阻塞|修字段|重跑/);
    expect(waiting.risk).toBeNull();
  });

  it.each([
    { label: '临时 IO', reason: 'transient io error while writing the publication checkpoint' },
    { label: '快照失效', reason: 'snapshot failure: input manifest could not be read' },
    { label: '互链失败', reason: 'kb-linkage pending: wiki page write failed' },
    { label: '插件异常', reason: 'plugin exception while formatting review context' },
    { label: '字段错误', reason: 'field error in completion metadata' },
  ])('keeps $label as system-managed recovery without user todo wording', ({ reason }) => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const chain = state.chains.get(task.chainId)!;
    const events = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason }, author: 'system' as const, at: 1 },
    ];
    const blocked = { ...task, status: 'blocked' as const };
    const attention = taskAttentionOf(blocked, events);
    expect(attention.kind).toBe('system');
    expect(taskDecisionOf(blocked, events, attention, null)).toBeNull();
    const waiting = taskWaitingOf(blocked, chain, events, null);
    expect(waiting.waitingFor).toBe('等待系统自动恢复');
    expect(waiting.nextStep).toContain('无需操作');
    expect(waiting.nextStep).not.toMatch(/继续|解除阻塞|修字段|重跑/);
    expect(taskProgressLabel(blocked, events)).toBe('系统处理中');
    expect(recoveryAttentionOfReason(reason)).toBe('system');
  });

  it('gives a human decision its facts, existing options, suggestion and consequence without inventing a deadline', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_blocked')!;
    const chain = state.chains.get(task.chainId)!;
    const events = [
      { seq: 1, chainId: task.chainId, taskId: task.id, kind: 'task/blocked' as const,
        payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' },
        author: 'system' as const, at: 1 },
    ];
    const blocked = { ...task, status: 'blocked' as const };
    const decision = taskDecisionOf(blocked, events, taskAttentionOf(blocked, events), null);
    expect(decision).toMatchObject({ category: 'plan-revision', deadline: null });
    expect(decision!.fact).toContain('plan-revision-required');
    expect(decision!.options).toEqual(['等待 D 通过受控修订路径提交方法修订结果']);
    expect(decision!.consequence).toContain('不会使用未批准的计划或方法');
    const withCandidate = taskDecisionOf(blocked, events, taskAttentionOf(blocked, events), null, [{ id: 'candidate-1' }]);
    expect(withCandidate!.options).toEqual(['等待 D 通过受控修订路径提交方法修订结果']);
    expect(taskWaitingOf(blocked, chain, events, null).risk).toContain('plan-revision-required');
  });

  it('routes a formal D revision to the owning session Ask Me with the exact candidate', () => {
    const state = workflowFixture();
    const d = { ...state.tasks.get('t_d')!, status: 'blocked' as const };
    const events = [
      { seq: 20, chainId: d.chainId, taskId: d.id, kind: 'task/blocked' as const,
        payload: {
          reason: 'the approved verification method cannot execute',
          category: 'plan-revision-required', owner: 'human-decision',
          failureFact: {
            code: 'revision-approval-required', owner: 'human-decision',
            category: 'plan-revision-required',
            nextAction: 'Review candidate rev-formal-42 in the owning session using Ask Me before resuming D.',
          },
        }, author: 'system' as const, at: 20 },
      { seq: 21, chainId: d.chainId, taskId: d.id, kind: 'task/commented' as const,
        payload: { body: '[revision-request] candidateId=rev-formal-42; waiting for the owning top-level session to open Ask Me. No approval has been recorded.' },
        author: 'system' as const, at: 21 },
    ];
    const attention = taskAttentionOf(d, events);
    expect(attention.kind).toBe('human-decision');
    const decision = taskDecisionOf(d, events, attention, null);
    expect(decision).toMatchObject({ category: 'd-revision-approval', title: '待批准方法修订' });
    expect(decision!.fact).toContain('rev-formal-42');
    expect(decision!.options).toEqual(['在拥有者主会话调用 kanban_approve_tdd_revision(rev-formal-42) 并通过 Ask Me 批准或拒绝']);
    expect(decision!.options.join(' ')).not.toContain('等待 D 通过受控修订路径');
  });

  it('derives the pending revision candidate from the event stream without a contract index', () => {
    const state = workflowFixture();
    const d = { ...state.tasks.get('t_d')!, status: 'blocked' as const };
    state.tasks.set(d.id, d);
    state.events.push(
      { seq: 30, chainId: d.chainId, taskId: d.id, kind: 'contract/revision-requested',
        payload: { candidate: { id: 'rev-events-only', ref: { id: 'rev-events-only', revision: 1, digest: 'a'.repeat(64) }, requestingTaskId: d.id } },
        author: 'system', at: 30 },
      { seq: 31, chainId: d.chainId, taskId: d.id, kind: 'task/blocked',
        payload: { reason: 'the approved verification method cannot execute', category: 'plan-revision-required', owner: 'human-decision',
          failureFact: { code: 'revision-approval-required', owner: 'human-decision', category: 'plan-revision-required' } },
        author: 'd', at: 31 },
    );
    const view = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 })
      .flatMap(chain => chain.tasks).find(item => item.task.id === d.id)!;
    expect(view.decision).toMatchObject({ category: 'd-revision-approval' });
    expect(view.decision!.options).toEqual(['在拥有者主会话调用 kanban_approve_tdd_revision(rev-events-only) 并通过 Ask Me 批准或拒绝']);
  });

  it('keeps environment interruptions with a legal continue action out of business decisions', () => {
    const state = workflowFixture();
    const task = { ...state.tasks.get('t_d')!, status: 'interrupted' as const };
    const chain = state.chains.get(task.chainId)!;
    const base = buildRuntimeView(state, task);
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const runtime = {
      ...base, v2: true,
      stop: { code: 'model-unavailable', category: 'environment-unavailable', confidence: 'verified',
        detail: 'model-unavailable: provider is offline', evidenceRefs: [] } as const,
      actions: [{ kind: 'continue' as const, target, interruptionId: 'stop-model', noteOptional: true }],
    };
    const attention = taskAttentionOf(task, [], runtime);
    expect(attention).toMatchObject({ kind: 'system', waitingFor: 'system' });
    expect(taskDecisionOf(task, [], attention, runtime)).toBeNull();
    expect(taskProgressLabel(task, [], runtime)).toBe('中断');
    expect(taskWaitingOf(task, chain, [], runtime).nextStep).toContain('可从原卡继续');
  });

  it('turns exhausted GREEN and review budgets into finite-window decisions with visible risk', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_d')!;
    const chain = state.chains.get(task.chainId)!;
    const base = buildRuntimeView(state, { ...task, status: 'interrupted' });
    const greenStop = {
      code: 'green-limit', category: 'real-quality-failure', confidence: 'verified',
      detail: 'contract true-green failure budget exhausted: 5/5 for obligation-a',
      evidenceRefs: ['quality-obligation:obligation-a'],
    } as const;
    const greenRuntime = { ...base, stop: greenStop };
    const interrupted = { ...task, status: 'interrupted' as const };
    const greenAttention = taskAttentionOf(interrupted, [], greenRuntime);
    expect(greenAttention.kind).toBe('human-decision');
    const green = taskDecisionOf(interrupted, [], greenAttention, greenRuntime);
    expect(green).toMatchObject({ category: 'budget', deadline: null });
    expect(green!.options).toEqual(['在任务卡批准追加有限验证预算，或收窄范围/停止']);
    expect(green!.consequence).toContain('保持中断');
    expect(taskWaitingOf(interrupted, chain, [], greenRuntime).risk).toContain('budget exhausted');

    const reworkStop = {
      code: 'rework-limit', category: 'real-quality-failure', confidence: 'verified',
      detail: '', evidenceRefs: ['rework-root:t_dt', 'rework-role:dt'],
    } as const;
    const reworkRuntime = { ...base, stop: reworkStop };
    const reworkAttention = taskAttentionOf(interrupted, [], reworkRuntime);
    const rework = taskDecisionOf(interrupted, [], reworkAttention, reworkRuntime);
    expect(rework).toMatchObject({ category: 'rework-limit', deadline: null });
    expect(rework!.fact).toContain('DT 返工次数已达上限');
  });

  it('labels a superseded quality gate as cleanup instead of promising a new window', () => {
    const state = workflowFixture();
    const task = state.tasks.get('t_d')!;
    const chain = state.chains.get(task.chainId)!;
    const interrupted = { ...task, status: 'interrupted' as const };
    const base = buildRuntimeView(state, interrupted);
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const runtime = {
      ...base,
      stop: {
        code: 'green-limit' as const, category: 'real-quality-failure' as const,
        confidence: 'verified' as const,
        detail: 'old GREEN window was superseded by the active contract',
        evidenceRefs: ['quality-obligation:obligation-a'],
      },
      actions: [{
        kind: 'continue' as const, target, interruptionId: 'int-superseded',
        noteOptional: true, grantsWindow: false,
      }],
    };
    const attention = taskAttentionOf(interrupted, [], runtime);
    const decision = taskDecisionOf(interrupted, [], attention, runtime);
    expect(decision).toMatchObject({ category: 'superseded-gate', title: '旧质量门禁已被取代' });
    expect(decision!.options).toEqual(['清理已取代的旧门禁并继续']);
    expect(decision!.suggestion).toContain('不会追加新窗口');
    expect(taskWaitingOf(interrupted, chain, [], runtime)).toMatchObject({
      waitingFor: '等待你的决定',
      nextStep: '查看本卡事实、选项与后果后作出决定',
    });

    const chainDecision = chainDecisionOf(
      chain, [], [interrupted], 'human-decision', '待你决定', null, null, null,
      undefined, () => runtime,
    );
    expect(chainDecision).toMatchObject({ category: 'superseded-gate', title: '旧质量门禁已被取代' });
  });

  it('surfaces a completed review phase gate as a finite rework-window decision', () => {
    const state = workflowFixture();
    const carried = state.tasks.get('t_d')!;
    const task = { ...carried, assignee: 'dt' as const, mode: 'review-impl' as const, status: 'done' as const };
    const chain = state.chains.get(task.chainId)!;
    const target = { kind: 'orchestration' as const, chainId: task.chainId, phase: 'dt' as const };
    const base = buildRuntimeView(state, task);
    const runtime = {
      ...base, v2: true,
      stop: { code: 'rework-limit' as const, category: 'real-quality-failure' as const,
        confidence: 'verified' as const, detail: 'DT review lineage exhausted its rework window',
        evidenceRefs: ['rework-role:dt', 'rework-root:t_d'] },
      actions: [{ kind: 'continue' as const, target, interruptionId: 'int-rework', noteOptional: true }],
    };
    const attention = taskAttentionOf(task, [], runtime);
    expect(attention).toMatchObject({ kind: 'human-decision', waitingFor: 'human' });
    const decision = taskDecisionOf(task, [], attention, runtime);
    expect(decision).toMatchObject({ category: 'rework-limit', title: '返工已达上限' });
    expect(decision!.options).toEqual(['在任务卡批准新增返工窗口，或停止返工']);
    expect(taskWaitingOf(task, chain, [], runtime, [task]).waitingFor).toBe('返工窗口审批');
    expect(chainProgressLabel(chain, [], [task], () => runtime)).toBe('待你决定');
  });

  it('aggregates multiple human decisions in one chain and keeps an unrelated sibling blocker in chain progress', () => {
    const state = workflowFixture();
    const d = state.tasks.get('t_d')!;
    const sibling = {
      ...state.tasks.get('t_w2')!, id: 't_side', title: '侧支任务', status: 'blocked' as const,
      parents: [], children: [],
    };
    state.tasks.set(sibling.id, sibling);
    state.tasks.set(d.id, { ...d, title: '实现卡', status: 'blocked' });
    state.events.push(
      { seq: 50, chainId: 'ch_running', taskId: 't_side', kind: 'task/blocked',
        payload: { reason: 'budget exhausted', category: 'real-quality-failure', owner: 'human-decision' }, author: 'system', at: 5000 },
      { seq: 51, chainId: 'ch_running', taskId: d.id, kind: 'task/blocked',
        payload: { reason: 'plan-revision-required: needs approval', category: 'plan-revision-required', owner: 'human-decision' }, author: 'system', at: 5001 },
    );
    const view = deriveWorkflowBoard(state, { selectedTaskId: d.id, now: 10_000 }).find(item => item.chain.id === 'ch_running')!;
    expect(view.progressLabel).toBe('待你决定');
    expect(view.decision).toMatchObject({ category: 'plan-revision', deadline: null });
    expect(view.decision!.fact).toContain('本链有 2 个待决定事项');
    expect(view.decision!.fact).toContain('先处理「实现卡」');
    expect(view.waiting.waitingFor).toBe('等待你的决定');
    const side = view.tasks.find(item => item.task.id === 't_side')!;
    expect(side.related).toBe(false);
    expect(side.decision?.category).toBe('budget');
    expect(side.waiting?.waitingFor).toBe('等待你的决定');
  });

  it('counts GREEN failures only in the active finite window and ignores superseded window history', async () => {
    const f = contractFixture();
    try {
      const refKey = (ref: { id: string; revision: number; digest: string }) =>
        `${ref.id}@${ref.revision}:${ref.digest}`;
      const policyKey = refKey(f.policy.ref);
      const planKey = refKey(f.plan.ref);
      const initialWindowId = 'window-initial';
      const extensionWindowId = 'window-extension';
      const code = codeState(f.policy.body.repo, f.tempDir, 'same-input', 'complete', f.policy.body.repo.targetBranch);
      const requestId = 'request-green-window';
      const resolved = {
        request: {
          requestId, chainId: f.chainId, taskId: f.run.taskId, itemId: f.item.id, origin: 'd-gate' as const,
          expectedPolicyRef: f.policy.ref, expectedPlanRef: f.plan.ref, selectedFiles: ['tests/a.test.ts'],
        },
        argv: f.run.argv,
        cwd: f.run.cwd,
        command: 'npm test',
        sourceArtifacts: [],
        selectedFiles: ['tests/a.test.ts'],
        environmentRef: f.run.stdout,
      };
      const run = {
        ...f.run,
        id: 'run-green-window', requestId, chainId: f.chainId, taskId: f.run.taskId,
        before: code, after: code, startedAt: 10, endedAt: 11,
        process: { ...f.run.process, exitCode: 1 },
      };
      const assessment = {
        id: 'assessment-green-window', runId: run.id, category: 'true-test-failure' as const,
        producer: 'system-adapter' as const, failureObligationIds: [f.item.obligationIds[0]!],
        authorTaskId: null, authorSessionId: run.sessionId, caseCount: 1,
        observedFiles: ['tests/a.test.ts'],
        evidenceRefs: [{ id: 'evidence-green-window', artifact: run.stdout }],
        explanation: 'The adapter observed a real test failure in the initial window.',
      };
      let nextSeq = 1;
      const event = (
        kind: KanbanEvent['kind'],
        payload: Record<string, unknown>,
        taskId: string | null = null,
      ): KanbanEvent => ({
        seq: nextSeq++, chainId: f.chainId, taskId, kind, payload, author: 'system', at: nextSeq,
      });
      const planAdopted = event('contract/plan-adopted', {
        chainId: f.chainId, planRef: f.plan.ref, expectedPolicyRef: f.policy.ref, expectedPlanRef: null,
        basisRefs: ['pt-pass'], budgetSnapshot: { [f.item.obligationIds[0]!]: 1 },
        obligationBindings: [{ itemId: f.item.id, obligationIds: f.item.obligationIds, basisRefs: ['approved'] }],
      });
      const initialWindow = event('runtime/quality-extension-granted', {
        window: {
          id: initialWindowId, chainId: f.chainId,
          scope: { kind: 'green', obligationId: f.item.obligationIds[0]! },
          grantRef: 'initial', policyRef: policyKey, planRef: planKey, limit: 1,
          startingSeq: 2, createdByControlId: 'initial',
        },
        controlRef: 'initial', expectedContractRefs: [policyKey, planKey],
      });
      const runRequested = event('contract/run-requested', {
        chainId: f.chainId, request: resolved, before: code, requestedAt: 1, effectiveTimeoutMs: 1000,
      }, f.run.taskId);
      const runBound = event('runtime/quality-run-bound', {
        runId: requestId, windowIds: [initialWindowId], identity: {},
      }, f.run.taskId);
      const runCheckpoint = event('contract/run-checkpoint', {
        chainId: f.chainId,
        pending: { request: resolved, before: code, requestedAt: 1, effectiveTimeoutMs: 1000, state: 'running' },
      }, f.run.taskId);
      const runRecorded = event('contract/run-recorded', { chainId: f.chainId, run }, f.run.taskId);
      const runAssessed = event('contract/run-assessed', { chainId: f.chainId, assessment }, null);
      const failure = {
        id: 'failure-green-window', chainId: f.chainId, obligationId: f.item.obligationIds[0]!,
        runId: run.id, action: 'debit' as const, debitId: null, assessmentId: assessment.id,
        basisRefs: [assessment.evidenceRefs[0]!.id], correctionApprovalId: null,
      };
      const failureRecorded = event('contract/failure-ledger-recorded', { chainId: f.chainId, entry: failure }, f.run.taskId);
      const extension = event('runtime/quality-extension-granted', {
        window: {
          id: extensionWindowId, chainId: f.chainId,
          scope: { kind: 'green', obligationId: f.item.obligationIds[0]! },
          grantRef: 'extension', policyRef: policyKey, planRef: planKey, limit: 1,
          startingSeq: 100, createdByControlId: 'extension',
        },
        controlRef: 'extension', expectedContractRefs: [policyKey, planKey],
      });
      const baseEvents = [planAdopted, initialWindow, runRequested, runBound, runCheckpoint, runRecorded, runAssessed, failureRecorded];
      const task = { ...workflowFixture().tasks.get('t_d')!, id: f.run.taskId, chainId: f.chainId, assignee: 'd' as const, mode: 'execute' as const };
      const chain = { ...workflowFixture().chains.get('ch_running')!, id: f.chainId, executionContractVersion: 2 as const };
      expect(contractEvidenceOf(task, chain, baseEvents)).toMatchObject({
        runStatus: 'failure', greenFailureCount: 1, greenFailureLimit: 1,
      });
      expect(contractEvidenceOf(task, chain, [...baseEvents, extension])).toMatchObject({
        runStatus: 'failure', greenFailureCount: 0, greenFailureLimit: 1,
      });
    } finally { await f.dispose(); }
  });

  it('projects spec approval, human acceptance and audit confirmation as decisions with waiting and next step', () => {
    const state = workflowFixture();
    const chain = state.chains.get('ch_running')!;
    state.chains.set('ch_running', { ...chain, status: 'planning' });
    state.events.push({ seq: 60, chainId: 'ch_running', taskId: null, kind: 'spec-card/created',
      payload: { title: '登录重构规格' }, author: 'p', at: 6000 });
    const planning = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find(item => item.chain.id === 'ch_running')!;
    expect(planning.progressLabel).toBe('待审批');
    expect(planning.decision).toMatchObject({ category: 'spec-approval', deadline: null });
    expect(planning.decision!.fact).toContain('登录重构规格');
    expect(planning.waiting.waitingFor).toBe('等待规格审批');
    expect(planning.waiting.nextStep).toContain('批准或退回修订');

    state.chains.set('ch_running', { ...chain, status: 'awaiting-human-acceptance' });
    state.acceptances = {
      candidates: new Map([['ch_running', {
        chainId: 'ch_running', round: 2, candidateDigest: 'd'.repeat(64), finalDTaskId: 't_d', dtReviewTaskId: 't_dt',
        contractRefs: ['plan-v2'],
        scenarios: [{ ref: 'S-1', expected: '登录成功', operation: '打开页面登录', mandatory: true }],
      }]]),
      drafts: new Map(),
      acceptances: new Map(),
      batches: new Map(),
    };
    const acceptance = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find(item => item.chain.id === 'ch_running')!;
    expect(acceptance.decision).toMatchObject({ category: 'human-acceptance', deadline: null });
    expect(acceptance.decision!.fact).toContain('1 个必验场景');
    expect(acceptance.decision!.options).toEqual(['逐项记录必验结果并接受', '提交问题批次进入返工', '保存讨论草稿（不推进）']);
    expect(acceptance.waiting.waitingFor).toBe('等待人工验收');
    expect(acceptance.waiting.risk).toContain('不会创建 W3');

    state.auditWarnings.set('ch_done', {
      evidence: [{ source: 'main-session-scan', detail: 'wrote outside', paths: ['/x'] }],
      warnedAt: 1, warnedSeq: 1, confirmedAt: null, confirmedBy: null, confirmedSeq: null,
      resolvedAt: null, resolvedSeq: null, resolvedBy: null,
    });
    const done = deriveWorkflowBoard(state, { selectedTaskId: null, now: 10_000 }).find(item => item.chain.id === 'ch_done')!;
    expect(done.decision).toMatchObject({ category: 'audit-confirmation', deadline: null });
    expect(done.decision!.fact).toContain('1 条待处理问题');
    expect(done.waiting.waitingFor).toBe('等待你确认产物归属');
    expect(done.waiting.risk).toContain('1 条待处理问题');
  });
});
