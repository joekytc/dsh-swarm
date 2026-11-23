import { describe, it, expect } from 'vitest';
import type { KanbanEvent } from '../../src/domain/types.js';
import type { ContractEvent } from '../../src/domain/execution-contract.js';
import {
  eventLabelOf, isExceptionEvent, eventSummary, foldTimeline, authorNameOf, timelineStatusOf, timelineEventsFor,
  type TimelineStatus,
} from '../../client/timeline-model.js';

const base = (over: Partial<KanbanEvent>): KanbanEvent => ({
  seq: 0, chainId: 'ch_1', taskId: 't_1', kind: 'task/created', payload: {}, author: 'v', at: 0,
  ...over,
});

describe('eventLabelOf', () => {
  it('maps every kind to a Chinese label', () => {
    const kinds: KanbanEvent['kind'][] = [
      'task/created', 'task/claimed', 'task/heartbeat', 'task/commented',
      'task/completed', 'task/blocked', 'task/unblocked', 'task/archived',
      'task/failed', 'task/renamed',
      'chain/created', 'chain/executing', 'chain/completed',
      'chain/merge-requested', 'chain/merge-confirmed',
      'chain/root-task-set', 'chain/title-updated', 'chain/owner-session-bound', 'chain/audit-warning', 'chain/audit-confirmed',
      'spec-card/created', 'spec-card/edited', 'spec-card/approved',
      'review/passed', 'review/failed', 'review/gave-up',
    ];
    for (const kind of kinds) {
      expect(eventLabelOf(kind)).toBeTruthy();
    }
  });

  it('falls back to the raw kind for unknown events', () => {
    expect(eventLabelOf('task/whatever' as never)).toBe('task/whatever');
  });
});

describe('isExceptionEvent', () => {
  const cases: Array<[KanbanEvent['kind'], boolean]> = [
    ['task/blocked', true],
    ['task/failed', true],
    ['review/failed', true],
    ['review/gave-up', true],
    ['chain/audit-warning', true],
    ['task/created', false],
    ['task/completed', false],
    ['task/claimed', false],
    ['review/passed', false],
    ['task/heartbeat', false],
  ];
  it.each(cases)('kind=%s -> %s', (kind, expected) => {
    expect(isExceptionEvent(base({ kind }))).toBe(expected);
  });

  it('PR1 互证警报 task/gate-skipped → 醒目红系', () => {
    expect(isExceptionEvent(base({ kind: 'task/gate-skipped' }))).toBe(true);
    expect(timelineStatusOf('task/gate-skipped')).toBe('exception');
    expect(eventLabelOf('task/gate-skipped')).toBe('实测闸跳过（声明）');
    expect(eventSummary(base({ kind: 'task/gate-skipped', payload: { reason: 'pure docs/config change' } }))).toBe('pure docs/config change');
  });

  it('PR2 证据核验汇总 review/evidence-check → 中立态 + 四态计数摘要', () => {
    expect(timelineStatusOf('review/evidence-check')).toBe('neutral');
    expect(eventLabelOf('review/evidence-check')).toBe('证据核验（重放）');
    const ev = base({
      kind: 'review/evidence-check',
      payload: { results: [
        { title: 'a', severity: 'high', state: 'matches', detail: '' },
        { title: 'b', severity: 'high', state: 'differs', detail: '' },
        { title: 'c', severity: 'low', state: 'not-provided', detail: '' },
        { title: 'd', severity: 'low', state: 'not-provided', detail: '' },
      ] },
    });
    expect(eventSummary(ev)).toBe('matches:1 · differs:1 · not-provided:2');
    expect(eventSummary(base({ kind: 'review/evidence-check', payload: {} }))).toBe('');
  });
});

describe('eventSummary', () => {
  it('extracts summary from task/completed and drops noisy metadata', () => {
    const e = base({
      kind: 'task/completed',
      payload: {
        summary: 'KB 同步完成',
        metadata: { kb_url: 'http://x', branch: 'master', commit_hash: 'abc123', changed_files: ['a.md'] },
        completedAt: 2,
      },
    });
    expect(eventSummary(e)).toBe('KB 同步完成');
  });

  it('extracts reason from task/blocked and task/failed', () => {
    expect(eventSummary(base({ kind: 'task/blocked', payload: { reason: 'waiting on kb' } }))).toBe('waiting on kb');
    expect(eventSummary(base({ kind: 'task/failed', payload: { reason: 'build broke', infra: true } }))).toBe('build broke');
  });

  it('extracts body from task/commented', () => {
    expect(eventSummary(base({ kind: 'task/commented', payload: { body: '返工：修复 X' } }))).toBe('返工：修复 X');
  });

  it('shows rename as from → to', () => {
    expect(eventSummary(base({ kind: 'task/renamed', payload: { from: '旧', to: '新' } }))).toBe('旧 → 新');
    expect(eventSummary(base({ kind: 'chain/title-updated', payload: { from: 'A', to: 'B' } }))).toBe('A → B');
  });

  it('shows a bound legacy main session in the timeline', () => {
    const event = base({
      kind: 'chain/owner-session-bound',
      payload: { from: 'session_main', to: 'session-real-main' },
    });
    expect(eventLabelOf(event.kind)).toBe('主会话已关联');
    expect(timelineStatusOf(event.kind)).toBe('neutral');
    expect(eventSummary(event)).toBe('session_main → session-real-main');
  });

  it('summarises a bound D delivery worktree with its base commit', () => {
    const event = base({
      kind: 'runtime/delivery-anchor-bound',
      payload: { worktreeDir: '/storage/delivery-worktrees/task', baseSha: 'abc123' },
    });
    expect(eventLabelOf(event.kind)).toBe('D 交付工作树已绑定');
    expect(timelineStatusOf(event.kind)).toBe('neutral');
    expect(eventSummary(event)).toBe('/storage/delivery-worktrees/task @ abc123');
  });

  it('summarises review events with verdict and issue count', () => {
    const ev = base({
      kind: 'review/failed',
      payload: { reviewTaskId: 't_r', targetTaskId: 't_1', evidence: { verdict: 'fail', issues: [{ severity: 'high' }, { severity: 'low' }] } },
    });
    expect(eventSummary(ev)).toContain('fail');
    expect(eventSummary(ev)).toContain('2');
  });

  it('degrades gracefully when payload fields are missing', () => {
    expect(() => eventSummary(base({ kind: 'task/completed', payload: {} }))).not.toThrow();
    expect(eventSummary(base({ kind: 'task/completed', payload: {} }))).toBe('');
    expect(() => eventSummary(base({ kind: 'review/failed', payload: { evidence: { issues: 'oops' } } }))).not.toThrow();
    expect(eventSummary(base({ kind: 'task/claimed', payload: {} }))).toBe('');
  });

  it('returns empty for heartbeat/archived/etc with no payload', () => {
    expect(eventSummary(base({ kind: 'task/claimed', payload: {} }))).toBe('');
    expect(eventSummary(base({ kind: 'task/archived', payload: {} }))).toBe('');
  });
});

describe('authorNameOf', () => {
  it('maps role ids to friendly names', () => {
    expect(authorNameOf('v')).toBe('orchestrator');
    expect(authorNameOf('p')).toBe('planner');
    expect(authorNameOf('w')).toBe('wiki-bridge');
    expect(authorNameOf('d')).toBe('fullstack-dev');
    expect(authorNameOf('pt')).toBe('plan-review');
    expect(authorNameOf('dt')).toBe('impl-review');
  });

  it('maps system and human', () => {
    expect(authorNameOf('system')).toBe('系统');
    expect(authorNameOf('human')).toBe('你');
  });

  it('falls back to the raw author for unknown ids', () => {
    expect(authorNameOf('agent-xyz')).toBe('agent-xyz');
  });
});

describe('timelineStatusOf', () => {
  const cases: Array<[KanbanEvent['kind'], TimelineStatus]> = [
    ['task/completed', 'success'],
    ['review/passed', 'success'],
    ['chain/completed', 'success'],
    ['spec-card/approved', 'success'],
    ['task/claimed', 'running'],
    ['task/heartbeat', 'running'],
    ['chain/executing', 'running'],
    ['chain/merge-requested', 'running'],
    ['chain/merge-confirmed', 'neutral'],
    ['task/blocked', 'exception'],
    ['task/failed', 'exception'],
    ['review/failed', 'exception'],
    ['review/gave-up', 'exception'],
    ['task/created', 'neutral'],
    ['task/commented', 'neutral'],
    ['task/renamed', 'neutral'],
  ];
  it.each(cases)('kind=%s -> %s', (kind, expected) => {
    expect(timelineStatusOf(kind)).toBe(expected);
  });

  it.each([
    ['contract/policy-approved', '合同策略批准'],
    ['contract/plan-proposed', '合同计划候选'],
    ['contract/plan-adopted', '合同计划采纳'],
    ['contract/revision-requested', '合同修订申请'],
    ['contract/revision-approved', '合同修订批准'],
    ['contract/run-requested', '合同运行请求'],
    ['contract/run-checkpoint', '合同运行检查点'],
    ['contract/run-recorded', '合同运行记录'],
    ['contract/run-assessed', '合同运行评估'],
    ['contract/failure-correction-approved', '失败纠正批准'],
    ['contract/failure-ledger-recorded', '失败账本记录'],
    ['contract/publication-checkpoint', '发布检查点'],
    ['contract/technical-recovery-recorded', '技术恢复记录'],
    ['contract/recovery-checkpoint', '恢复检查点'],
    ['contract/review-recorded', '合同评审记录'],
    ['contract/publication-recorded', '发布结果记录'],
  ] as Array<[ContractEvent['type'], string]>)('contract kind=%s stays neutral and has a label', (kind, label) => {
    expect(timelineStatusOf(kind)).toBe('neutral');
    expect(eventLabelOf(kind)).toBe(label);
    expect(isExceptionEvent(base({ kind }))).toBe(false);
  });
});

describe('foldTimeline', () => {
  it('returns a descending (newest first) list of non-heartbeat events', () => {
    const events = [
      base({ seq: 2, kind: 'task/completed', payload: { summary: 'ok' } }),
      base({ seq: 1, kind: 'task/claimed', payload: {} }),
      base({ seq: 0, kind: 'task/created', payload: { title: 'T' } }),
    ];
    const items = foldTimeline(events);
    expect(items.map((i) => i.seq)).toEqual([2, 1, 0]);
    expect(items[0]).toMatchObject({ kind: 'task/completed', label: '任务完成', summary: 'ok', status: 'success' });
    expect(items[2]).toMatchObject({ kind: 'task/created', label: '任务创建', status: 'neutral' });
    expect(items[2].count).toBeUndefined();
  });

  it('folds consecutive heartbeats into a single counted item', () => {
    const events = [
      base({ seq: 10, kind: 'task/heartbeat', author: 'd', at: 1000 }),
      base({ seq: 11, kind: 'task/heartbeat', author: 'd', at: 2000 }),
      base({ seq: 12, kind: 'task/heartbeat', author: 'd', at: 3000 }),
    ];
    const items = foldTimeline(events);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'task/heartbeat', label: '任务心跳', count: 3, at: 3000, lastAt: 1000 });
  });

  it('keeps non-consecutive heartbeats as separate items', () => {
    const events = [
      base({ seq: 10, kind: 'task/heartbeat', author: 'd', at: 1000 }),
      base({ seq: 11, kind: 'task/commented', payload: { body: 'hi' }, at: 1500 }),
      base({ seq: 12, kind: 'task/heartbeat', author: 'd', at: 2000 }),
    ];
    const items = foldTimeline(events);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: 'task/heartbeat', count: 1 });
    expect(items[1]).toMatchObject({ kind: 'task/commented' });
    expect(items[2]).toMatchObject({ kind: 'task/heartbeat', count: 1 });
  });

  it('marks exception items', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/blocked', payload: { reason: 'x' } }),
      base({ seq: 2, kind: 'task/completed', payload: { summary: 'y' } }),
    ]);
    // 倒序：completed(seq2) 在前，blocked(seq1) 在后
    expect(items[0]).toMatchObject({ exception: false, status: 'success' });
    expect(items[1]).toMatchObject({ exception: true, status: 'exception' });
  });

  it('does not throw on empty input', () => {
    expect(foldTimeline([])).toEqual([]);
  });
});

describe('merge 合入评论 → 显式转接点', () => {
  it('[merge-done] → 合入完成/success，summary 去前缀', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'system', payload: { body: '[merge-done] merged feat → main hash=abc' } }),
    ]);
    expect(items[0]).toMatchObject({
      kind: 'task/commented', label: '合入完成', status: 'success', exception: false,
      summary: 'merged feat → main hash=abc',
    });
  });

  it('[merge-failed] → 合入失败/exception 醒目', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'system', payload: { body: '[merge-failed] merge feat → main failed: conflict' } }),
    ]);
    expect(items[0]).toMatchObject({ label: '合入失败', status: 'exception', exception: true });
    expect(items[0].summary).toBe('merge feat → main failed: conflict');
  });

  it('[merge-skip] → 合入跳过/neutral', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'system', payload: { body: '[merge-skip] 缺 branch metadata，跳过自动合入' } }),
    ]);
    expect(items[0]).toMatchObject({ label: '合入跳过', status: 'neutral', exception: false });
    expect(items[0].summary).toBe('缺 branch metadata，跳过自动合入');
  });

  it('shows cleanup and fast-forward problems as actionable exceptions', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'system', payload: { body: '[merge-cleanup-failed] feature worktree preserved at /tmp/wt' } }),
      base({ seq: 2, kind: 'task/commented', author: 'system', payload: { body: '[ff-conflict] local file overlaps incoming file' } }),
    ]);
    expect(items[0]).toMatchObject({ label: '主工作区快进冲突', status: 'exception', exception: true });
    expect(items[1]).toMatchObject({ label: '合入清理失败', status: 'exception', exception: true });
  });

  it('普通评论不受影响（默认"评论"/neutral）', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'human', payload: { body: '返工：修复 X' } }),
    ]);
    expect(items[0]).toMatchObject({ label: '评论', status: 'neutral', exception: false, summary: '返工：修复 X' });
  });

  it('marks an interrupted event recovered when a later continue round opened', () => {
    const items = foldTimeline([
      base({ seq: 3, kind: 'runtime/round-opened', payload: { cause: 'continue' } }),
      base({ seq: 2, kind: 'runtime/continue-requested', payload: {} }),
      base({ seq: 1, kind: 'runtime/interrupted', payload: { code: 'tool-limit', detail: 'runtime per-round tool budget exhausted: write' } }),
    ]);
    expect(items.find(item => item.kind === 'runtime/interrupted')).toMatchObject({
      label: '执行中断（已恢复）', status: 'success', exception: false,
    });
  });

  it('非 system 作者伪造 [merge-done] 评论不上合入标（仅认 system，同服务端幂等门防线）', () => {
    const items = foldTimeline([
      base({ seq: 1, kind: 'task/commented', author: 'd', payload: { body: '[merge-done] 自称已合入' } }),
    ]);
    expect(items[0]).toMatchObject({ label: '评论', status: 'neutral', exception: false });
  });
});

describe('timelineEventsFor', () => {
  const chainDone: KanbanEvent = base({ seq: 5, taskId: null, kind: 'chain/completed', author: 'system' });
  const chainWarn: KanbanEvent = base({ seq: 2, taskId: null, kind: 'chain/audit-warning', author: 'system' });
  const dTask = { id: 't_d', assignee: 'd', mode: 'execute', chainId: 'ch_1' } as const;

  it('D(execute) 卡并入链级事件且按 seq 升序混排', () => {
    const events = [
      base({ seq: 1, taskId: 't_d', kind: 'task/created' }),
      chainWarn,
      base({ seq: 6, taskId: 't_d', kind: 'task/completed' }),
      chainDone,
    ];
    const picked = timelineEventsFor(events, dTask);
    expect(picked.map((e) => e.seq)).toEqual([1, 2, 5, 6]);
    expect(picked.map((e) => e.kind)).toContain('chain/completed');
    expect(picked.map((e) => e.kind)).toContain('chain/audit-warning');
  });

  it('非 D 卡 / D 卡非 execute 模式不含链级事件（现状回归）', () => {
    const events = [base({ seq: 1, taskId: 't_1', kind: 'task/created' }), chainDone];
    expect(timelineEventsFor(events, { id: 't_1', assignee: 'w', mode: 'kb', chainId: 'ch_1' }).map((e) => e.seq)).toEqual([1]);
    expect(timelineEventsFor(events, { id: 't_1', assignee: 'd', mode: 'kb', chainId: 'ch_1' }).map((e) => e.seq)).toEqual([1]);
  });

  it('其他链的链级事件不混入（/board 返回全局事件流，须按 chainId 过滤）', () => {
    const otherChainDone: KanbanEvent = base({ seq: 5, taskId: null, kind: 'chain/completed', author: 'system', chainId: 'ch_2' });
    const events = [
      base({ seq: 1, taskId: 't_d', kind: 'task/created' }),
      otherChainDone,
    ];
    const picked = timelineEventsFor(events, dTask);
    expect(picked.map((e) => e.seq)).toEqual([1]);
  });

  it('D 卡仍按 taskId 过滤他人事件，仅自身 + 链级', () => {
    const events = [
      base({ seq: 1, taskId: 't_other', kind: 'task/created' }),
      chainDone,
      base({ seq: 3, taskId: 't_d', kind: 'task/claimed' }),
    ];
    expect(timelineEventsFor(events, dTask).map((e) => e.seq)).toEqual([3, 5]);
  });
});
