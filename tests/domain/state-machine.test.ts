import { describe, it, expect } from 'vitest';
import { transitionTask, transitionChain, transitionSpecCard } from '../../src/domain/state-machine.js';

describe('task state machine', () => {
  it('todo → running → done', () => {
    expect(transitionTask('todo', 'task/claimed')).toBe('running');
    expect(transitionTask('running', 'task/completed')).toBe('done');
  });
  it('running → blocked → ready', () => {
    expect(transitionTask('running', 'task/blocked')).toBe('blocked');
    expect(transitionTask('blocked', 'task/unblocked')).toBe('ready');
  });
  it('failed → running (retry) or blocked (circuit)', () => {
    expect(transitionTask('failed', 'task/claimed')).toBe('running');
    expect(transitionTask('failed', 'task/blocked')).toBe('blocked');
  });
  it('rejects illegal transition', () => {
    expect(() => transitionTask('done', 'task/claimed')).toThrow(/illegal transition/);
  });
  it('blocked illegal transitions relay the reason and wait for task-level human unblock', () => {
    try {
      transitionTask('blocked', 'task/completed');
      throw new Error('expected transition to reject');
    } catch (error) {
      const message = String(error);
      expect(message).toContain('blocked');
      expect(message).toContain('kanban_comment');
      expect(message).toContain('原因');
      expect(message).toContain('所需操作');
      expect(message).toContain('任务级人工恢复');
      expect(message).toContain('先 claim 进入 running');
      expect(message).toContain('不要重试');
      expect(message).not.toContain('链级恢复');
    }
  });
  it('ready cannot complete until it is claimed into running', () => {
    try {
      transitionTask('ready', 'task/completed');
      throw new Error('expected transition to reject');
    } catch (error) {
      expect(String(error)).toContain('先 claim 进入 running 再 complete');
    }
  });
  it('runtime interruption and retry keep V2 recovery transitions explicit', () => {
    expect(transitionTask('running', 'runtime/interrupted')).toBe('interrupted');
    expect(transitionTask('ready', 'runtime/interrupted')).toBe('interrupted');
    expect(transitionTask('interrupted', 'runtime/round-opened')).toBe('ready');
    expect(transitionTask('running', 'runtime/retry-scheduled')).toBe('ready');
    expect(() => transitionTask('done', 'runtime/interrupted')).toThrow(/illegal transition/);
    expect(() => transitionTask('blocked', 'runtime/round-opened')).toThrow(/illegal transition/);
  });
});

describe('chain and spec card machines', () => {
  it('chain planning → executing → completed', () => {
    expect(transitionChain('planning', 'chain/executing')).toBe('executing');
    expect(transitionChain('executing', 'chain/completed')).toBe('completed');
    expect(() => transitionChain('planning', 'chain/completed')).toThrow(/illegal transition/);
  });
  it('requires an awaiting confirmation state before a D chain can complete', () => {
    expect(transitionChain('executing', 'chain/merge-requested')).toBe('awaiting-merge-confirm');
    expect(transitionChain('awaiting-merge-confirm', 'chain/completed')).toBe('completed');
    expect(() => transitionChain('awaiting-merge-confirm', 'chain/blocked')).toThrow(/illegal transition/);
  });
  it('spec card draft → approved', () => {
    expect(transitionSpecCard('draft', 'spec-card/approved')).toBe('approved');
    expect(() => transitionSpecCard('approved', 'spec-card/approved')).toThrow();
  });
});

describe('chain blocked state (防线A + 人工恢复)', () => {
  it('executing --chain/blocked--> blocked', () => {
    expect(transitionChain('executing', 'chain/blocked')).toBe('blocked');
  });
  it('blocked 除人工恢复外无出边', () => {
    expect(() => transitionChain('blocked', 'chain/executing')).toThrow(/illegal transition/);
    expect(() => transitionChain('blocked', 'chain/blocked')).toThrow(/illegal transition/);
    expect(() => transitionChain('blocked', 'chain/completed')).toThrow(/illegal transition/);
  });
  it('blocked --chain/reopened--> executing（人工恢复唯一出边）', () => {
    expect(transitionChain('blocked', 'chain/reopened')).toBe('executing');
  });
  it('chain/reopened 仅对 blocked 合法（planning/executing 非法）', () => {
    expect(() => transitionChain('planning', 'chain/reopened')).toThrow(/illegal transition/);
    expect(() => transitionChain('executing', 'chain/reopened')).toThrow(/illegal transition/);
  });
  it('planning 不可直接 blocked（须先 executing）', () => {
    expect(() => transitionChain('planning', 'chain/blocked')).toThrow(/illegal transition/);
  });
});
