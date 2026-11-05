import type { TaskStatus, ChainStatus, SpecCardStatus, EventKind } from './types.js';

const TASK_TRANSITIONS: Record<TaskStatus, Partial<Record<EventKind, TaskStatus>>> = {
  triage: { 'task/claimed': 'running' },
  todo: { 'task/claimed': 'running', 'task/archived': 'archived', 'runtime/round-opened': 'ready' },
  ready: {
    'task/claimed': 'running', 'task/blocked': 'blocked', 'task/archived': 'archived',
    'runtime/round-opened': 'ready', 'runtime/interrupted': 'interrupted',
  },
  running: {
    'task/completed': 'done', 'task/blocked': 'blocked', 'task/failed': 'failed', 'task/heartbeat': 'running',
    'runtime/interrupted': 'interrupted', 'runtime/retry-scheduled': 'ready',
  },
  interrupted: { 'runtime/round-opened': 'ready' },
  blocked: { 'task/unblocked': 'ready', 'task/archived': 'archived' },
  done: { 'task/archived': 'archived' },
  failed: { 'task/claimed': 'running', 'task/blocked': 'blocked', 'task/archived': 'archived' },
  archived: {},
};

const CHAIN_TRANSITIONS: Record<ChainStatus, Partial<Record<EventKind, ChainStatus>>> = {
  planning: { 'chain/executing': 'executing' },
  executing: {
    'chain/merge-requested': 'awaiting-merge-confirm', 'chain/completed': 'completed',
    'chain/blocked': 'blocked', 'acceptance/requested': 'awaiting-human-acceptance',
    'acceptance/draft-saved': 'executing',
  },
  // Waiting for a human acceptance is a planned chain state, not a second
  // interrupted state. A submitted issue batch returns the chain to executing
  // for the rework round; a full acceptance returns it to executing for W3.
  'awaiting-human-acceptance': {
    'acceptance/submitted': 'executing', 'acceptance/failed': 'executing',
    'acceptance/batch-closed': 'executing',
    'acceptance/confirmation-granted': 'executing',
    'acceptance/passed': 'executing', 'acceptance/draft-saved': 'awaiting-human-acceptance',
  },
  'awaiting-merge-confirm': { 'chain/completed': 'completed' },
  blocked: { 'chain/reopened': 'executing' }, // 人工恢复唯一出边（其余事件对 blocked 仍非法）
  completed: {},
  aborted: {},
};

// audit 与人工 merge-confirmed 是审计记录，不改变 Chain 状态；projection.ts 专门处理。

const SPEC_TRANSITIONS: Record<SpecCardStatus, Partial<Record<EventKind, SpecCardStatus>>> = {
  draft: { 'spec-card/approved': 'approved' },
  approved: { 'spec-card/tdd-plan-amended': 'approved' },
};

function step<T extends string>(name: string, table: Record<T, Partial<Record<EventKind, T>>>, current: T, kind: EventKind): T {
  const next = table[current]?.[kind];
  if (next === undefined) {
    const guidance = name === 'task' && current === 'blocked'
      ? '；任务已 blocked，不要重试 kanban_complete。请用 kanban_comment 向用户说明完整原因与所需操作，等待任务级人工恢复；恢复后先 claim 进入 running，再重试 kanban_complete'
      : name === 'task' && current === 'ready'
        ? '；ready 状态必须先 claim 进入 running 再 complete'
        : '';
    throw new Error(`illegal transition: ${current} --${kind}--> (none)${guidance}`);
  }
  return next;
}

export const transitionTask = (c: TaskStatus, k: EventKind) => step('task', TASK_TRANSITIONS, c, k);
export const transitionChain = (c: ChainStatus, k: EventKind) => step('chain', CHAIN_TRANSITIONS, c, k);
export const transitionSpecCard = (c: SpecCardStatus, k: EventKind) => step('spec', SPEC_TRANSITIONS, c, k);
