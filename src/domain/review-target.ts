// src/domain/review-target.ts
import type { BoardState, Role, Task, TaskMode } from './types.js';
import type { ArtifactRef, ContractReviewRecord, Ref, ReviewTarget } from './execution-contract.js';

export type DeliveryReviewTarget = Extract<ReviewTarget, { kind: 'delivery' }>;
export type PlanReviewTarget = Extract<ReviewTarget, { kind: 'plan' }>;

const DELIVERY_TARGET_KEYS = ['kind', 'taskId', 'policyRef', 'planRef', 'codeDigest'];
const PLAN_TARGET_KEYS = ['kind', 'taskId', 'policyRef', 'planRef'];
const REF_KEYS = ['id', 'revision', 'digest'];
const ARTIFACT_REF_KEYS = ['path', 'sha256', 'mediaType', 'complete'];
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const COMMIT_DIGEST_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  return keys.length === expectedKeys.length
    && keys.every(key => typeof key === 'string' && expectedKeys.includes(key));
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim();
}

function isRef(value: unknown): value is Ref {
  if (!isPlainRecord(value) || !hasExactKeys(value, REF_KEYS)) return false;
  return isNonBlankString(value['id'])
    && typeof value['revision'] === 'number'
    && Number.isSafeInteger(value['revision'])
    && value['revision'] > 0
    && typeof value['digest'] === 'string'
    && SHA256_PATTERN.test(value['digest']);
}

function isArtifactRef(value: unknown): value is ArtifactRef {
  return isPlainRecord(value) && hasExactKeys(value, ARTIFACT_REF_KEYS)
    && isNonBlankString(value['path'])
    && typeof value['sha256'] === 'string' && SHA256_PATTERN.test(value['sha256'])
    && isNonBlankString(value['mediaType']) && value['complete'] === true;
}

/** Structural validation only; it does not establish that a producer created the code digest. */
export function validateDeliveryReviewTargetShape(candidate: unknown): string[] {
  if (!isPlainRecord(candidate) || !hasExactKeys(candidate, DELIVERY_TARGET_KEYS)) {
    return ['review_evidence.target must be an exact delivery target'];
  }
  if (candidate['kind'] !== 'delivery'
    || !isNonBlankString(candidate['taskId'])
    || !isRef(candidate['policyRef'])
    || !isRef(candidate['planRef'])
    || typeof candidate['codeDigest'] !== 'string'
    || !COMMIT_DIGEST_PATTERN.test(candidate['codeDigest'])) {
    return ['review_evidence.target has an invalid delivery binding'];
  }
  return [];
}

/** Structural validation only; proposal/adoption provenance belongs to projection and service. */
export function validatePlanReviewTargetShape(candidate: unknown): string[] {
  if (!isPlainRecord(candidate) || !hasExactKeys(candidate, PLAN_TARGET_KEYS)) {
    return ['review_evidence.target must be an exact plan target'];
  }
  if (candidate['kind'] !== 'plan'
    || !isNonBlankString(candidate['taskId'])
    || !isRef(candidate['policyRef'])
    || !isRef(candidate['planRef'])) {
    return ['review_evidence.target has an invalid plan binding'];
  }
  return [];
}

export function validatePlanReviewTarget(
  candidate: unknown,
  expected: PlanReviewTarget,
): string[] {
  const shapeErrors = validatePlanReviewTargetShape(candidate);
  if (shapeErrors.length > 0) return shapeErrors;
  const expectedErrors = validatePlanReviewTargetShape(expected);
  if (expectedErrors.length > 0) return ['current plan review target binding is invalid'];
  const actual = candidate as PlanReviewTarget;
  const sameRef = (left: Ref, right: Ref): boolean => left.id === right.id
    && left.revision === right.revision
    && left.digest === right.digest;
  if (actual.taskId !== expected.taskId
    || !sameRef(actual.policyRef, expected.policyRef)
    || !sameRef(actual.planRef, expected.planRef)) {
    return ['review_evidence.target does not match the current plan binding'];
  }
  return [];
}

/** Compares an already-derived current binding separately from ReviewResult validation. */
export function validateDeliveryReviewTarget(
  candidate: unknown,
  expected: DeliveryReviewTarget,
): string[] {
  const shapeErrors = validateDeliveryReviewTargetShape(candidate);
  if (shapeErrors.length > 0) return shapeErrors;
  const expectedErrors = validateDeliveryReviewTargetShape(expected);
  if (expectedErrors.length > 0) return ['current delivery review target binding is invalid'];

  const actual = candidate as DeliveryReviewTarget;
  const sameRef = (left: Ref, right: Ref): boolean => left.id === right.id
    && left.revision === right.revision
    && left.digest === right.digest;
  if (actual.taskId !== expected.taskId
    || !sameRef(actual.policyRef, expected.policyRef)
    || !sameRef(actual.planRef, expected.planRef)
    || actual.codeDigest !== expected.codeDigest) {
    return ['review_evidence.target does not match the current delivery binding'];
  }
  return [];
}

/** 评审目标推导（PT/DT 共用，2026-09-15 由 v-orchestrator 内联逻辑下沉）：
 *  - currentTarget = 该评审卡实际评审的任务（复审卡经 reworkOfTaskId 指向返工卡；首评回退 parents[0] → 阶段源任务）；
 *  - root = 沿 reworkOfTaskId 链到顶（原任务），reviewStatus 落点。
 *  返回 null = 无法推导（调用方按原语义处理，如 gave-up）。
 *  编排层与恢复 service 共用同一份推导，消除双份逻辑漂移。 */
export function resolveReviewTarget(
  state: BoardState,
  reviewTask: Task,
  chainId: string,
): { currentTarget: Task; root: Task } | null {
  const role: Role = reviewTask.assignee === 'dt' ? 'dt' : 'pt';
  const srcAssignee: Role = role === 'pt' ? 'p' : 'd';
  const srcMode: TaskMode = role === 'pt' ? 'openspec' : 'execute';
  let currentTarget = reviewTask.reworkOfTaskId
    ? state.tasks.get(reviewTask.reworkOfTaskId)
    : reviewTask.parents[0]
      ? state.tasks.get(reviewTask.parents[0])
      : undefined;
  if (!currentTarget) {
    currentTarget = [...state.tasks.values()].find(
      (t) => t.chainId === chainId && t.assignee === srcAssignee && t.mode === srcMode && t.status === 'done',
    );
  }
  if (!currentTarget) return null;
  let root = currentTarget;
  while (root.reworkOfTaskId && state.tasks.get(root.reworkOfTaskId)) root = state.tasks.get(root.reworkOfTaskId)!;
  return { currentTarget, root };
}

function deliveryLineage(state: BoardState, delivery: Task, chainId: string): Task[] | null {
  const lineage: Task[] = [];
  const visited = new Set<string>();
  let current: Task | undefined = delivery;
  while (current) {
    if (current.chainId !== chainId || current.assignee !== 'd' || current.mode !== 'execute' || visited.has(current.id)) return null;
    visited.add(current.id);
    lineage.push(current);
    if (!current.reworkOfTaskId) return lineage;
    current = state.tasks.get(current.reworkOfTaskId);
  }
  return null;
}

function dtDeliveryTarget(state: BoardState, reviewTask: Task, chainId: string): { currentTarget: Task; lineage: Task[] } | null {
  if (reviewTask.chainId !== chainId || reviewTask.assignee !== 'dt' || reviewTask.mode !== 'review-impl') return null;
  const targetId = reviewTask.reworkOfTaskId
    ?? (reviewTask.parents.length === 1 ? reviewTask.parents[0] : null);
  if (!targetId) return null;
  const currentTarget = state.tasks.get(targetId);
  if (!currentTarget || currentTarget.status !== 'done') return null;
  const lineage = deliveryLineage(state, currentTarget, chainId);
  return lineage ? { currentTarget, lineage } : null;
}

function isAcceptedContractReview(value: unknown): value is ContractReviewRecord {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['reviewTaskId', 'target', 'result', 'reasonKind'])
    || !isNonBlankString(value['reviewTaskId']) || value['reasonKind'] !== 'accepted'
    || !isArtifactRef(value['result']) || validateDeliveryReviewTargetShape(value['target']).length > 0) return false;
  return true;
}

function hasCompletedDExecutionBefore(state: BoardState, chainId: string, eventIndex: number): boolean {
  return state.events.slice(0, eventIndex).some(event => {
    if (event.chainId !== chainId || event.kind !== 'task/completed' || !event.taskId) return false;
    const completed = state.tasks.get(event.taskId);
    return completed?.chainId === chainId && completed.assignee === 'd' && completed.mode === 'execute'
      && (completed.status === 'done' || completed.status === 'archived');
  });
}

/** Identifies v2 W3 from parent edges, publication state, or persisted task phase order. */
export type WPublicationPhase = 'w1' | 'w2' | 'w3' | 'unknown';

/**
 * The single W publication phase decision. It uses the persisted task mode and
 * the authoritative parent identities bound when the card was created. History
 * (later D completions or later children) cannot change an existing card's phase.
 */
export function wPublicationPhase(state: BoardState, task: Task): WPublicationPhase {
  if (task.assignee !== 'w') return 'unknown';
  if (task.mode === 'file') return 'w1';
  if (task.mode !== 'kb') return 'unknown';
  if (state.chains.get(task.chainId)?.executionContractVersion !== 2) return 'unknown';
  const publicationPhase = state.contracts?.publications?.get(task.id)?.phase;
  if (publicationPhase === 'w2' || publicationPhase === 'w3') return publicationPhase;
  const parents = task.parents.map(parentId => state.tasks.get(parentId));
  const createdIndex = state.events.findIndex(event => event.chainId === task.chainId
    && event.kind === 'task/created' && event.taskId === task.id);
  const historyW3 = createdIndex >= 0 && hasCompletedDExecutionBefore(state, task.chainId, createdIndex);
  if (task.parents.length > 0) {
    if (parents.some(parent => !parent)) return historyW3 ? 'w3' : 'unknown';
    const planParents = parents.filter(parent => parent?.assignee === 'p' && parent.mode === 'openspec');
    const deliveryParents = parents.filter(parent => parent?.assignee === 'd' && parent.mode === 'execute');
    const dtParents = parents.filter(parent => parent?.assignee === 'dt' && parent.mode === 'review-impl');
    if (planParents.length === 1 && deliveryParents.length === 0 && dtParents.length === 0 && parents.length === 1) {
      // The card is bound to one P delivery: it publishes the plan, whatever
      // else happened in the chain earlier. Only a card whose parents cannot
      // decide falls back to the creation-order history.
      return 'w2';
    }
    if (deliveryParents.length === 1 && dtParents.length <= 1 && parents.length === 1 + dtParents.length) return 'w3';
    if (deliveryParents.length > 1 || (deliveryParents.length === 1 && dtParents.length > 1)) return 'w3';
    if (dtParents.length > 0 && planParents.length === 0) return 'w3';
    return historyW3 ? 'w3' : 'unknown';
  }
  // Incomplete projections without parent edges fall back to the creation-order boundary.
  if (createdIndex >= 0) return historyW3 ? 'w3' : 'w2';
  const completedIndex = state.events.findIndex(event => event.chainId === task.chainId
    && event.kind === 'task/completed' && event.taskId === task.id);
  if (completedIndex >= 0) return hasCompletedDExecutionBefore(state, task.chainId, completedIndex) ? 'w3' : 'w2';
  return 'unknown';
}

export function isV2W3Task(state: BoardState, task: Task): boolean {
  return wPublicationPhase(state, task) === 'w3';
}

/**
 * A W card that has to be audited as a W3 attempt.
 *
 * The phase identity answers what a card is. The audit answers whether a
 * broken W3 is still reported: a card whose parents name a delivery or a
 * review, or that was created after a delivery, is a W3 attempt even when
 * its own parents cannot resolve the phase. Reporting it keeps a missing
 * final D visible instead of silently downgrading the card.
 */
export function isV2W3Candidate(state: BoardState, task: Task): boolean {
  if (isV2W3Task(state, task)) return true;
  if (task.assignee !== 'w' || task.mode !== 'kb') return false;
  if (state.chains.get(task.chainId)?.executionContractVersion !== 2) return false;
  const parents = task.parents.map(parentId => state.tasks.get(parentId));
  if (parents.some(parent => parent
    && (parent.assignee === 'd' || parent.assignee === 'dt'))) return true;
  const createdIndex = state.events.findIndex(event => event.chainId === task.chainId
    && event.kind === 'task/created' && event.taskId === task.id);
  return createdIndex >= 0 && hasCompletedDExecutionBefore(state, task.chainId, createdIndex);
}

/**
 * The accepted ReviewResult artifact could not be independently read.
 *
 * This is a real condition, not a placeholder: it is reported only when the
 * caller could not establish that the accepted artifact is readable through a
 * trusted artifact reader.
 */
export const W3_ARTIFACT_UNREADABLE_BLOCKER =
  'W3 publication blocked: the accepted ReviewResult artifact cannot be independently read without the safe T03 artifact store';

/**
 * How a caller established the readability of the accepted ReviewResult artifact.
 *
 * - 'verified': the artifact was independently read and matched its digest.
 * - 'unreadable': the artifact could not be independently read.
 * - 'enforced-by-caller': the caller enforces the condition itself before it
 *   can succeed, so the condition is not an additional blocker here.
 * - 'unknown': no verdict is available, so the condition fails closed.
 */
export type ArtifactReadabilityVerdict = 'verified' | 'unreadable' | 'enforced-by-caller' | 'unknown';

/**
 * Structural W3 publication blockers: every condition that can be decided from
 * persisted state alone.
 *
 * The accepted ReviewResult artifact readability is deliberately not part of
 * this list — it needs a trusted artifact reader, which only some callers
 * have. See contractW3PublicationBlockers.
 */
export function contractW3StructuralBlockers(state: BoardState, w3TaskId: string): string[] {
  const task = state.tasks.get(w3TaskId);
  if (!task || !isV2W3Candidate(state, task)) return [];
  const parentTasks = task.parents
    .map(parentId => state.tasks.get(parentId))
    .filter((parent): parent is Task => !!parent);
  const dParents = parentTasks.filter(parent => parent.assignee === 'd');
  if (dParents.length === 0) return ['W3 publication blocked: exactly one same-chain completed final D parent is required; accepted contract D/DT review cannot be resolved'];
  if (dParents.length !== 1) return ['W3 publication blocked: final D relationship is ambiguous'];
  const finalD = dParents[0]!;
  if (finalD.chainId !== task.chainId) return ['W3 publication blocked: final D parent belongs to a different chain'];
  if (finalD.mode !== 'execute' || finalD.status !== 'done') {
    return ['W3 publication blocked: final D delivery is not a completed execute task'];
  }
  const finalLineage = deliveryLineage(state, finalD, task.chainId);
  if (!finalLineage) return ['W3 publication blocked: final D rework ancestry is missing, ambiguous, or unreadable'];
  const reviews = state.contracts?.reviews;
  if (!(reviews instanceof Map)) return ['W3 publication blocked: accepted contract review state is missing or unreadable'];

  const lineageIds = new Set(finalLineage.map(delivery => delivery.id));
  const matching: ContractReviewRecord[] = [];
  let stale = false;
  let wrongChain = false;
  let unreadable = false;
  let incomplete = false;
  for (const [key, value] of reviews) {
    const candidate = isPlainRecord(value) ? value : null;
    const reviewTaskId = candidate && isNonBlankString(candidate['reviewTaskId'])
      ? candidate['reviewTaskId'] : typeof key === 'string' ? key : null;
    const reviewTask = reviewTaskId ? state.tasks.get(reviewTaskId) : undefined;
    const target = candidate && isPlainRecord(candidate['target']) ? candidate['target'] : null;
    const targetId = target?.['kind'] === 'delivery' && isNonBlankString(target['taskId']) ? target['taskId'] : null;
    const resolved = reviewTask ? dtDeliveryTarget(state, reviewTask, task.chainId) : null;
    const sameLineage = !!resolved && resolved.lineage.at(-1)?.id === finalLineage.at(-1)?.id;
    if (!sameLineage && (!targetId || !lineageIds.has(targetId))) continue;
    if (candidate?.['reasonKind'] !== 'accepted') continue;
    if (!isAcceptedContractReview(value) || typeof key !== 'string' || key !== value.reviewTaskId || !reviewTask) {
      unreadable = true;
      continue;
    }
    if (reviewTask.chainId !== task.chainId) {
      wrongChain = true;
      continue;
    }
    if (reviewTask.assignee !== 'dt' || reviewTask.mode !== 'review-impl') {
      unreadable = true;
      continue;
    }
    if (reviewTask.status !== 'done') {
      incomplete = true;
      continue;
    }
    if (!resolved || resolved.currentTarget.id !== finalD.id || value.target.taskId !== finalD.id
      || resolved.lineage.at(-1)?.id !== finalLineage.at(-1)?.id) {
      stale = true;
      continue;
    }
    matching.push(value);
  }
  if (wrongChain) return ['W3 publication blocked: accepted DT review belongs to a different chain'];
  if (matching.length > 1) return ['W3 publication blocked: accepted DT review is ambiguous; multiple records match the final D'];
  if (unreadable) return ['W3 publication blocked: accepted D/DT review record or artifact reference is unreadable'];
  if (incomplete) return ['W3 publication blocked: accepted DT review task is not complete'];
  if (matching.length === 0 && stale) return ['W3 publication blocked: accepted DT review is stale and does not match the final D'];
  if (matching.length === 0) {
    return ['W3 publication blocked: an accepted contract D/DT review record is required; legacy review/passed is insufficient'];
  }
  return [];
}

/**
 * Returns fail-closed W3 publication findings: the structural blockers plus the
 * accepted ReviewResult artifact readability condition.
 *
 * Callers that can read the artifact pass the verdict they established
 * ('verified' or 'unreadable'); callers that cannot leave it unset, and the
 * condition then fails closed.
 */
export function contractW3PublicationBlockers(
  state: BoardState,
  w3TaskId: string,
  artifactReadability: ArtifactReadabilityVerdict = 'unknown',
): string[] {
  const task = state.tasks.get(w3TaskId);
  if (!task || !isV2W3Candidate(state, task)) return [];
  const structural = contractW3StructuralBlockers(state, w3TaskId);
  if (structural.length > 0) return structural;
  if (artifactReadability === 'verified' || artifactReadability === 'enforced-by-caller') return [];
  return [W3_ARTIFACT_UNREADABLE_BLOCKER];
}
