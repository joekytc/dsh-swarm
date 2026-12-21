// src/dispatcher/phase-model.ts
// 七相阶段模型（纯搬移自 v-orchestrator.ts）：VPhase / ChainOrchestration（orchestration.json
// 落盘类型，一字不改）/ R20 阶段序与期望建卡 / PHASE_INSTRUCTIONS 指令模板 + 建卡 body 纯函数。
import type { BoardState, KanbanEvent, ReviewEvidence, Role, Task, TaskMode } from '../domain/types.js';
import { resolveTaskParents } from '../domain/task-parents.js';
import type { ArtifactRef, ContractReviewRecord, Ref, ReviewTarget } from '../domain/execution-contract.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { evaluatePtRisk } from '../domain/contract-policy.js';
import { selectFinalDParent } from '../domain/w3-parent-selection.js';
import { validatePlanReviewResult } from '../domain/review-result-validation.js';
import { acceptanceAppliesTo, humanAcceptanceScenariosOf } from '../domain/human-acceptance.js';

export type VPhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'summary';

export interface ChainOrchestration {
  chainId: string;
  phase: VPhase;
  sessionId: string | null;
  waitingOn: string | null;
  stallCount?: number;
  /** 已消费的人工恢复事件 seq（chain/reopened）：恢复后重置 stallCount 一次（2026-09-15，防反复清零）。 */
  reopenConsumedSeq?: number;
}

export const R20_PHASE_ORDER: VPhase[] = ['p', 'pt', 'w2', 'd', 'dt', 'w3', 'summary'];

/** 每 phase 的期望建卡（pt 由 P 交付 pt_decision.needed=true 触发；dt 固定）。 */
export const R20_PHASE_EXPECT: Record<VPhase, { assignee: Role; mode: TaskMode } | null> = {
  p: { assignee: 'p', mode: 'openspec' },
  pt: { assignee: 'pt', mode: 'review-plan' }, // 由 P 交付 pt_decision.needed=true 触发（需计划评审才进入）
  w2: { assignee: 'w', mode: 'kb' },
  d: { assignee: 'd', mode: 'execute' }, // D=执行者（实际写代码/git 提交推送），非只读对齐/校验
  dt: { assignee: 'dt', mode: 'review-impl' }, // 固定：D 之后必经实现校验+评审
  w3: { assignee: 'w', mode: 'kb' },
  summary: null,
};

export const MAX_CONTRACT_REVIEW_REWORKS = 3;

export interface ContractActionState {
  board: BoardState;
  cursor: ChainOrchestration;
}

export type ContractAction =
  | { kind: 'create'; phase: VPhase; assignee: Role; mode: TaskMode; parentIds: readonly string[]; cursor: string }
  | { kind: 'wait'; taskId: string | null; reason: string; cursor: string }
  | { kind: 'coordinate'; phase: VPhase; nextPhase?: VPhase; reason: string; cursor: string };

type ReviewReasonKind = ContractReviewRecord['reasonKind'];

/**
 * The review conclusions that count as a failed review for one role.
 *
 * A method revision is a conclusive rejection of the current delivery, so it
 * consumes the same rework window as an implementation failure: the D side
 * owns the method change and the reviewer re-reviews the reworked delivery.
 */
function failureReasonKinds(role: 'pt' | 'dt'): readonly ReviewReasonKind[] {
  return role === 'pt' ? ['plan-failure'] : ['implementation-failure', 'method-revision'];
}
type ReviewTerminalKind = 'review/passed' | 'review/failed' | 'review/gave-up' | 'review/waived';

interface TaskIdentity {
  id: string;
  assignee: Role;
  mode: TaskMode;
  parents: string[];
  reworkOfTaskId: string | null;
}

interface BoundContractReview {
  record: ContractReviewRecord;
  terminalKind: ReviewTerminalKind | null;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const REF_KEYS = ['id', 'revision', 'digest'];
const ARTIFACT_REF_KEYS = ['path', 'sha256', 'mediaType', 'complete'];
const CONTRACT_REVIEW_KEYS = ['reviewTaskId', 'target', 'result', 'reasonKind'];
const TERMINAL_REVIEW_KINDS = new Set<ReviewTerminalKind>([
  'review/passed', 'review/failed', 'review/gave-up', 'review/waived',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length
    && actual.every(key => typeof key === 'string' && keys.includes(key));
}

function nonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim();
}

function isRef(value: unknown): value is Ref {
  return isRecord(value) && hasExactKeys(value, REF_KEYS)
    && nonBlankString(value['id'])
    && typeof value['revision'] === 'number' && Number.isSafeInteger(value['revision']) && value['revision'] > 0
    && typeof value['digest'] === 'string' && SHA256_PATTERN.test(value['digest']);
}

function isArtifactRef(value: unknown): value is ArtifactRef {
  return isRecord(value) && hasExactKeys(value, ARTIFACT_REF_KEYS)
    && nonBlankString(value['path'])
    && typeof value['sha256'] === 'string' && SHA256_PATTERN.test(value['sha256'])
    && nonBlankString(value['mediaType']) && value['complete'] === true;
}

function reviewTargetOf(value: unknown): ReviewTarget | null {
  if (!isRecord(value) || !nonBlankString(value['taskId'])
    || !isRef(value['policyRef']) || !isRef(value['planRef'])) return null;
  if (value['kind'] === 'plan' && hasExactKeys(value, ['kind', 'taskId', 'policyRef', 'planRef'])) {
    return { kind: 'plan', taskId: value['taskId'], policyRef: value['policyRef'], planRef: value['planRef'] };
  }
  if (value['kind'] === 'delivery' && hasExactKeys(value, ['kind', 'taskId', 'policyRef', 'planRef', 'codeDigest'])
    && typeof value['codeDigest'] === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value['codeDigest'])) {
    return {
      kind: 'delivery', taskId: value['taskId'], policyRef: value['policyRef'],
      planRef: value['planRef'], codeDigest: value['codeDigest'],
    };
  }
  return null;
}

function contractReviewOf(event: KanbanEvent, chainId: string): ContractReviewRecord | null {
  if (event.chainId !== chainId || event.kind !== 'contract/review-recorded'
    || typeof event.taskId !== 'string' || !isRecord(event.payload)
    || !hasExactKeys(event.payload, ['chainId', 'review']) || event.payload['chainId'] !== chainId
    || !isRecord(event.payload['review'])) return null;
  const review = event.payload['review'];
  const reasonKind = review['reasonKind'];
  if (!hasExactKeys(review, CONTRACT_REVIEW_KEYS)
    || !nonBlankString(review['reviewTaskId']) || event.taskId !== review['reviewTaskId']) return null;
  if (reasonKind !== 'plan-failure' && reasonKind !== 'implementation-failure'
    && reasonKind !== 'method-revision' && reasonKind !== 'evidence-supplement'
    && reasonKind !== 'technical-recovery' && reasonKind !== 'accepted') return null;
  const target = reviewTargetOf(review['target']);
  if (!target || !isArtifactRef(review['result'])) return null;
  return { reviewTaskId: review['reviewTaskId'], target, result: review['result'], reasonKind };
}

function taskIdentityOf(event: KanbanEvent, chainId: string): TaskIdentity | null {
  if (event.chainId !== chainId || event.kind !== 'task/created' || typeof event.taskId !== 'string'
    || !isRecord(event.payload)) return null;
  const task = event.payload;
  if (task['id'] !== event.taskId || task['chainId'] !== chainId
    || (task['assignee'] !== 'p' && task['assignee'] !== 'd' && task['assignee'] !== 'pt' && task['assignee'] !== 'dt')
    || (task['mode'] !== 'openspec' && task['mode'] !== 'execute'
      && task['mode'] !== 'review-plan' && task['mode'] !== 'review-impl')
    || !Array.isArray(task['parents']) || !task['parents'].every(nonBlankString)
    || !(task['reworkOfTaskId'] === null || nonBlankString(task['reworkOfTaskId']))) return null;
  return {
    id: event.taskId,
    assignee: task['assignee'],
    mode: task['mode'],
    parents: [...task['parents']],
    reworkOfTaskId: task['reworkOfTaskId'],
  };
}

function taskIdentityFor(events: readonly KanbanEvent[], chainId: string, taskId: string): TaskIdentity | null {
  let identity: TaskIdentity | undefined;
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'task/created') continue;
    const payloadId = isRecord(event.payload) ? event.payload['id'] : undefined;
    if (event.taskId !== taskId && payloadId !== taskId) continue;
    const candidate = taskIdentityOf(event, chainId);
    if (!candidate || candidate.id !== taskId) return null;
    if (identity && JSON.stringify(identity) !== JSON.stringify(candidate)) return null;
    identity = candidate;
  }
  return identity ?? null;
}

function taskRootOf(
  events: readonly KanbanEvent[],
  chainId: string,
  task: TaskIdentity,
  assignee: 'p' | 'd',
  mode: 'openspec' | 'execute',
): string | null {
  const visited = new Set<string>();
  let current: TaskIdentity | null = task;
  while (current) {
    if (current.assignee !== assignee || current.mode !== mode || visited.has(current.id)) return null;
    visited.add(current.id);
    if (current.reworkOfTaskId === null) return current.id;
    current = taskIdentityFor(events, chainId, current.reworkOfTaskId);
  }
  return null;
}

function terminalReviewOf(
  events: readonly KanbanEvent[],
  chainId: string,
  reviewTaskId: string,
  expectedTargetTaskId: string,
): ReviewTerminalKind | null {
  const terminalEvents = events.filter(event => event.chainId === chainId && event.taskId === reviewTaskId
    && TERMINAL_REVIEW_KINDS.has(event.kind as ReviewTerminalKind));
  if (terminalEvents.length === 0) return null;
  let terminalKind: ReviewTerminalKind | undefined;
  for (const event of terminalEvents) {
    if (!isRecord(event.payload) || event.payload['reviewTaskId'] !== reviewTaskId
      || event.payload['targetTaskId'] !== expectedTargetTaskId) return null;
    const kind = event.kind as ReviewTerminalKind;
    if (terminalKind && terminalKind !== kind) return null;
    terminalKind = kind;
  }
  return terminalKind ?? null;
}

function boundContractReviewOf(
  events: readonly KanbanEvent[],
  chainId: string,
  reviewTaskId: string,
  requireTerminal = true,
): BoundContractReview | null {
  const candidates = events.filter(event => {
    if (event.chainId !== chainId || event.kind !== 'contract/review-recorded') return false;
    const payloadReview = isRecord(event.payload) && isRecord(event.payload['review']) ? event.payload['review'] : null;
    return event.taskId === reviewTaskId || payloadReview?.['reviewTaskId'] === reviewTaskId;
  });
  if (candidates.length === 0) return null;
  const records = candidates.map(event => contractReviewOf(event, chainId));
  if (records.some(record => record === null)) return null;
  const first = records[0]!;
  const fingerprint = JSON.stringify(first);
  if (records.some(record => JSON.stringify(record) !== fingerprint)) return null;

  const target = first.target;
  const expectedReviewerAssignee: 'pt' | 'dt' = target.kind === 'plan' ? 'pt' : 'dt';
  const expectedReviewerMode: 'review-plan' | 'review-impl' = target.kind === 'plan' ? 'review-plan' : 'review-impl';
  const expectedTargetAssignee: 'p' | 'd' = target.kind === 'plan' ? 'p' : 'd';
  const expectedTargetMode: 'openspec' | 'execute' = target.kind === 'plan' ? 'openspec' : 'execute';
  const reviewer = taskIdentityFor(events, chainId, reviewTaskId);
  const targetTask = taskIdentityFor(events, chainId, target.taskId);
  if (!reviewer || reviewer.assignee !== expectedReviewerAssignee || reviewer.mode !== expectedReviewerMode
    || reviewer.parents.length !== 1 || reviewer.parents[0] !== target.taskId
    || !targetTask || targetTask.assignee !== expectedTargetAssignee || targetTask.mode !== expectedTargetMode) return null;
  const rootTaskId = taskRootOf(events, chainId, targetTask, expectedTargetAssignee, expectedTargetMode);
  if (!rootTaskId) return null;
  const terminalKind = terminalReviewOf(events, chainId, reviewTaskId, rootTaskId);
  if (requireTerminal && !terminalKind) return null;
  return { record: first, terminalKind };
}

/** Counts validated, same-chain contract review failures only; legacy review text has no reasonKind proof. */
export function countReviewReworks(events: readonly KanbanEvent[], chainId: string, role: 'pt' | 'dt'): number {
  const expectedReasons = failureReasonKinds(role);
  const expectedTarget = role === 'pt' ? 'plan' : 'delivery';
  const reviewTaskIds = new Set<string>();
  for (const event of events) {
    if (event.chainId !== chainId || event.kind !== 'contract/review-recorded') continue;
    if (typeof event.taskId === 'string') reviewTaskIds.add(event.taskId);
    const review = isRecord(event.payload) && isRecord(event.payload['review']) ? event.payload['review'] : null;
    if (review && nonBlankString(review['reviewTaskId'])) reviewTaskIds.add(review['reviewTaskId']);
  }
  return [...reviewTaskIds].filter(reviewTaskId => {
    const bound = boundContractReviewOf(events, chainId, reviewTaskId);
    return bound?.terminalKind === 'review/failed'
      && expectedReasons.includes(bound.record.reasonKind) && bound.record.target.kind === expectedTarget;
  }).length;
}

function actionCursor(state: ContractActionState, chainId: string, phase: VPhase, parentIds: readonly string[] = []): string {
  const lastSeq = state.board.events.filter(event => event.chainId === chainId).at(-1)?.seq ?? 0;
  return `${chainId}:${phase}:${lastSeq}:${parentIds.join(',')}`;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  const sortedRight = [...right].sort();
  return left.length === right.length && [...left].sort().every((value, index) => value === sortedRight[index]);
}

function latestTask(
  state: ContractActionState,
  chainId: string,
  assignee: Role,
  mode: TaskMode,
  parents?: readonly string[],
): Task | undefined {
  return [...state.board.tasks.values()].filter(task => task.chainId === chainId
    && task.assignee === assignee && task.mode === mode
    && (parents === undefined || sameIds(task.parents, parents))).at(-1);
}

/** The newest review card of a phase that still counts as a review.
 *  A review card archived without a verdict is void: the orchestrator treats
 *  it as absent, so the phase model must not wait for a verdict that will
 *  never arrive. */
function latestReviewTask(
  state: ContractActionState,
  chainId: string,
  assignee: Role,
  mode: TaskMode,
): Task | undefined {
  return [...state.board.tasks.values()].filter(task => task.chainId === chainId
    && task.assignee === assignee && task.mode === mode
    && !isVoidReview(task, state.board.events)).at(-1);
}

/** The W3 delivery parents are the one accepted final D, the same card the
 *  admission will bind. A chain without a unique accepted D keeps every
 *  terminal D so the orchestrator can report the ambiguity instead of
 *  silently picking one. */
function w3DeliveryParents(state: ContractActionState, chainId: string): string[] {
  const parents = resolveTaskParents(state.board.tasks.values(), chainId, 'w', 'kb');
  const selected = selectFinalDParent(state.board, chainId, parents);
  return selected.ok ? [selected.finalD.id] : parents;
}

function latestReviewEvent(state: ContractActionState, chainId: string, reviewTaskId: string): KanbanEvent | undefined {
  return state.board.events.filter(event => event.chainId === chainId && event.taskId === reviewTaskId
    && (event.kind === 'review/passed' || event.kind === 'review/failed'
      || event.kind === 'review/gave-up' || event.kind === 'review/waived')).at(-1);
}

function reviewReasonKind(state: ContractActionState, chainId: string, reviewTaskId: string, role: 'pt' | 'dt'): ReviewReasonKind | null {
  const expectedTarget = role === 'pt' ? 'plan' : 'delivery';
  const bound = boundContractReviewOf(state.board.events, chainId, reviewTaskId);
  return bound?.record.target.kind === expectedTarget ? bound.record.reasonKind : null;
}

function phaseAfter(phase: VPhase): VPhase {
  const index = R20_PHASE_ORDER.indexOf(phase);
  return R20_PHASE_ORDER[Math.min(index + 1, R20_PHASE_ORDER.length - 1)]!;
}

/**
 * Report why W3 may not be created yet.
 *
 * A chain without mandatory human scenarios is admitted by the approved
 * contract alone. A chain with scenarios needs a recorded acceptance that
 * still applies to the current candidate.
 */
function humanAcceptanceGate(state: ContractActionState, chainId: string): string | null {
  const index = state.board.acceptances;
  const candidate = index?.candidates.get(chainId);
  // The gate is driven by the approved contract, not by whether a candidate
  // has already been opened. A contract with mandatory human work blocks W3
  // even before the candidate exists.
  if (!contractHumanAcceptanceScenariosOf(state, chainId).length) return null;
  if (!candidate) return 'awaiting-human-acceptance';
  const acceptance = index?.acceptances.get(chainId);
  if (!acceptance) return 'awaiting-human-acceptance';
  if (!acceptanceAppliesTo(acceptance, candidate)) return 'human-acceptance-candidate-changed';
  return null;
}

/** The approved mandatory targets that no automated verification covers. */
function contractHumanAcceptanceScenariosOf(
  state: ContractActionState,
  chainId: string,
): readonly { ref: string; expected: string }[] {
  const chain = state.board.chains.get(chainId);
  if (!chain || isHistoricalChain(chain)) return [];
  const active = state.board.contracts?.active.get(chainId);
  if (!active || !active.planRef) return [];
  const policy = state.board.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  const plan = state.board.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
  if (!policy || !plan) return [];
  return humanAcceptanceScenariosOf({ policy, plan });
}

function decisionOf(state: ContractActionState, chainId: string): { task: Task; needed: boolean } | null {
  const task = latestTask(state, chainId, 'p', 'openspec');
  if (!task || task.status !== 'done') return null;
  const decision = state.board.handoffs.get(task.id)?.metadata['pt_decision'];
  if (!isRecord(decision) || typeof decision['needed'] !== 'boolean') return null;
  return { task, needed: decision['needed'] };
}

function taskOpen(task: Task): boolean {
  return task.status === 'triage' || task.status === 'todo' || task.status === 'ready'
    || task.status === 'running' || task.status === 'blocked' || task.status === 'interrupted';
}

function acceptedCurrentPlan(state: ContractActionState, reviewer: Task, record: ContractReviewRecord): boolean {
  const contracts = state.board.contracts;
  const active = contracts?.active.get(reviewer.chainId);
  const projected = contracts?.reviews.get(reviewer.id);
  const producer = latestTask(state, reviewer.chainId, 'p', 'openspec');
  return reviewer.status === 'done' && producer?.status === 'done'
    && reviewer.parents.length === 1 && reviewer.parents[0] === producer.id
    && record.target.kind === 'plan' && record.target.taskId === producer.id
    && record.reasonKind === 'accepted' && !!projected && canonicalDigest(projected) === canonicalDigest(record)
    && !!active?.planRef && canonicalDigest(active.policyRef) === canonicalDigest(record.target.policyRef)
    && canonicalDigest(active.planRef) === canonicalDigest(record.target.planRef);
}

function failedReviewAction(
  state: ContractActionState,
  chainId: string,
  phase: 'pt' | 'dt',
  task: Task,
  event: KanbanEvent,
  cursor: string,
): ContractAction {
  const role = phase;
  const reasonKind = reviewReasonKind(state, chainId, task.id, phase);
  if (reasonKind === null) {
    return { kind: 'coordinate', phase, reason: 'review-reason-kind-unavailable', cursor };
  }
  const expectedReasons = failureReasonKinds(role);
  if (!expectedReasons.includes(reasonKind)) {
    return { kind: 'coordinate', phase, reason: `review-${reasonKind}`, cursor };
  }
  const linkedRework = [...state.board.tasks.values()].find(candidate => candidate.chainId === chainId
    && candidate.reworkReviewTaskId === task.id);
  if (linkedRework) {
    const followup = [...state.board.tasks.values()].find(candidate => candidate.chainId === chainId
      && candidate.assignee === role && candidate.mode === task.mode && candidate.parents.includes(linkedRework.id));
    return { kind: 'wait', taskId: followup?.id ?? linkedRework.id, reason: 'rework-cycle-already-recorded', cursor };
  }
  if (countReviewReworks(state.board.events, chainId, role) > MAX_CONTRACT_REVIEW_REWORKS) {
    return { kind: 'coordinate', phase, reason: 'review-rework-limit-reached', cursor };
  }
  // The reason event stores only a result artifact ref. Without materializing its validated ReviewResult,
  // V cannot safely assemble the unresolved issue list required by an atomic rework cycle.
  return { kind: 'coordinate', phase, reason: event.taskId === task.id ? 'review-result-materialization-required' : 'review-event-mismatch', cursor };
}

/** Computes at most one v2 action from projected same-chain events and the persisted phase cursor. */
export function nextContractAction(state: ContractActionState, chainId: string): ContractAction {
  const phase = state.cursor.phase;
  const baseCursor = actionCursor(state, chainId, phase);
  const chain = state.board.chains.get(chainId);
  if (!chain || state.cursor.chainId !== chainId) return { kind: 'coordinate', phase, reason: 'chain-or-cursor-mismatch', cursor: baseCursor };
  if (isHistoricalChain(chain)) return { kind: 'coordinate', phase, reason: 'execution-contract-v2-required', cursor: baseCursor };
  if (chain.status !== 'executing') return { kind: 'coordinate', phase, reason: 'chain-not-executing', cursor: baseCursor };
  if (phase === 'summary') return { kind: 'coordinate', phase, reason: 'summary-has-no-task', cursor: baseCursor };

  const expect = R20_PHASE_EXPECT[phase];
  if (!expect) return { kind: 'coordinate', phase, reason: 'phase-has-no-task', cursor: baseCursor };
  const make = (parents: readonly string[]): ContractAction => ({
    kind: 'create', phase, assignee: expect.assignee, mode: expect.mode,
    parentIds: parents, cursor: actionCursor(state, chainId, phase, parents),
  });
  const coordinate = (reason: string, nextPhase?: VPhase): ContractAction => ({
    kind: 'coordinate', phase, ...(nextPhase === undefined ? {} : { nextPhase }), reason, cursor: baseCursor,
  });
  const wait = (task: Task | undefined, reason: string): ContractAction => ({
    kind: 'wait', taskId: task?.id ?? null, reason, cursor: baseCursor,
  });

  if (phase === 'p') {
    const p = latestTask(state, chainId, 'p', 'openspec');
    if (!p) return make([]);
    if (taskOpen(p)) return wait(p, 'current-phase-task-open');
    if (p.status === 'failed') return coordinate('current-phase-task-failed');
    const decision = decisionOf(state, chainId);
    if (!decision) return coordinate('pt-decision-unavailable');
    return coordinate('phase-complete', decision.needed ? 'pt' : 'w2');
  }

  if (phase === 'pt') {
    const decision = decisionOf(state, chainId);
    if (!decision) {
      const p = latestTask(state, chainId, 'p', 'openspec');
      return p && taskOpen(p) ? wait(p, 'p-delivery-required') : coordinate('pt-decision-unavailable');
    }
    if (!decision.needed) return coordinate('pt-not-required', 'w2');
  }

  if (phase === 'w2' || phase === 'd' || phase === 'dt' || phase === 'w3') {
    const decision = decisionOf(state, chainId);
    if (!decision) {
      const p = latestTask(state, chainId, 'p', 'openspec');
      return p && taskOpen(p) ? wait(p, 'p-delivery-required') : coordinate('pt-decision-unavailable');
    }
    if (phase === 'w2' && decision.needed) {
      const pt = latestReviewTask(state, chainId, 'pt', 'review-plan');
      const bound = pt && boundContractReviewOf(state.board.events, chainId, pt.id);
      if (!pt || bound?.terminalKind !== 'review/passed' || !acceptedCurrentPlan(state, pt, bound.record)) {
        return wait(pt, 'pt-approval-required');
      }
    }
    if (phase === 'w2' && !decision.needed
      && [...state.board.tasks.values()].some(task => task.chainId === chainId && task.assignee === 'pt' && task.mode === 'review-plan')) {
      return coordinate('pt-decision-conflicts-with-existing-review');
    }
    if (phase === 'd' || phase === 'dt' || phase === 'w3') {
      const w2 = latestTask(state, chainId, 'w', 'kb', [decision.task.id]);
      if (!w2 || taskOpen(w2)) return wait(w2, 'w2-delivery-required');
      if (w2.status === 'failed') return coordinate('w2-task-failed');
    }
    if (phase === 'dt' || phase === 'w3') {
      const w2 = latestTask(state, chainId, 'w', 'kb', [decision.task.id]);
      const d = w2 ? latestTask(state, chainId, 'd', 'execute', [w2.id]) : undefined;
      if (!d || taskOpen(d)) return wait(d, 'd-delivery-required');
      if (d.status === 'failed') return coordinate('d-task-failed');
    }
    if (phase === 'w3') {
      const dt = latestReviewTask(state, chainId, 'dt', 'review-impl');
      const accepted = dt ? boundContractReviewOf(state.board.events, chainId, dt.id, false) : null;
      if (!accepted || accepted.record.reasonKind !== 'accepted'
        || accepted.record.target.kind !== 'delivery') {
        return wait(dt, 'dt-approval-required');
      }
      // A chain with mandatory human acceptance scenarios waits for the human
      // before W3 is created. A recorded acceptance that no longer applies to
      // the current candidate is not a pass either.
      const acceptanceGate = humanAcceptanceGate(state, chainId);
      if (acceptanceGate) return coordinate(acceptanceGate);
    }
  }

  if (phase === 'pt' || phase === 'dt') {
    const current = latestReviewTask(state, chainId, expect.assignee, expect.mode);
    if (current && taskOpen(current)) return wait(current, 'current-review-open');
    if (current?.status === 'failed') return coordinate('current-review-task-failed');
    if (current) {
      const bound = boundContractReviewOf(state.board.events, chainId, current.id, phase !== 'dt');
      if (bound?.terminalKind === 'review/passed' && bound.record.reasonKind === 'accepted') {
        if (phase === 'pt' && !acceptedCurrentPlan(state, current, bound.record)) {
          return coordinate('plan-adoption-required');
        }
        return coordinate('review-accepted', phaseAfter(phase));
      }
      const event = latestReviewEvent(state, chainId, current.id);
      if (event?.kind === 'review/failed') return failedReviewAction(state, chainId, phase, current, event, baseCursor);
      if (event?.kind === 'review/gave-up' || event?.kind === 'review/waived') return coordinate('review-requires-human-decision');
      return coordinate('review-result-unavailable');
    }
    const parents = resolveTaskParents(state.board.tasks.values(), chainId, expect.assignee, expect.mode);
    return make(parents);
  }

  // W2 publishes the current P delivery, not every completed P in its rework lineage.
  const parents = phase === 'w2'
    ? [decisionOf(state, chainId)!.task.id]
    : phase === 'w3'
      ? w3DeliveryParents(state, chainId)
      : resolveTaskParents(state.board.tasks.values(), chainId, expect.assignee, expect.mode);
  const current = latestTask(state, chainId, expect.assignee, expect.mode, parents);
  if (current && taskOpen(current)) return wait(current, 'current-phase-task-open');
  if (current?.status === 'failed') return coordinate('current-phase-task-failed');
  if (current) return coordinate('phase-complete', phaseAfter(phase));
  return make(parents);
}

/** Stage intent for the v2 contract: one short line per stage, no second copy of the role rules. */
export const PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>> = {
  p: '## P 阶段任务\n按本轮 P 角色合同形成计划与风险判定。',
  pt: '## PT 阶段任务\n按本轮 PT 角色合同评审当前计划。',
  w2: '## W2 阶段任务\n按本轮 W 角色合同发布当前计划。',
  // 目标仓库、分支与 greenfield 事实由系统按已批准绑定注入 D 卡正文；阶段意图不再
  // 要求模型手写 GREENFIELD=1（那会是没有批准背书的自报事实）。
  d: '## D 阶段任务\n按本轮 D 角色合同实施当前生效计划并交付。',
  dt: '## DT 阶段任务\n按本轮 DT 角色合同评审当前实现。',
  w3: '## W3 阶段任务\n按本轮 W 角色合同归档当前交付。',
};

/** V2 stage intent is the only dispatchable instruction layer. */
export function buildPhaseInstruction(phase: VPhase): string {
  return PHASE_INSTRUCTIONS[phase] ?? '';
}

/** 提取 P 交接里 pt_decision 的 reason（PT 阶段注入 V context，供 PT 卡 body 引用评审理由）。 */
export function extractPtReason(state: BoardState, chainId: string): string {
  const contracts = state.contracts;
  const active = contracts?.active.get(chainId);
  if (!contracts || !active) return '';
  const currentProposals = [...contracts.planProposals.values()].filter((proposal) => proposal.chainId === chainId);
  const proposal = currentProposals.at(-1);
  if (!proposal || currentProposals.filter((candidate) => candidate.producerTaskId === proposal.producerTaskId).length !== 1) return '';
  const producer = state.tasks.get(proposal.producerTaskId);
  if (!producer || producer.chainId !== chainId || producer.assignee !== 'p' || producer.mode !== 'openspec'
    || producer.status !== 'done') return '';
  const trustedPlan = contracts.plans.get(`${proposal.plan.ref.id}:${proposal.plan.ref.revision}`);
  const policy = contracts.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
  if (!trustedPlan || !policy
    || canonicalDigest(trustedPlan.ref) !== canonicalDigest(proposal.plan.ref)
    || canonicalDigest(trustedPlan.body) !== canonicalDigest(proposal.plan.body)
    || canonicalDigest(proposal.plan.body.policyRef) !== canonicalDigest(active.policyRef)) return '';
  const metadata = state.handoffs.get(producer.id)?.metadata;
  const rawRisk = metadata?.['pt_risk'];
  if (!rawRisk || typeof rawRisk !== 'object' || Array.isArray(rawRisk)) return '';
  const risk = rawRisk as Record<string, unknown>;
  if (risk['policyRef'] === undefined || risk['planRef'] === undefined
    || canonicalDigest(risk['policyRef']) !== canonicalDigest(active.policyRef)
    || canonicalDigest(risk['planRef']) !== canonicalDigest(proposal.plan.ref)) return '';
  const evaluated = evaluatePtRisk({ ...risk, policyRef: active.policyRef, planRef: proposal.plan.ref } as never);
  return evaluated.ok && evaluated.value.needed ? evaluated.value.reason : '';
}

/** 评审 issues 统一格式化：保留定位、依据、问题/建议、refs、对账状态与证据指针。 */
export function formatIssues(issues: ReviewEvidence['issues']): string {
  return issues.map((i) => {
    const problem = i.problem || i.detail;
    const suggestion = i.suggestion || i.fix;
    const fields = [
      i.location ? `location: ${i.location}` : '',
      i.basis ? `basis: ${i.basis}` : '',
      problem ? `problem: ${problem}` : '',
      i.problem && i.detail && i.problem !== i.detail ? `detail: ${i.detail}` : '',
      suggestion ? `suggestion: ${suggestion}` : '',
      i.suggestion && i.fix && i.suggestion !== i.fix ? `fix: ${i.fix}` : '',
      i.refs?.length ? `refs: ${i.refs.join(', ')}` : '',
      typeof i.resolved === 'boolean' ? `resolved=${i.resolved}` : '',
      typeof i.legacy === 'boolean' ? `legacy=${i.legacy}` : '',
      i.evidence ? `evidence=${JSON.stringify(i.evidence)}` : '',
    ].filter(Boolean);
    return `- [${i.severity ?? 'info'}] ${i.title ?? ''}${fields.length ? ' — ' + fields.join('; ') : ''}`;
  }).join('\n');
}

/** 最近一次 PT review/passed 的 issues（pass 时即非阻塞建议留档）。 */
export function extractPtPassSuggestions(state: BoardState, chainId: string): ReviewEvidence['issues'] {
  const passed = [...state.events]
    .filter((e) => e.kind === 'review/passed' && e.chainId === chainId
      && e.taskId === e.payload['reviewTaskId'] && e.author === 'system')
    .map((e) => ({ e, rt: state.tasks.get(String(e.payload['reviewTaskId'] ?? '')) }))
    .filter(({ rt }) => !!rt && rt.chainId === chainId && rt.assignee === 'pt' && rt.mode === 'review-plan')
    .at(-1);
  if (!passed?.rt) return [];
  const bound = boundContractReviewOf(state.events, chainId, passed.rt.id);
  if (!bound || bound.terminalKind !== 'review/passed' || bound.record.reasonKind !== 'accepted'
    || bound.record.target.kind !== 'plan' || bound.record.result.mediaType !== 'application/json') return [];
  const active = state.contracts?.active.get(chainId);
  if (!active?.planRef || canonicalDigest(active.planRef) !== canonicalDigest(bound.record.target.planRef)
    || canonicalDigest(active.policyRef) !== canonicalDigest(bound.record.target.policyRef)) return [];
  // The completion handoff is only a content-addressed copy; the recorded
  // artifact ref and accepted contract review remain authoritative.
  const candidate = state.handoffs.get(passed.rt.id)?.metadata['review_evidence'];
  try {
    if (canonicalDigest(candidate) !== bound.record.result.sha256) return [];
  } catch {
    return [];
  }
  const validated = validatePlanReviewResult(candidate, bound.record.target);
  return validated.ok && validated.value.verdict === 'pass'
    ? validated.value.issues.filter(issue => !issue.resolved) : [];
}

/** 仅评审卡：archived 且从未处理过 verdict = 作废（void）。human 归档评审卡即作废，编排器视其不存在。
 *  非评审卡（p/d/w…）一律返回 false——避免误判"该阶段无卡"而重复建卡。 */
const REVIEW_MODES: ReadonlyArray<string> = ['review-plan', 'review-impl'];
export function isVoidReview(task: Task, events: ReadonlyArray<{ taskId: string | null; kind: string }>): boolean {
  if (task.status !== 'archived') return false;
  if (!REVIEW_MODES.includes(task.mode)) return false; // 非评审卡不判 void
  return !events.some(
    (e) => e.taskId === task.id && (e.kind === 'review/passed' || e.kind === 'review/failed' || e.kind === 'review/gave-up'),
  );
}
