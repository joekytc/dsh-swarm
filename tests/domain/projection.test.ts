import { describe, it, expect } from 'vitest';
import { project } from '../../src/domain/projection.js';
import type { KanbanEvent } from '../../src/domain/types.js';

function mk(seq: number, kind: KanbanEvent['kind'], payload: Record<string, unknown>, taskId: string | null = null): KanbanEvent {
  return { seq, chainId: 'ch_1', taskId, kind, payload, author: 'v', at: seq * 1000 };
}

describe('projection', () => {
  it('normalizes checklist contract version for new and legacy chain events', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'new', ownerSessionId: 's', checklistContractVersion: 1 }),
      { ...mk(1, 'chain/created', { id: 'old', title: 'old', ownerSessionId: 's' }), chainId: 'old' },
      { ...mk(2, 'chain/checklist-legacy', { reason: 'legacy' }), chainId: 'old' },
    ]);
    expect(state.chains.get('ch_1')?.checklistContractVersion).toBe(1);
    expect(state.chains.get('old')?.checklistContractVersion).toBeNull();
    expect(state.events.filter((event) => event.kind === 'chain/checklist-legacy')).toHaveLength(1);
  });

  it('rebuilds board from event log', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', title: 'w1', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'task/claimed', {}, 't_1'),
      mk(3, 'task/completed', { summary: 'done', metadata: { kb_url: 'http://x' } }, 't_1'),
    ];
    const state = project(events);
    expect(state.chains.get('ch_1')!.status).toBe('planning');
    const t = state.tasks.get('t_1')!;
    expect(t.status).toBe('done');
    expect(state.handoffs.get('t_1')!.metadata.kb_url).toBe('http://x');
  });
  it('rejects illegal event sequence during replay', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/completed', { summary: 'x' }, 't_1'), // 无 task/created 就 complete
    ];
    expect(() => project(events)).toThrow();
  });
  it('applies chain/title-updated and task/renamed to the snapshot', () => {
    const events: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: '【需求】旧', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', title: 'p', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'chain/title-updated', { from: '【需求】旧', to: '【需求】新' }),
      mk(3, 'task/renamed', { from: 'p', to: 'p-新' }, 't_1'),
    ];
    const state = project(events);
    expect(state.chains.get('ch_1')!.title).toBe('【需求】新');
    expect(state.tasks.get('t_1')!.title).toBe('p-新');
    // 非状态转换：chain 状态不变
    expect(state.chains.get('ch_1')!.status).toBe('planning');
  });
  it('rejects rename events for unknown chain/task during replay', () => {
    expect(() => project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      { ...mk(1, 'chain/title-updated', { from: 'c', to: 'x' }, null), chainId: 'ch_unknown' },
    ])).toThrow(/unknown chain/);
  });
  it('infra failure does not increment attempts; unblock resets attempts (RC4)', () => {
    const base: KanbanEvent[] = [
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's_1' }),
      mk(1, 'task/created', { id: 't_1', title: 'w1', assignee: 'w', mode: 'file' }, 't_1'),
      mk(2, 'task/claimed', {}, 't_1'),
      mk(3, 'task/failed', { reason: 'runner-error: cannot prepare session while it is live', infra: true }, 't_1'),
    ];
    let state = project(base);
    expect(state.tasks.get('t_1')!.attempts).toBe(0); // infra 不计数
    const withQualityFail: KanbanEvent[] = [
      ...base,
      mk(4, 'task/claimed', {}, 't_1'),
      mk(5, 'task/failed', { reason: 'invalid prefetch manifest: x', infra: false }, 't_1'),
    ];
    state = project(withQualityFail);
    expect(state.tasks.get('t_1')!.attempts).toBe(1); // 任务质量失败计数
    const withUnblock: KanbanEvent[] = [
      ...withQualityFail,
      mk(6, 'task/blocked', { reason: 'gave_up: max retries' }, 't_1'),
      mk(7, 'task/unblocked', {}, 't_1'),
    ];
    state = project(withUnblock);
    expect(state.tasks.get('t_1')!.attempts).toBe(0); // unblock 重置
  });
  it('chain/blocked 应用为 status=blocked（防线A）', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's', workspaceDir: null }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/blocked', { reason: 'stall' }),
    ]);
    expect(state.chains.get('ch_1')!.status).toBe('blocked');
  });
  it('spec-card/created 归一化 targetBranch：旧 payload（无字段/空串）→ null，新 payload 透传', () => {
    const sections = { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' };
    const cardBase = { id: 'sc_1', chainId: 'ch_1', status: 'draft', sections, attachments: [] };
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's' }),
      // 旧事件 payload：无 targetBranch 字段（存量链回放不炸）
      { ...mk(1, 'spec-card/created', { ...cardBase, rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
    ]);
    expect(state.specCards.get('sc_1')!.targetBranch).toBeNull();
    const state2 = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 'c', ownerSessionId: 's' }),
      { ...mk(1, 'spec-card/created', { ...cardBase, targetBranch: 'release/1.0', rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
      { ...mk(2, 'spec-card/created', { ...cardBase, id: 'sc_2', targetBranch: '', rawDialogueRef: null, approvedAt: null, approvedBy: null }), chainId: 'ch_1' },
    ]);
    expect(state2.specCards.get('sc_1')!.targetBranch).toBe('release/1.0');
    expect(state2.specCards.get('sc_2')!.targetBranch).toBeNull();
  });
});

describe('人工恢复与评审豁免投影（2026-09-15）', () => {
  it('chain/reopened：blocked → executing', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/blocked', { reason: 'stall' }),
      mk(3, 'chain/reopened', { reason: '人工裁决恢复' }),
    ]);
    expect(state.chains.get('ch_1')!.status).toBe('executing');
  });
  it('chain/reopened 对非 blocked 链非法（executing 上重放抛）', () => {
    expect(() => project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'chain/executing', {}),
      mk(2, 'chain/reopened', { reason: 'x' }),
    ])).toThrow(/illegal transition/);
  });
  it('review/waived：目标 reviewStatus → waived（评审卡自身不变）', () => {
    const state = project([
      mk(0, 'chain/created', { id: 'ch_1', title: 't', ownerSessionId: 's' }),
      mk(1, 'task/created', { id: 't_p', title: 'p', assignee: 'p', mode: 'openspec' }, 't_p'),
      mk(2, 'task/created', { id: 't_r', title: 'pt', assignee: 'pt', mode: 'review-plan', reworkOfTaskId: null }, 't_r'),
      mk(3, 'review/waived', { reviewTaskId: 't_r', targetTaskId: 't_p', reason: '非业务阻塞' }, 't_r'),
    ]);
    expect(state.tasks.get('t_p')!.reviewStatus).toBe('waived');
    expect(state.tasks.get('t_r')!.reviewStatus).toBe('not-required');
  });
});
