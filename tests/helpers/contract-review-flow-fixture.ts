import type { Chain, Handoff, KanbanEvent, Role, Task, TaskMode, TaskStatus, BoardState } from '../../src/domain/types.js';
import type { ChainOrchestration, VPhase } from '../../src/dispatcher/phase-model.js';
import type { ContractReviewRecord, ReviewTarget } from '../../src/domain/execution-contract.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';

const REF = { id: 'plan-a', revision: 1, digest: 'a'.repeat(64) };

export function reviewTask(overrides: Partial<Task> & Pick<Task, 'id' | 'assignee' | 'mode'>): Task {
  return {
    id: overrides.id,
    chainId: overrides.chainId ?? 'chain-a',
    title: overrides.title ?? overrides.id,
    body: overrides.body ?? '',
    assignee: overrides.assignee,
    status: overrides.status ?? 'done',
    mode: overrides.mode,
    priority: overrides.priority ?? 1,
    parents: overrides.parents ?? [],
    children: overrides.children ?? [],
    createdBy: overrides.createdBy ?? 'v',
    attempts: overrides.attempts ?? 0,
    heartbeats: overrides.heartbeats ?? [],
    sessionId: overrides.sessionId ?? `kbn-${overrides.id}`,
    reworkOfTaskId: overrides.reworkOfTaskId ?? null,
    ...(overrides.reworkReviewTaskId === undefined ? {} : { reworkReviewTaskId: overrides.reworkReviewTaskId }),
    resumeSessionId: overrides.resumeSessionId ?? null,
    reviewAttempt: overrides.reviewAttempt ?? 0,
    reviewStatus: overrides.reviewStatus ?? 'not-required',
    ...(overrides.capabilities === undefined ? {} : { capabilities: overrides.capabilities }),
  };
}

export function contractReviewEvent(
  role: 'pt' | 'dt',
  reasonKind: ContractReviewRecord['reasonKind'],
  reviewTaskId: string,
  overrides: { chainId?: string; targetTaskId?: string; seq?: number } = {},
): KanbanEvent {
  const chainId = overrides.chainId ?? 'chain-a';
  const target: ReviewTarget = role === 'pt'
    ? { kind: 'plan', taskId: overrides.targetTaskId ?? 'p-a', policyRef: REF, planRef: REF }
    : { kind: 'delivery', taskId: overrides.targetTaskId ?? 'd-a', policyRef: REF, planRef: REF, codeDigest: 'b'.repeat(64) };
  const review: ContractReviewRecord = {
    reviewTaskId,
    target,
    result: { path: `reviews/${reviewTaskId}.json`, sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true },
    reasonKind,
  };
  const seq = overrides.seq ?? 1;
  return {
    seq,
    chainId,
    taskId: reviewTaskId,
    kind: 'contract/review-recorded',
    payload: { chainId, review },
    author: 'system',
    at: seq,
  };
}

export function reviewEvent(
  kind: 'review/passed' | 'review/failed' | 'review/gave-up' | 'review/waived',
  reviewTaskId: string,
  targetTaskId: string,
  seq: number,
  chainId = 'chain-a',
): KanbanEvent {
  return {
    seq,
    chainId,
    taskId: reviewTaskId,
    kind,
    payload: { reviewTaskId, targetTaskId },
    author: 'system',
    at: seq,
  };
}

export function taskCreatedEvent(task: Task, seq: number): KanbanEvent {
  const created = { ...task, status: 'todo' as const };
  if (task.reworkOfTaskId) created['reviewStatus'] = 'pending';
  return {
    seq,
    chainId: task.chainId,
    taskId: task.id,
    kind: 'task/created',
    payload: created,
    author: task.createdBy,
    at: seq,
  };
}

export function reviewFailureFacts(
  role: 'pt' | 'dt',
  reviewTaskId: string,
  targetTaskId: string,
  seq = 1,
  options: { chainId?: string; targetRootTaskId?: string; targetReworkOfTaskId?: string | null } = {},
): KanbanEvent[] {
  const chainId = options.chainId ?? 'chain-a';
  const target = reviewTask({
    id: targetTaskId,
    chainId,
    assignee: role === 'pt' ? 'p' : 'd',
    mode: role === 'pt' ? 'openspec' : 'execute',
    reworkOfTaskId: options.targetReworkOfTaskId ?? null,
  });
  const reviewer = reviewTask({
    id: reviewTaskId,
    chainId,
    assignee: role,
    mode: role === 'pt' ? 'review-plan' : 'review-impl',
    parents: [targetTaskId],
  });
  const targetRootTaskId = options.targetRootTaskId ?? options.targetReworkOfTaskId ?? targetTaskId;
  const rootTask = options.targetReworkOfTaskId
    ? reviewTask({
      id: options.targetReworkOfTaskId,
      chainId,
      assignee: role === 'pt' ? 'p' : 'd',
      mode: role === 'pt' ? 'openspec' : 'execute',
    })
    : null;
  return [
    ...(rootTask ? [taskCreatedEvent(rootTask, seq - 1)] : []),
    taskCreatedEvent(target, seq),
    taskCreatedEvent(reviewer, seq + 1),
    reviewEvent('review/failed', reviewTaskId, targetRootTaskId, seq + 2, chainId),
    contractReviewEvent(role, role === 'pt' ? 'plan-failure' : 'implementation-failure', reviewTaskId, {
      chainId, targetTaskId, seq: seq + 3,
    }),
  ];
}

export interface ContractReviewFlowFixture {
  chainId: string;
  state: BoardState;
  cursor: ChainOrchestration;
  addTask(task: Task): void;
  addEvent(event: KanbanEvent): void;
  addHandoff(taskId: string, metadata: Record<string, unknown>): void;
  setCursor(phase: VPhase): void;
}

export function reviewFlowFixture(): ContractReviewFlowFixture {
  const chainId = 'chain-a';
  const chain: Chain = {
    id: chainId,
    title: 'review flow fixture',
    status: 'executing',
    rootTaskId: null,
    specCardId: null,
    ownerSessionId: 'session-a',
    workspaceDir: '/repo',
    checklistContractVersion: null,
    executionContractVersion: 2,
    capabilities: null,
    createdAt: 1,
  };
  const state: BoardState = {
    chains: new Map([[chainId, chain]]),
    tasks: new Map(),
    specCards: new Map(),
    handoffs: new Map(),
    auditWarnings: new Map(),
    runtime: emptyRuntimeIndex(),
    events: [],
  };
  const cursor: ChainOrchestration = { chainId, phase: 'p', sessionId: null, waitingOn: null };
  return {
    chainId,
    state,
    cursor,
    addTask(task: Task) {
      state.tasks.set(task.id, task);
      state.events.push(taskCreatedEvent(task, state.events.length + 1));
    },
    addEvent(event: KanbanEvent) { state.events.push(event); },
    addHandoff(taskId: string, metadata: Record<string, unknown>) {
      const handoff: Handoff = { summary: 'fixture handoff', metadata, completedAt: 1 };
      state.handoffs.set(taskId, handoff);
    },
    setCursor(phase: VPhase) { cursor.phase = phase; },
  };
}

export function completedTask(
  id: string,
  assignee: Role,
  mode: TaskMode,
  overrides: Partial<Task> & { status?: TaskStatus } = {},
): Task {
  return reviewTask({ id, assignee, mode, status: 'done', ...overrides });
}
