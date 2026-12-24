import { isAbsolute } from 'node:path';
import { KanbanService } from '../domain/kanban-service.js';
import { canonicalDigest, type ApprovalReceipt } from '../domain/execution-contract.js';
import type { BoardState, Task } from '../domain/types.js';
import { matchesOcrBlockBinding, recheckOcrBlock } from './ocr-block-recheck.js';
import type {
  ContinueRuntimeInput, ContinueRuntimeResult, RuntimeBlockedDispositionControl, RuntimeBlockedDispositionInput,
  RuntimeBlockedDispositionQuiescence, RuntimeBlockedDispositionResult, RuntimeControlReceipt, RuntimeIdentity,
  RuntimePolicySnapshot, RuntimeStaleReclaimCondition, RuntimeEnvironmentContinuationCondition,
  RuntimeChecklistRecheckCondition, RuntimeReviewConclusionVoidCondition, RuntimeAuthorDispositionCondition,
  RuntimeBudgetWindowCondition, RuntimeTarget,
} from '../domain/runtime-execution.js';
import {
  canCheckEmptyOrchestrationRound, canCheckEmptyRound, hasTaskRuntimeHistory, runtimeBlockedDispositionActionDigest,
  runtimeAttemptKey, runtimeOrchestrationTargetIsCurrent, runtimeTargetKey, runtimeWaiverReleaseGate,
  validateRuntimeIdentity, validateRuntimeTarget, type RuntimeTargetOrchestration,
} from '../domain/runtime-execution.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import { emptyHostHistory, quiesceMissingRuntimeAgent, quiesceRuntimeAgent } from './runtime-host-quiescence.js';
import { latestRecordedCodeDigest } from '../domain/current-review-evidence.js';
import type { RuntimeUserInputProof } from './runtime-user-input.js';
import { readBlockedCompletionInput } from './blocked-completion-input.js';
import { methodRevisionBlockingIssues } from '../domain/review-result-validation.js';
import { pendingRevision, recoveryAdapter, revisionRequestBlockEvent } from '../domain/block-recovery.js';
import { resolveReviewTarget } from '../domain/review-target.js';
import type { Actor } from '../domain/permissions.js';
import type { KanbanEvent } from '../domain/types.js';
import { isPlainRecord as isRecord } from '../domain/runtime-execution.js';

const VERIFIED_RUNTIME_CONTROL = Symbol('verified-runtime-control');
type VerifiedRuntimeControl = RuntimeControlReceipt & {
  readonly [VERIFIED_RUNTIME_CONTROL]: true;
};
const VERIFIED_BLOCKED_DISPOSITION = Symbol('verified-blocked-disposition');
type VerifiedBlockedDisposition = RuntimeBlockedDispositionControl & {
  readonly [VERIFIED_BLOCKED_DISPOSITION]: true;
};

const verifiedControls = new WeakSet<object>();
const verifiedBlockedDispositions = new WeakSet<object>();
const services = new WeakMap<KanbanService, RuntimeControlService>();

function isVerifiedRuntimeControl(receipt: RuntimeControlReceipt): boolean {
  return typeof receipt === 'object' && receipt !== null && verifiedControls.has(receipt);
}

function isVerifiedRevisionApprovalControl(control: RuntimeBlockedDispositionControl, state: BoardState): boolean {
  const proof = control.revisionApproval;
  if (!proof || control.condition) return false;
  const request = [...(state.contracts?.revisionRequests.values() ?? [])]
    .find(value => value.candidate.id === proof.candidateId);
  const task = state.tasks.get(control.taskId);
  const chain = task && state.chains.get(task.chainId);
  const adopted = chain && state.runtime.adoptedChains.get(chain.id);
  const active = chain && state.contracts?.active.get(chain.id);
  const blockEvent = state.events.findLast(event => event.taskId === control.taskId && event.kind === 'task/blocked');
  const requestBlock = request && revisionRequestBlockEvent(state, proof.candidateId);
  const blockEpoch = blockEvent && blockEvent.payload['blockEpoch'] && typeof blockEvent.payload['blockEpoch'] === 'object'
    ? blockEvent.payload['blockEpoch'] as Record<string, unknown> : undefined;
  const epochIdentity = blockEpoch?.['identity'] === null ? null
    : blockEpoch?.['identity'] ? validateRuntimeIdentity(blockEpoch['identity']) : undefined;
  const target: RuntimeIdentity['target'] = { kind: 'task', chainId: task?.chainId ?? '', taskId: control.taskId };
  return !!request && !!task && !!chain && !!adopted && !!active
    && chain.executionContractVersion === 2 && adopted.blockedDispositionVersion === 1
    && task.status === 'blocked' && task.assignee === 'd' && task.mode === 'execute'
    && request.chainId === chain.id && request.taskId === task.id
    && request.candidate.requestingTaskId === task.id
    && request.candidate.ref.id === proof.candidateRef.id
    && request.candidate.ref.revision === proof.candidateRef.revision
    && request.candidate.ref.digest === proof.candidateRef.digest
    && proof.candidateId === request.candidate.id
    && proof.sourcePolicyRef.id === request.oldRefs.policyRef.id
    && proof.sourcePolicyRef.revision === request.oldRefs.policyRef.revision
    && proof.sourcePolicyRef.digest === request.oldRefs.policyRef.digest
    && proof.sourcePlanRef.id === request.oldRefs.planRef.id
    && proof.sourcePlanRef.revision === request.oldRefs.planRef.revision
    && proof.sourcePlanRef.digest === request.oldRefs.planRef.digest
    && proof.codeDigest === request.codeDigest
    && canonicalDigest(active) === canonicalDigest(request.oldRefs)
    && !!requestBlock && blockEvent?.seq === requestBlock.seq
    && blockEpoch?.['id'] === control.expectedBlockEpochId
    && control.blockEpochId === control.expectedBlockEpochId
    && (epochIdentity === null ? control.previousIdentity === null
      : !!epochIdentity && !!control.previousIdentity
        && canonicalDigest(epochIdentity) === canonicalDigest(control.previousIdentity))
    && control.requestId === `revision:${proof.candidateId}`
    && control.disposition === 'continue'
    && control.target.kind === 'task' && control.target.chainId === target.chainId
    && control.target.taskId === target.taskId
    && control.ownerSessionId === chain.ownerSessionId
    && control.peerId === chain.ownerSessionId
    && control.controlRef === `blocked-disposition:${control.requestId}`
    && control.actionDigest === runtimeBlockedDispositionActionDigest({
      requestId: control.requestId, target: control.target, blockEpochId: control.blockEpochId,
      disposition: control.disposition, reason: control.reason, peerId: control.peerId,
      revisionApproval: proof,
    });
}

function isVerifiedBlockedDispositionControl(control: RuntimeBlockedDispositionControl, state?: BoardState): boolean {
  if (typeof control !== 'object' || control === null || !verifiedBlockedDispositions.has(control)) return false;
  if (control.revisionApproval) return !state || isVerifiedRevisionApprovalControl(control, state);
  if (!state) return !!control.condition;
  if (!control.condition) return false;
  return control.condition.kind === 'ocr-preflight-available'
    ? matchesOcrBlockBinding(state, control.condition.binding)
    : true;
}

function replayContinueResult(
  input: ContinueRuntimeInput,
  prior: import('../domain/runtime-execution.js').RuntimeContinueReceipt | undefined,
  sourceKind: import('../domain/runtime-execution.js').RuntimeContinueReceipt['sourceKind'],
  controlRef: string,
): ContinueRuntimeResult | undefined {
  if (!prior?.roundId) return undefined;
  const note = input.continuationNote?.trim() ? input.continuationNote : '';
  if (runtimeTargetKey(prior.target) !== runtimeTargetKey(input.target)
    || prior.expectedInterruptionId !== input.expectedInterruptionId
    || prior.sourceKind !== sourceKind || prior.controlRef !== controlRef
    || (prior.continuationNote ?? '') !== note) {
    return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different continuation' };
  }
  return { ok: true, roundId: prior.roundId, delivery: 'already-active' };
}

type ContinueRuntimeFailure = Extract<ContinueRuntimeResult, { ok: false }>;

function continuationPreflight(service: KanbanService, target: RuntimeTarget): ContinueRuntimeFailure | undefined {
  const state = service.snapshotSync();
  const chain = state.chains.get(target.chainId);
  if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
  if (!state.runtime.adoptedChains.has(target.chainId)) {
    return { ok: false, code: 'historical-target', detail: 'historical chains are read-only under the V2 runtime protocol' };
  }
  if (chain.status === 'blocked') {
    return { ok: false, code: 'real-blocker', detail: 'the chain is blocked and requires its formal human disposition' };
  }
  if (chain.status !== 'executing') {
    return { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; runtime continuation is unavailable` };
  }
  if (target.kind === 'orchestration' && !runtimeOrchestrationTargetIsCurrent(state, target)) {
    return { ok: false, code: 'stale-interruption', detail: 'the requested orchestration stage is no longer current' };
  }
  if (target.kind === 'task') {
    const task = state.tasks.get(target.taskId);
    if (!task || task.chainId !== target.chainId) {
      return { ok: false, code: 'unavailable', detail: 'runtime task is unavailable' };
    }
    if (task.status === 'done' || task.status === 'archived') {
      return { ok: false, code: 'terminal-target', detail: `task is ${task.status}` };
    }
    if (task.status === 'blocked') {
      return { ok: false, code: 'real-blocker', detail: 'blocked tasks require a formal human disposition' };
    }
  }
  return undefined;
}

function roleContinuationPreflight(service: KanbanService, target: RuntimeTarget, sessionId: string): ContinueRuntimeFailure | undefined {
  if (target.kind !== 'task') {
    return { ok: false, code: 'permission-denied', detail: 'card-local continuation is task-scoped only' };
  }
  const state = service.snapshotSync();
  const task = state.tasks.get(target.taskId);
  if (!task || task.chainId !== target.chainId) {
    return { ok: false, code: 'unavailable', detail: 'runtime task is unavailable' };
  }
  if (task.sessionId !== sessionId && task.resumeSessionId !== sessionId) {
    return { ok: false, code: 'permission-denied', detail: 'card-local continuation requires the bound task session' };
  }
  return continuationPreflight(service, target);
}

export type RoleResumeCommandResult =
  | { ok: true; kind: 'continued' | 'unblocked'; roundId: string; delivery: 'dispatch' | 'adopt-live-input' | 'already-active' }
  | { ok: false; code: string; detail: string };

export type RevisionApprovalControlResult =
  | { ok: true; control: RuntimeBlockedDispositionControl }
  | { ok: false; code: 'unavailable' | 'stale-block' | 'activity-unknown' | 'permission-denied'; detail: string };

// Only this pre-quiescence failure proves that no host action was attempted.
// Keep the public error shape unchanged; callers compare the local reference.
export const inventoryUnavailable = Object.freeze({
  ok: false, code: 'activity-unknown', detail: 'Host Agent inventory is unavailable',
} as const);

/** Durable session storage surface used to prove an old incarnation is unrecoverable. */
export interface SessionStorageProbe {
  stat(id: unknown): Promise<{ header: { id: string; cwd?: string | null } } | undefined>;
}

export type RotateSessionResult =
  | { ok: true; sessionId: string; roundId: string; delivery: 'dispatch' | 'already-active' }
  | {
      ok: false;
      code: 'ambiguous-target' | 'permission-denied' | 'unavailable' | 'activity-unknown'
        | 'stale-interruption' | 'stale-session' | 'session-recoverable';
      detail: string;
    };

/** Verify one persisted runtime identity (or its proven absence) before another round. */
async function verifyHostQuiescence(
  kanban: KanbanService,
  task: Task,
  previousIdentity: RuntimeIdentity | null,
  host: RuntimeQuiescenceHost,
  reason: string,
): Promise<{ ok: true; quiescence: RuntimeBlockedDispositionQuiescence }
  | { ok: false; code: 'activity-unknown'; detail: string }> {
  if (previousIdentity) {
    try {
      const agentLive = !!host.agents.get(previousIdentity.sessionId);
      // A blocked card settles its attempt as a failure, so its Agent is
      // already gone. The persisted attempt proves the Agent was stopped by
      // the system rather than lost to an unknown host state.
      const settledFailure = !agentLive && kanban.isSettledFailureAttempt(previousIdentity);
      const quiesce = !agentLive ? quiesceMissingRuntimeAgent : quiesceRuntimeAgent;
      const evidence = await quiesce(previousIdentity.sessionId, host, {
        reason, identity: previousIdentity, ...(settledFailure ? { settledFailure: true } : {}),
      });
      return { ok: true, quiescence: { kind: 'host-agent', evidence } };
    } catch (error) {
      return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
    }
  }
  const state = kanban.snapshotSync();
  let empty = false;
  try { empty = !hasTaskRuntimeHistory(state, task) && await emptyHostHistory(task.sessionId, host); }
  catch (error) { return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) }; }
  if (!empty) {
    return { ok: false, code: 'activity-unknown', detail: 'absence of a current identity does not prove that this task never had Host activity' };
  }
  return { ok: true, quiescence: { kind: 'never-launched', sessionId: task.sessionId, attemptCount: 0, launchCount: 0 } };
}

/** Server-owned control entry points. Authority objects never cross a tool schema or HTTP body. */
export class RuntimeControlService {
  private readonly kanban: KanbanService;
  private readonly continuationFlights = new Map<string, { digest: string; promise: Promise<ContinueRuntimeResult> }>();
  private readonly roleResumeFlights = new Map<string, { digest: string; promise: Promise<RoleResumeCommandResult> }>();
  /** Optional session storage root; production uses the DSH default. */
  sessionsRoot?: string;
  /** Optional working directory hint used to locate the session storage bucket. */
  sessionCwdHint?: string;

  constructor(kanban: KanbanService) {
    this.kanban = kanban;
    kanban.setRuntimeControlVerifier(isVerifiedRuntimeControl);
    kanban.setRuntimeBlockedDispositionVerifier(isVerifiedBlockedDispositionControl);
  }

  /** Human board entry for the audited old-chain policy upgrade. */
  upgradePolicyFromBoard(input: {
    chainId: string;
    requestId: string;
    expectedPolicyDigest: string;
    expectedInterruptionId?: string;
    reason: string;
    policySnapshot: RuntimePolicySnapshot;
  }): Promise<RuntimePolicySnapshot> {
    return this.kanban.upgradeRuntimePolicy(input, 'human');
  }

  /**
   * Commit a human review waiver and release the phase gate it owns.
   *
   * The waiver disposes exactly one review lineage and never grants a new
   * quality window. When that phase still carries the rework-limit gate of
   * the waived lineage, the release needs the Host to prove the interrupted
   * attempt is stopped; only then does the service open the fresh round that
   * lets the next V turn bind a new attempt. A gate the waiver does not own
   * is left untouched.
   */
  async waiveReviewWithGateRelease(input: {
    reviewTaskId: string;
    targetTaskId: string;
    reason: string;
    actor: Actor;
  }, host?: RuntimeQuiescenceHost): Promise<KanbanEvent> {
    const state = this.kanban.snapshotSync();
    const reviewTask = state.tasks.get(input.reviewTaskId);
    if (!reviewTask) throw new Error('unknown review task: ' + input.reviewTaskId);
    const phase = reviewTask.assignee === 'pt' && reviewTask.mode === 'review-plan' ? 'pt'
      : reviewTask.assignee === 'dt' && reviewTask.mode === 'review-impl' ? 'dt'
        : null;
    const resolved = phase ? resolveReviewTarget(state, reviewTask, reviewTask.chainId) : null;
    const target: RuntimeTargetOrchestration | null = phase
      ? { kind: 'orchestration', chainId: reviewTask.chainId, phase }
      : null;
    const gate = target && resolved
      ? runtimeWaiverReleaseGate(state, target, phase!, resolved.root.id)
      : null;
    if (!gate) {
      // No gate of this lineage is active: the waiver itself is the whole
      // disposition and no runtime round may be opened.
      return this.kanban.waiveReview(input.reviewTaskId, input.targetTaskId, input.reason, input.actor);
    }
    if (!host) {
      throw new Error('waiver release is held fail-closed: the Host activity inventory is unavailable; '
        + 'retry the waiver once the Host inventory can be read');
    }
    const quiescence = await this.quiesceForContinuation(gate.target, gate.interruption.id, host);
    if (!quiescence.ok) {
      throw new Error('waiver release is held fail-closed: ' + quiescence.detail
        + '; stop the previous session of this phase on the board, then retry the waiver');
    }
    const chain = state.chains.get(reviewTask.chainId);
    if (!chain) throw new Error('unknown chain: ' + reviewTask.chainId);
    const requestId = `waiver:${reviewTask.chainId}:${input.reviewTaskId}`;
    const authority = Object.freeze({
      controlId: `waiver-release:${requestId}`,
      origin: 'board' as const,
      action: 'release-waived-gate' as const,
      ownerSessionId: chain.ownerSessionId,
      messageId: requestId,
      requestId,
      target: gate.target,
      expectedInterruptionId: gate.interruption.id,
      qualityScope: [] as string[],
      quiescence: quiescence.evidence,
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl;
    verifiedControls.add(authority);
    return this.kanban.waiveReview(input.reviewTaskId, input.targetTaskId, input.reason, input.actor, authority);
  }

  continueFromBoard(input: ContinueRuntimeInput, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult> {
    const requestId = typeof input?.requestId === 'string' ? input.requestId : '';
    if (!requestId) return this.continueFromBoardOnce(input, host);
    const digest = canonicalDigest({
      target: input.target,
      expectedInterruptionId: input.expectedInterruptionId,
      continuationNote: input.continuationNote ?? '',
    });
    return this.withContinuationFlight(`board:${requestId}`, digest, () => this.continueFromBoardOnce(input, host));
  }

  /**
   * Human-confirmed recovery of a card whose session incarnation is gone.
   *
   * The old session must be proven unrecoverable by durable storage (absent,
   * or bound to another cwd), the old Agent must not be live and its attempt
   * must be settled. Only then does the same card rotate to the next session
   * incarnation and open a fresh round. Card identity, parents and phase
   * receipts stay untouched; the old session id and receipts stay in history.
   */
  async rotateSessionFromBoard(input: {
    requestId: string;
    taskId: string;
    reason: string;
  }, host: RuntimeQuiescenceHost, sessionProbe?: SessionStorageProbe): Promise<RotateSessionResult> {
    return this.rotateSession(input, host, sessionProbe, 'human');
  }

  /**
   * Automatic recovery of a card whose stored session is proven gone.
   *
   * This is deliberately narrower than the board action: only a session-missing
   * interruption is eligible, the old session must be absent, no live Agent
   * may own it, and the old attempt must already be settled. Any uncertainty
   * stays with the board action instead of creating a second incarnation.
   */
  async rotateSessionFromAutoRecovery(input: {
    requestId: string;
    taskId: string;
    reason: string;
  }, host: RuntimeQuiescenceHost, sessionProbe?: SessionStorageProbe): Promise<RotateSessionResult> {
    const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!requestId.startsWith('auto:') || !reason.startsWith('auto-recovery:')) {
      return { ok: false, code: 'permission-denied', detail: 'automatic session rotation requires an auto request' };
    }
    const state = this.kanban.snapshotSync();
    const task = state.tasks.get(taskId);
    const chain = task ? state.chains.get(task.chainId) : undefined;
    if (!task || !chain) return { ok: false, code: 'unavailable', detail: 'session rotation task is unavailable' };
    const target: RuntimeTarget = { kind: 'task', chainId: task.chainId, taskId: task.id };
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    const interruption = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
    if (!interruption || interruption.code !== 'activity-unknown'
      || interruption.category !== 'session-protocol'
      || !interruption.detail.startsWith('session-missing:')) {
      return { ok: false, code: 'unavailable', detail: 'automatic session rotation requires a session-missing interruption' };
    }
    return this.rotateSession(input, host, sessionProbe, 'system');
  }

  private async rotateSession(input: {
    requestId: string;
    taskId: string;
    reason: string;
  }, host: RuntimeQuiescenceHost, sessionProbe: SessionStorageProbe | undefined, actor: 'human' | 'system'): Promise<RotateSessionResult> {
    const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!requestId || !taskId || !reason) {
      return { ok: false, code: 'ambiguous-target', detail: 'requestId, taskId and reason are required' };
    }
    const state = this.kanban.snapshotSync();
    const task = state.tasks.get(taskId);
    const chain = task ? state.chains.get(task.chainId) : undefined;
    if (!task || !chain) return { ok: false, code: 'unavailable', detail: 'session rotation task is unavailable' };
    if (!state.runtime.adoptedChains.has(task.chainId)) {
      return { ok: false, code: 'unavailable', detail: 'session rotation requires an adopted V2 task' };
    }
    if (chain.status !== 'executing') {
      return { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; session rotation is unavailable` };
    }
    const target: RuntimeTarget = { kind: 'task', chainId: task.chainId, taskId: task.id };
    const priorReceipt = state.runtime.continueReceipts.get(requestId);
    if (priorReceipt?.roundId) {
      if (priorReceipt.controlRef !== 'board:' + requestId
        || runtimeTargetKey(priorReceipt.target) !== runtimeTargetKey(target)) {
        return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different continuation' };
      }
      return { ok: true, sessionId: task.sessionId, roundId: priorReceipt.roundId, delivery: 'already-active' };
    }
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    const interruption = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
    if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) {
      return { ok: false, code: 'stale-interruption', detail: 'the requested interruption is no longer current' };
    }
    const identity = interruption.identity;
    if (!identity) {
      return { ok: false, code: 'stale-session', detail: 'the interruption has no session identity to rotate' };
    }
    // A previous attempt may have committed the rotation and then failed to
    // open the continuation round. The same request resumes from that point
    // instead of rotating a second time.
    const committedRotation = state.events.find(event => event.kind === 'task/session-rotated'
      && isRecord(event.payload) && event.payload['requestId'] === requestId);
    const rotationPending = committedRotation !== undefined;
    if (rotationPending) {
      if (committedRotation.taskId !== taskId || !isRecord(committedRotation.payload)
        || committedRotation.payload['toSessionId'] !== task.sessionId) {
        return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different rotation' };
      }
    } else if (identity.sessionId !== task.sessionId) {
      return { ok: false, code: 'stale-session', detail: 'the interruption does not belong to the current session incarnation' };
    }
    if (task.status !== 'interrupted') {
      return { ok: false, code: 'unavailable', detail: `session rotation requires an interrupted task, got: ${task.status}` };
    }
    const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
    if (!attempt || attempt.status !== 'settled') {
      return { ok: false, code: 'activity-unknown', detail: 'the previous runtime attempt has not settled' };
    }
    if (!rotationPending) {
      let live: unknown;
      try { live = host.agents.get(identity.sessionId); }
      catch { return { ok: false, code: 'activity-unknown', detail: 'Host Agent inventory is unavailable' }; }
      if (live) {
        return { ok: false, code: 'activity-unknown', detail: 'the old session is still live; stop it before rotating' };
      }
      if (!sessionProbe || typeof sessionProbe.stat !== 'function') {
        return { ok: false, code: 'activity-unknown', detail: 'session storage is unavailable; cannot prove the old session unrecoverable' };
      }
      let stored: { header: { id: string; cwd?: string | null } } | undefined;
      try { stored = await sessionProbe.stat(identity.sessionId); }
      catch (error) {
        return { ok: false, code: 'activity-unknown', detail: 'session storage read failed: ' + String(error instanceof Error ? error.message : error) };
      }
      const workspaceDir = chain.workspaceDir ?? null;
      const unrecoverable = !stored || stored.header.id !== identity.sessionId
        || (workspaceDir !== null && stored.header.cwd !== workspaceDir);
      if (!unrecoverable) {
        return { ok: false, code: 'session-recoverable', detail: 'the stored session still matches the task; continue it instead of rotating' };
      }
    }
    let evidence: Awaited<ReturnType<typeof quiesceMissingRuntimeAgent>>;
    try {
      evidence = await quiesceMissingRuntimeAgent(identity.sessionId, host, {
        reason: `rotate session ${requestId}`,
        identity,
        absentSession: true,
      });
    } catch (error) {
      return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
    }
    const rotated = rotationPending
      ? task
      : await this.kanban.rotateTaskSession(taskId, reason, requestId, actor);
    const authority = Object.freeze({
      controlId: 'board:' + requestId,
      origin: 'board' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: chain.ownerSessionId,
      messageId: requestId,
      target,
      expectedInterruptionId: interruption.id,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, interruption.id),
      quiescence: { kind: 'host-agent' as const, evidence },
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl;
    const continued = await this.continueWithAuthority({
      requestId, target, expectedInterruptionId: interruption.id,
    }, authority);
    if (!continued.ok) return { ok: false, code: continued.code, detail: continued.detail } as RotateSessionResult;
    return { ok: true, sessionId: rotated.sessionId, roundId: continued.roundId, delivery: continued.delivery } as RotateSessionResult;
  }

  private async continueFromBoardOnce(input: ContinueRuntimeInput, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult> {
    if (typeof input.requestId !== 'string' || !input.requestId.trim()
      || typeof input.expectedInterruptionId !== 'string' || !input.expectedInterruptionId.trim()) {
      return { ok: false, code: 'ambiguous-target', detail: 'requestId and expectedInterruptionId are required' };
    }
    let target: ReturnType<typeof validateRuntimeTarget>;
    try {
      target = validateRuntimeTarget(input.target);
    } catch (error) {
      return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
    }
    if (input.continuationNote !== undefined && typeof input.continuationNote !== 'string') {
      return { ok: false, code: 'ambiguous-target', detail: 'continuationNote must be text' };
    }
    const chain = this.kanban.snapshotSync().chains.get(target.chainId);
    if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
    // A replay of an already committed continuation is idempotent: it must not
    // stop the Host again, because the previous Agent is already gone.
    const prior = this.kanban.snapshotSync().runtime.continueReceipts.get(input.requestId);
    const replay = replayContinueResult(input, prior, 'board', 'board:' + input.requestId);
    if (replay) return replay;
    const preflight = continuationPreflight(this.kanban, target);
    if (preflight) return preflight;
    const quiescence = await this.quiesceForContinuation(target, input.expectedInterruptionId, host);
    if (!quiescence.ok) return quiescence;
    return this.continueWithAuthority(input, Object.freeze({
      controlId: 'board:' + input.requestId,
      origin: 'board' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: chain.ownerSessionId,
      messageId: input.requestId,
      target: input.target,
      expectedInterruptionId: input.expectedInterruptionId,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, input.expectedInterruptionId),
      quiescence: quiescence.evidence,
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl);
  }

  continueFromMainUser(proof: RuntimeUserInputProof, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult> {
    const rpcId = typeof proof?.rpcId === 'string' ? proof.rpcId : '';
    const callId = typeof proof?.callId === 'string' ? proof.callId : '';
    if (!rpcId || !callId) return this.continueFromMainUserOnce(proof, host);
    const digest = canonicalDigest({
      sessionId: proof.sessionId,
      rpcId,
      callId,
      target: proof.target,
      expectedInterruptionId: proof.expectedInterruptionId,
      continuationNote: proof.continuationNote ?? '',
    });
    return this.withContinuationFlight(`main-user:${rpcId}`, digest, () => this.continueFromMainUserOnce(proof, host));
  }

  /** The retired natural-language role entry is fail-closed; use the scoped /resume command. */
  continueFromRoleUser(
    _input: unknown,
    _host?: RuntimeQuiescenceHost,
  ): Promise<ContinueRuntimeResult> {
    return Promise.resolve({
      ok: false,
      code: 'permission-denied',
      detail: 'role natural-language continuation is retired; use the scoped /resume command in the task session',
    });
  }

  /**
   * Apply one host-minted `/resume [description]` command to its bound card.
   *
   * Target, current interruption and block epoch are derived from persisted
   * state. Interrupted cards use the same Host-quiescence continue gate as the
   * board; blocked cards use the same condition-checked disposition as the
   * board. The deterministic requestId (`role-command:<session>:<commandId>`)
   * makes both paths idempotent and replayable after restart.
   */
  resumeFromRoleCommand(input: {
    sessionId: string;
    taskId: string;
    commandId: string;
    continuationNote?: string;
  }, host: RuntimeQuiescenceHost): Promise<RoleResumeCommandResult> {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : '';
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const commandId = typeof input?.commandId === 'string' ? input.commandId.trim() : '';
    if (!sessionId || !taskId || !commandId) {
      return Promise.resolve({
        ok: false, code: 'permission-denied',
        detail: 'role /resume requires the bound session, task, and host command id',
      });
    }
    if (input.continuationNote !== undefined && typeof input.continuationNote !== 'string') {
      return Promise.resolve({ ok: false, code: 'ambiguous-target', detail: 'continuationNote must be text' });
    }
    const note = typeof input.continuationNote === 'string' && input.continuationNote.trim().length > 0
      ? input.continuationNote.trim() : undefined;
    const digest = canonicalDigest({ sessionId, taskId, commandId, continuationNote: note ?? '' });
    return this.withRoleResumeFlight(`role-command:${sessionId}:${commandId}`, digest,
      () => this.resumeFromRoleCommandOnce({ sessionId, taskId, commandId, ...(note === undefined ? {} : { continuationNote: note }) }, host));
  }

  private async resumeFromRoleCommandOnce(input: {
    sessionId: string;
    taskId: string;
    commandId: string;
    continuationNote?: string;
  }, host: RuntimeQuiescenceHost): Promise<RoleResumeCommandResult> {
    const note = input.continuationNote;
    const state = this.kanban.snapshotSync();
    const task = state.tasks.get(input.taskId);
    if (!task) return { ok: false, code: 'unavailable', detail: 'runtime task is unavailable' };
    if (task.sessionId !== input.sessionId && task.resumeSessionId !== input.sessionId) {
      return { ok: false, code: 'permission-denied', detail: 'role /resume requires the bound task session' };
    }
    const target: RuntimeTarget = { kind: 'task', chainId: task.chainId, taskId: task.id };
    const requestId = `role-command:${input.sessionId}:${input.commandId}`;
    const controlId = requestId;

    const priorContinue = state.runtime.continueReceipts.get(requestId);
    if (priorContinue) {
      const replay = replayContinueResult({
        requestId, target,
        expectedInterruptionId: priorContinue.expectedInterruptionId,
        ...(note === undefined ? {} : { continuationNote: note }),
      }, priorContinue, 'role-command', controlId);
      if (replay) {
        return replay.ok
          ? { ok: true, kind: 'continued', roundId: replay.roundId, delivery: 'already-active' }
          : { ok: false, code: replay.code, detail: replay.detail };
      }
    }
    const priorBlockedEvent = state.events.find(event => event.kind === 'task/unblocked'
      && event.taskId === task.id && event.chainId === task.chainId
      && isRecord(event.payload['runtimeDisposition'])
      && event.payload['runtimeDisposition']['requestId'] === requestId);
    if (priorBlockedEvent && isRecord(priorBlockedEvent.payload['runtimeDisposition'])) {
      const prior = priorBlockedEvent.payload['runtimeDisposition'] as Record<string, unknown>;
      const priorTarget = isRecord(prior['target']) ? prior['target'] : null;
      if (priorTarget?.['kind'] !== 'task' || priorTarget['chainId'] !== target.chainId
        || priorTarget['taskId'] !== target.taskId
        || prior['reason'] !== (note ?? '通过 /resume 请求恢复任务')
        || prior['peerId'] !== `role-command:${input.sessionId}`
        || typeof prior['roundId'] !== 'string' || !prior['roundId'].trim()) {
        return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different blocked disposition' };
      }
      return { ok: true, kind: 'unblocked', roundId: prior['roundId'], delivery: 'already-active' };
    }
    if (task.status === 'blocked') {
      const chain = state.chains.get(task.chainId);
      if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
      if (chain.status === 'blocked') {
        return {
          ok: false, code: 'condition-unverified',
          detail: 'the chain is blocked and requires its formal human disposition (reopen the chain first)',
        };
      }
      if (chain.status !== 'executing') {
        return { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; /resume is unavailable` };
      }
      const blockEvent = [...state.events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
      const blockEpoch = blockEvent && isRecord(blockEvent.payload['blockEpoch'])
        ? blockEvent.payload['blockEpoch'] as Record<string, unknown> : undefined;
      const expectedBlockEpochId = typeof blockEpoch?.['id'] === 'string' ? blockEpoch['id'] : '';
      if (!expectedBlockEpochId) {
        return { ok: false, code: 'unavailable', detail: 'blocked task has no verified V2 block epoch; /resume cannot release it' };
      }
      const disposition = await this.applyBlockedDispositionFromBoard({
        requestId,
        taskId: task.id,
        expectedBlockEpochId,
        disposition: 'continue',
        reason: note ?? '通过 /resume 请求恢复任务',
      }, `role-command:${input.sessionId}`, host);
      if (!disposition.ok) return { ok: false, code: disposition.code, detail: disposition.detail };
      return {
        ok: true, kind: 'unblocked', roundId: disposition.roundId,
        delivery: 'dispatch',
      };
    }
    if (task.status !== 'interrupted') {
      const terminal = task.status === 'done' || task.status === 'archived';
      return {
        ok: false,
        code: terminal ? 'terminal-target' : 'unavailable',
        detail: terminal
          ? `task is ${task.status}`
          : `task is ${task.status}; /resume only continues interrupted or blocked tasks`,
      };
    }
    const preflight = roleContinuationPreflight(this.kanban, target, input.sessionId);
    if (preflight) return { ok: false, code: preflight.code, detail: preflight.detail };
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    const interruptionId = current?.interruptionId;
    if (!interruptionId) {
      return { ok: false, code: 'stale-interruption', detail: 'the interrupted task has no current runtime interruption' };
    }
    const interruption = state.runtime.interruptions.get(interruptionId);
    if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) {
      return { ok: false, code: 'stale-interruption', detail: 'the persisted interruption does not match the requested task' };
    }
    if (interruption.identity && interruption.identity.sessionId !== input.sessionId) {
      return { ok: false, code: 'permission-denied', detail: 'interrupted attempt belongs to another session' };
    }
    const quiescence = await this.quiesceForContinuation(target, interruption.id, host);
    if (!quiescence.ok) return { ok: false, code: quiescence.code, detail: quiescence.detail };
    const replayInput: ContinueRuntimeInput = {
      requestId,
      target,
      expectedInterruptionId: interruption.id,
      ...(note === undefined ? {} : { continuationNote: note }),
    };
    const continued = await this.continueWithAuthority(replayInput, Object.freeze({
      controlId,
      origin: 'role-command' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: input.sessionId,
      commandId: input.commandId,
      target,
      expectedInterruptionId: interruption.id,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, interruption.id),
      quiescence: quiescence.evidence,
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl);
    if (!continued.ok) return { ok: false, code: continued.code, detail: continued.detail };
    return { ok: true, kind: 'continued', roundId: continued.roundId, delivery: continued.delivery };
  }

  private async continueFromMainUserOnce(proof: RuntimeUserInputProof, host: RuntimeQuiescenceHost): Promise<ContinueRuntimeResult> {
    const target = proof?.target;
    if (!proof || proof.toolName !== 'kanban_continue' || !proof.sessionId || !proof.rpcId
      || !proof.messageId || !proof.callId || !proof.expectedInterruptionId) {
      return { ok: false, code: 'permission-denied', detail: 'current user RPC and tool-call evidence are required' };
    }
    try { validateRuntimeTarget(target); }
    catch (error) {
      return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
    }
    const chain = this.kanban.snapshotSync().chains.get(target.chainId);
    if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
    if (chain.ownerSessionId !== proof.sessionId) {
      return { ok: false, code: 'permission-denied', detail: 'the current top-level session does not own this chain' };
    }
    const input: ContinueRuntimeInput = {
      requestId: proof.rpcId,
      target,
      expectedInterruptionId: proof.expectedInterruptionId,
      ...(proof.continuationNote === undefined ? {} : { continuationNote: proof.continuationNote }),
    };
    const replay = replayContinueResult(
      input,
      this.kanban.snapshotSync().runtime.continueReceipts.get(input.requestId),
      'main-user',
      `main-user:${proof.rpcId}:${proof.callId}`,
    );
    if (replay) return replay;
    const preflight = continuationPreflight(this.kanban, target);
    if (preflight) return preflight;
    const quiescence = await this.quiesceForContinuation(target, proof.expectedInterruptionId, host);
    if (!quiescence.ok) return quiescence;
    return this.continueWithAuthority(input, Object.freeze({
      controlId: `main-user:${proof.rpcId}:${proof.callId}`,
      origin: 'main-user' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: proof.sessionId,
      messageId: proof.messageId,
      rpcId: proof.rpcId,
      target,
      expectedInterruptionId: proof.expectedInterruptionId,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, proof.expectedInterruptionId),
      quiescence: quiescence.evidence,
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl);
  }

  /**
   * Stop the previous Host activity before a new round may open.
   *
   * The interrupted attempt's own Agent is the only thing that can still be
   * running for this target. It is stopped and its evidence recorded; a task
   * that never launched anything is recorded as such. Any doubt stays
   * fail-closed: the card keeps its interruption and the human decides.
   */
  async quiesceForContinuation(
    target: RuntimeTarget,
    expectedInterruptionId: string,
    host: RuntimeQuiescenceHost,
  ): Promise<{ ok: true; evidence: RuntimeBlockedDispositionQuiescence }
    | { ok: false; code: 'activity-unknown' | 'unavailable' | 'stale-interruption'; detail: string }> {
    const state = this.kanban.snapshotSync();
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    if (!current || current.interruptionId !== expectedInterruptionId) {
      return { ok: false, code: 'stale-interruption', detail: 'the requested interruption is no longer current' };
    }
    const interruption = state.runtime.interruptions.get(expectedInterruptionId);
    if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) {
      return { ok: false, code: 'unavailable', detail: 'the persisted interruption does not match the requested target' };
    }
    if (!interruption.identity) {
      const task = target.kind === 'task' ? state.tasks.get(target.taskId) : null;
      if (task && canCheckEmptyRound(state, task, interruption)) {
        try {
          if (await emptyHostHistory(task.sessionId, host)) {
            return { ok: true, evidence: { kind: 'never-launched', sessionId: task.sessionId, attemptCount: 0, launchCount: 0 } };
          }
        } catch { return inventoryUnavailable; }
      }
      if (target.kind === 'orchestration' && canCheckEmptyOrchestrationRound(state, target, interruption)) {
        const prior = [...state.runtime.attempts.values()].filter(attempt =>
          runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target)
          && attempt.status === 'settled').at(-1);
        if (!prior) return inventoryUnavailable;
        const identity = prior.identity;
        try {
          if (!host.agents.get(identity.sessionId)) {
            const evidence = await quiesceMissingRuntimeAgent(identity.sessionId, host, {
              reason: `runtime continuation ${expectedInterruptionId}`,
              identity,
              ...(this.kanban.isSettledFailureAttempt(identity) ? { settledFailure: true } : {}),
            });
            return { ok: true, evidence: { kind: 'host-agent', evidence } };
          }
          const evidence = await quiesceRuntimeAgent(identity.sessionId, host, {
            reason: `runtime continuation ${expectedInterruptionId}`,
            identity,
          });
          return { ok: true, evidence: { kind: 'host-agent', evidence } };
        } catch (error) {
          return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
        }
      }
      return { ok: false, code: 'activity-unknown', detail: 'No verified attempt identity. Reconcile the host inventory and session history before continuing.' };
    }
    const identity = interruption.identity;
    let live: unknown;
    try { live = host.agents.get(identity.sessionId); }
    catch { return inventoryUnavailable; }
    if (!live) {
      try {
        const evidence = await quiesceMissingRuntimeAgent(identity.sessionId, host, {
          reason: `runtime continuation ${expectedInterruptionId}`,
          identity,
          ...(this.kanban.isSettledFailureAttempt(identity) ? { settledFailure: true } : {}),
        });
        return { ok: true, evidence: { kind: 'host-agent', evidence } };
      } catch (error) {
        return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
      }
    }
    try {
      const evidence = await quiesceRuntimeAgent(identity.sessionId, host, {
        reason: `runtime continuation ${expectedInterruptionId}`,
        identity,
      });
      return { ok: true, evidence: { kind: 'host-agent', evidence } };
    } catch (error) {
      return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
    }
  }

  async applyBlockedDispositionFromBoard(
    input: RuntimeBlockedDispositionInput,
    peerIdInput: string,
    host: RuntimeQuiescenceHost,
  ): Promise<RuntimeBlockedDispositionResult> {
    const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const expectedBlockEpochId = typeof input?.expectedBlockEpochId === 'string' ? input.expectedBlockEpochId.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    const peerId = typeof peerIdInput === 'string' ? peerIdInput.trim() : '';
    if (!requestId || !taskId || !expectedBlockEpochId || !reason || !peerId) {
      return { ok: false, code: 'ambiguous-target', detail: 'requestId, taskId, block epoch, peer and reason are required' };
    }
    if (input.disposition !== 'continue') {
      return { ok: false, code: 'condition-unverified', detail: `the ${input.disposition} disposition is not connected to its required condition proof` };
    }

    const state = this.kanban.snapshotSync();
    const task = state.tasks.get(taskId);
    const chain = task ? state.chains.get(task.chainId) : undefined;
    const adopted = task ? state.runtime.adoptedChains.get(task.chainId) : undefined;
    if (!task || !chain || adopted?.blockedDispositionVersion !== 1) {
      return { ok: false, code: 'unavailable', detail: 'task is not a target under the new V2 disposition protocol' };
    }
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const actionDigest = runtimeBlockedDispositionActionDigest({
      requestId, target, blockEpochId: expectedBlockEpochId, disposition: input.disposition, reason, peerId,
    });
    const priorEvent = state.events.find(event => event.kind === 'task/unblocked'
      && typeof event.payload['runtimeDisposition'] === 'object' && event.payload['runtimeDisposition'] !== null
      && (event.payload['runtimeDisposition'] as Record<string, unknown>)['requestId'] === requestId);
    if (priorEvent && typeof priorEvent.payload['runtimeDisposition'] === 'object' && priorEvent.payload['runtimeDisposition'] !== null) {
      const prior = priorEvent.payload['runtimeDisposition'] as Record<string, unknown>;
      if (prior['actionDigest'] !== actionDigest || prior['blockEpochId'] !== expectedBlockEpochId) {
        return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different blocked disposition' };
      }
      return { ok: true, roundId: String(prior['roundId']), disposition: 'continue' };
    }
    if (task.status !== 'blocked') return { ok: false, code: 'stale-block', detail: 'task is no longer blocked' };
    if (chain.status === 'blocked') {
      return {
        ok: false, code: 'condition-unverified',
        detail: 'the chain is blocked and requires its formal human disposition (reopen the chain first)',
      };
    }
    if (chain.status !== 'executing') {
      return { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; blocked disposition is unavailable` };
    }
    const blockEvent = [...state.events].reverse().find(event => event.taskId === taskId && event.kind === 'task/blocked');
    const blockEpoch = blockEvent && typeof blockEvent.payload['blockEpoch'] === 'object' && blockEvent.payload['blockEpoch'] !== null
      ? blockEvent.payload['blockEpoch'] as Record<string, unknown> : undefined;
    if (!blockEvent || !blockEpoch || blockEpoch['id'] !== expectedBlockEpochId) {
      return { ok: false, code: 'stale-block', detail: 'the blocked task has a different current epoch' };
    }
    const previousIdentity = blockEpoch['identity'] === null ? null : validateRuntimeIdentity(blockEpoch['identity']);
    const blockReason = String(blockEvent.payload['reason'] ?? '');
    let condition: RuntimeStaleReclaimCondition | RuntimeEnvironmentContinuationCondition | RuntimeAuthorDispositionCondition
    | RuntimeBudgetWindowCondition
    | RuntimeChecklistRecheckCondition | RuntimeReviewConclusionVoidCondition | {
      kind: 'ocr-preflight-available';
      binding: ReturnType<typeof recheckOcrBlock> extends Promise<infer R> ? R extends { binding: infer B } ? B : never : never;
      version: string;
      binPath: string;
      checkedAt: number;
    };
    const candidate = pendingRevision(state, task);
    if (candidate) return {
      ok: false, code: 'condition-unverified',
      detail: `Revision ${candidate} awaits Ask Me approval in the owning top-level session`
        + (chain.ownerSessionId ? ` (${chain.ownerSessionId})` : '')
        + `. Ordinary continuation cannot approve it; call kanban_approve_tdd_revision(${candidate}) `
        + 'in that session to approve or decline the amendment, or leave the D card blocked.',
    };
    const recoveryKind = recoveryAdapter(state, task, blockEvent);
    if (recoveryKind === 'runtime-stale-reclaimed') {
      if (!previousIdentity) {
        return { ok: false, code: 'condition-unverified', detail: 'the stale-reclaim block has no runtime owner' };
      }
      condition = {
        kind: 'runtime-stale-reclaimed',
        binding: { blockSeq: blockEvent.seq, identity: previousIdentity, reasonDigest: canonicalDigest(blockReason) },
        checkedAt: Date.now(),
      };
    } else if (recoveryKind === 'runtime-environment-continue-requested') {
      condition = {
        kind: 'runtime-environment-continue-requested',
        binding: { blockSeq: blockEvent.seq, identity: previousIdentity, reasonDigest: canonicalDigest(blockReason) },
        checkedAt: Date.now(),
      };
    } else if (recoveryKind === 'runtime-checklist-recheck-resolved') {
      // A checklist rejection has no external probe. The only proof that the
      // condition was resolved is that the same completion preflight now
      // passes on the same handoff facts. Re-running the preflight is the
      // condition check; it never advances the task by itself.
      const blockedEvent = [...state.events].reverse().find(event => event.taskId === taskId && event.kind === 'task/blocked');
      const rejected = blockedEvent?.payload?.['rejectedHandoff'];
      let handoff = (rejected && typeof rejected === 'object' ? rejected as { summary?: unknown; metadata?: unknown; completedAt?: unknown } : undefined)
        ?? state.handoffs.get(taskId);
      if (!handoff) {
        // A card blocked before its completion was persisted has no handoff in
        // the board state. The role's own session log still holds the exact
        // delivery it submitted, so the same preflight can be re-run against
        // it instead of refusing to release the card.
        const sessionId = previousIdentity?.sessionId ?? task.sessionId;
        const recovered = await readBlockedCompletionInput({
          sessionId, taskId,
          ...(this.sessionsRoot ? { sessionsRoot: this.sessionsRoot } : {}),
          ...(this.sessionCwdHint ? { cwd: this.sessionCwdHint } : {}),
        });
        if (recovered) {
          handoff = recovered as unknown as typeof handoff;
          await this.kanban.recordBlockedCompletionInput(taskId, recovered);
        }
      }
      handoff = handoff ?? this.kanban.blockedCompletionInput(taskId) ?? undefined;
      if (!handoff) {
        return { ok: false, code: 'condition-unverified', detail: 'the blocked card has no recorded handoff to re-check' };
      }
      let recheck: { ok: boolean };
      try {
        recheck = await this.kanban.recheckBlockedCompletion(taskId, handoff as never);
      } catch (error) {
        return { ok: false, code: 'condition-unverified', detail: 'the blocked completion could not be re-checked: ' + String(error instanceof Error ? error.message : error) };
      }
      if (!recheck.ok) {
        return { ok: false, code: 'condition-unverified', detail: 'the blocked completion still fails its own preflight' };
      }
      condition = {
        kind: 'runtime-checklist-recheck-resolved',
        binding: {
          blockSeq: blockedEvent!.seq,
          reasonDigest: canonicalDigest(blockReason),
          handoffDigest: canonicalDigest(handoff),
        },
        checkedAt: Date.now(),
      };
    } else if (recoveryKind === 'runtime-review-conclusion-void') {
      // A method-revision blocker only holds the reviewer card while its
      // recorded conclusion still satisfies the current acceptance rules. A
      // conclusion the current gate rejects (for example one without a
      // blocking critical or high issue) cannot hold the card forever: the
      // reviewer has to deliver a fresh conclusion instead.
      let persisted: Awaited<ReturnType<KanbanService['readContractReviewResult']>> = null;
      try {
        persisted = await this.kanban.readContractReviewResult(taskId);
      } catch (error) {
        return {
          ok: false,
          code: 'condition-unverified',
          detail: 'the recorded review conclusion could not be verified: ' + String(error instanceof Error ? error.message : error),
        };
      }
      if (persisted && methodRevisionBlockingIssues(persisted).length > 0) {
        return {
          ok: false,
          code: 'condition-unverified',
          detail: 'the recorded method revision request is still a legal blocker; release it through the controlled D revision path',
        };
      }
      condition = {
        kind: 'runtime-review-conclusion-void',
        binding: { blockSeq: blockEvent.seq, reasonDigest: canonicalDigest(blockReason) },
        checkedAt: Date.now(),
      };
    } else if (recoveryKind === 'runtime-budget-window-release') {
      // An exhausted retry or gate budget is a finite window. The human
      // disposition renews it and the release opens the next window; the
      // quality budget and the completion gate stay untouched.
      condition = {
        kind: 'runtime-budget-window-release',
        binding: { blockSeq: blockEvent.seq, reasonDigest: canonicalDigest(blockReason) },
        checkedAt: Date.now(),
      };
    } else if (recoveryKind === 'runtime-author-disposition-release') {
      // The card was blocked by an agent or by a human, not by a system fact.
      // There is nothing to re-prove, so the human disposition is the proof and
      // the completion gate still guards the delivery.
      condition = {
        kind: 'runtime-author-disposition-release',
        binding: { blockSeq: blockEvent.seq, reasonDigest: canonicalDigest(blockReason) },
        checkedAt: Date.now(),
      };
    } else {
      const recheck = await recheckOcrBlock({ readAllSync: () => this.kanban.snapshotSync().events }, taskId);
      if (!recheck.ok || !recheck.probe.binPath || !isAbsolute(recheck.probe.binPath) || !recheck.probe.version.trim()) {
        return {
          ok: false,
          code: 'condition-unverified',
          detail: 'this system blocker has no automated recovery path: ' + blockReason.slice(0, 160)
            + ' — resolve the named condition on the card, then retry the disposition',
        };
      }
      condition = {
        kind: 'ocr-preflight-available' as const, binding: recheck.binding,
        version: recheck.probe.version, binPath: recheck.probe.binPath, checkedAt: Date.now(),
      };
    }
    const verified = await verifyHostQuiescence(this.kanban, task, previousIdentity, host,
      `V2 blocked task ${taskId} continue request ${requestId}`);
    if (!verified.ok) return verified;
    const quiescence = verified.quiescence;

    const control = Object.freeze({
      requestId, taskId, expectedBlockEpochId, disposition: input.disposition, reason,
      target, blockEpochId: expectedBlockEpochId, previousIdentity,
      ownerSessionId: chain.ownerSessionId, peerId, condition,
      controlRef: `blocked-disposition:${requestId}`, actionDigest, quiescence,
      [VERIFIED_BLOCKED_DISPOSITION]: true as const,
    }) satisfies VerifiedBlockedDisposition;
    verifiedBlockedDispositions.add(control);
    return this.kanban.applyBlockedDisposition({
      requestId, taskId, expectedBlockEpochId, disposition: input.disposition, reason,
    }, control);
  }

  /** Prepare a private unblock authority only after exact Ask Me approval and Host quiescence. */
  async prepareRevisionApproval(
    candidateIdInput: string,
    approval: ApprovalReceipt,
    host: RuntimeQuiescenceHost,
  ): Promise<RevisionApprovalControlResult> {
    const candidateId = typeof candidateIdInput === 'string' ? candidateIdInput.trim() : '';
    if (!candidateId) return { ok: false, code: 'unavailable', detail: 'candidateId is required' };
    const state = this.kanban.snapshotSync();
    const request = [...(state.contracts?.revisionRequests.values() ?? [])]
      .find(value => value.candidate.id === candidateId);
    const task = request ? state.tasks.get(request.taskId) : undefined;
    const chain = request ? state.chains.get(request.chainId) : undefined;
    const active = chain ? state.contracts?.active.get(chain.id) : undefined;
    const checkpoint = state.contracts?.recoveries.get(`revision:${candidateId}`);
    if (!request || !task || !chain || !active || !task || task.status !== 'blocked'
      || task.assignee !== 'd' || task.mode !== 'execute' || checkpoint?.step !== 'requested'
      || request.candidate.requestingTaskId !== task.id || !active.planRef
      || canonicalDigest(active) !== canonicalDigest(request.oldRefs)) {
      return { ok: false, code: 'stale-block', detail: 'the exact D revision request is no longer blocked on its original active contract' };
    }
    if (approval.source !== 'userQuestions' || approval.decision !== 'approved'
      || approval.context.kind !== 'amendment' || approval.candidateDigest !== request.candidate.ref.digest
      || approval.context.chainId !== request.chainId || approval.context.taskId !== request.taskId
      || canonicalDigest(approval.context.policyRef) !== canonicalDigest(request.oldRefs.policyRef)
      || canonicalDigest(approval.context.planRef) !== canonicalDigest(request.oldRefs.planRef)
      || approval.context.codeDigest !== request.codeDigest) {
      return { ok: false, code: 'permission-denied', detail: 'Ask Me approval does not bind the exact candidate, D task, current contract, and code' };
    }
    if (latestRecordedCodeDigest(state, task.id) !== request.codeDigest) {
      return { ok: false, code: 'stale-block', detail: 'the D code digest changed after the revision request' };
    }
    const currentBlock = [...state.events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const requestBlock = revisionRequestBlockEvent(state, candidateId);
    const blockEvent = requestBlock;
    const blockEpoch = blockEvent && blockEvent.payload['blockEpoch'] && typeof blockEvent.payload['blockEpoch'] === 'object'
      ? blockEvent.payload['blockEpoch'] as Record<string, unknown> : undefined;
    if (!blockEvent || !blockEpoch || typeof blockEpoch['id'] !== 'string'
      || !currentBlock || currentBlock.seq !== blockEvent.seq) {
      return { ok: false, code: 'stale-block', detail: 'the revision request block epoch is not current' };
    }
    const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
    const previousIdentity = blockEpoch['identity'] === null ? null : validateRuntimeIdentity(blockEpoch['identity']);
    const verified = await verifyHostQuiescence(this.kanban, task, previousIdentity, host,
      `approved D plan amendment ${candidateId}`);
    if (!verified.ok) return verified;
    const quiescence = verified.quiescence;

    const latest = this.kanban.snapshotSync();
    const latestRequest = [...(latest.contracts?.revisionRequests.values() ?? [])]
      .find(value => value.candidate.id === candidateId);
    const latestTask = latest.tasks.get(task.id);
    const latestBlock = [...latest.events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const latestEpoch = latestBlock?.payload['blockEpoch'] as Record<string, unknown> | undefined;
    const latestActive = latest.contracts?.active.get(chain.id);
    if (!latestRequest || canonicalDigest(latestRequest) !== canonicalDigest(request)
      || latestTask?.status !== 'blocked' || latestBlock?.seq !== blockEvent.seq
      || latestEpoch?.['id'] !== blockEpoch['id']
      || !latestActive || canonicalDigest(latestActive) !== canonicalDigest(request.oldRefs)
      || latestRecordedCodeDigest(latest, task.id) !== request.codeDigest) {
      return { ok: false, code: 'stale-block', detail: 'the D request, block epoch, or active contract changed during Host quiescence' };
    }

    const requestId = `revision:${candidateId}`;
    const reason = `approved D plan amendment ${candidateId}`;
    const revisionApproval = {
      candidateId,
      candidateRef: structuredClone(request.candidate.ref),
      approvalId: approval.id,
      approvalDigest: canonicalDigest(approval),
      sourcePolicyRef: structuredClone(request.oldRefs.policyRef),
      sourcePlanRef: structuredClone(request.oldRefs.planRef),
      codeDigest: request.codeDigest,
    };
    const authority = Object.freeze({
      requestId,
      taskId: task.id,
      expectedBlockEpochId: String(blockEpoch['id']),
      disposition: 'continue' as const,
      reason,
      target,
      blockEpochId: String(blockEpoch['id']),
      previousIdentity,
      ownerSessionId: chain.ownerSessionId,
      peerId: chain.ownerSessionId,
      controlRef: `blocked-disposition:${requestId}`,
      actionDigest: runtimeBlockedDispositionActionDigest({
        requestId, target, blockEpochId: String(blockEpoch['id']), disposition: 'continue', reason,
        peerId: chain.ownerSessionId, revisionApproval,
      }),
      quiescence,
      revisionApproval,
      [VERIFIED_BLOCKED_DISPOSITION]: true as const,
    }) satisfies VerifiedBlockedDisposition;
    verifiedBlockedDispositions.add(authority);
    return { ok: true, control: authority };
  }

  private continueWithAuthority(input: ContinueRuntimeInput, authority: VerifiedRuntimeControl): Promise<ContinueRuntimeResult> {
    verifiedControls.add(authority);
    return this.kanban.continueRuntime({
      requestId: input.requestId,
      target: input.target,
      expectedInterruptionId: input.expectedInterruptionId,
      ...(input.continuationNote === undefined ? {} : { continuationNote: input.continuationNote }),
    }, authority);
  }

  private withContinuationFlight(
    key: string,
    digest: string,
    run: () => Promise<ContinueRuntimeResult>,
  ): Promise<ContinueRuntimeResult> {
    const existing = this.continuationFlights.get(key);
    if (existing) {
      return existing.digest === digest
        ? existing.promise
        : Promise.resolve({ ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different continuation' });
    }
    let flight: { digest: string; promise: Promise<ContinueRuntimeResult> };
    const promise = run().then(
      result => {
        if (this.continuationFlights.get(key) === flight) this.continuationFlights.delete(key);
        return result;
      },
      error => {
        if (this.continuationFlights.get(key) === flight) this.continuationFlights.delete(key);
        throw error;
      },
    );
    flight = { digest, promise };
    this.continuationFlights.set(key, flight);
    return promise;
  }

  private withRoleResumeFlight(
    key: string,
    digest: string,
    run: () => Promise<RoleResumeCommandResult>,
  ): Promise<RoleResumeCommandResult> {
    const existing = this.roleResumeFlights.get(key);
    if (existing) {
      return existing.digest === digest
        ? existing.promise
        : Promise.resolve({ ok: false, code: 'permission-denied', detail: 'commandId is already bound to a different /resume request' });
    }
    let flight: { digest: string; promise: Promise<RoleResumeCommandResult> };
    const promise = run().then(
      result => {
        if (this.roleResumeFlights.get(key) === flight) this.roleResumeFlights.delete(key);
        return result;
      },
      error => {
        if (this.roleResumeFlights.get(key) === flight) this.roleResumeFlights.delete(key);
        throw error;
      },
    );
    flight = { digest, promise };
    this.roleResumeFlights.set(key, flight);
    return promise;
  }
}

/** One control adapter per KanbanService keeps the private authority registry stable across routes. */
export function runtimeControlFor(kanban: KanbanService): RuntimeControlService {
  const existing = services.get(kanban);
  if (existing) return existing;
  const service = new RuntimeControlService(kanban);
  services.set(kanban, service);
  return service;
}
