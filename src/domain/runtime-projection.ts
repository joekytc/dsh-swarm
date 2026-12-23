import type { BoardState, KanbanEvent, Task } from './types.js';
import { canonicalDigest } from './execution-contract.js';
import { approvedRepoBindings, resolveApprovedRepoBindings } from './contract-policy.js';
import { acceptanceAppliesTo } from './human-acceptance.js';
import { resolveDtDeliveryTask } from './dt-recheck.js';
import { transitionTask as transitionRuntimeTask } from './state-machine.js';
import {
  assertRuntimeEvent,
  copyRuntimePolicy,
  currentRuntimeRetry,
  nextAttemptOrdinal,
  deliveryAnchorsForTask,
  deliveryAnchorSetIssue,
  deliveryAnchorSourceIssue,
  isPlainRecord,
  isRuntimeEventKind,
  runtimeAttemptKey,
  runtimeCurrentAttemptSettledOrAbsent,
  runtimeOrchestrationPhaseOrder,
  runtimeTargetKey,
  runtimeToolUseKey,
  validateRuntimeIdentity,
  validateRuntimeTarget,
  type RuntimeAttempt,
  type RuntimeContinueReceipt,
  type RuntimeBlockedDispositionQuiescence,
  type RuntimeDeliveryAnchor,
  type RuntimeFinalization,
  type RuntimeIndex,
  type RuntimeInterruption,
  type RuntimeLaunch,
  type RuntimeQualityRunBinding,
  type RuntimeQualityWindow,
  type RuntimeReworkBinding,
  type RuntimeRound,
  type RuntimeTarget,
  type RuntimeToolResult,
  type RuntimeToolUse,
} from './runtime-execution.js';

/**
 * A continuation may only open a new round when it carries proof that the
 * previous Host activity was stopped. The proof is one of the two existing
 * quiescence shapes: a stopped Agent with its evidence, or a task that never
 * launched anything.
 */
function validateContinueQuiescence(value: unknown): RuntimeBlockedDispositionQuiescence {
  if (!isPlainRecord(value)) throw new Error('runtime projection: continue request requires Host quiescence proof');
  if (value['kind'] === 'never-launched') {
    const sessionId = value['sessionId'];
    if (typeof sessionId !== 'string' || !sessionId
      || value['attemptCount'] !== 0 || value['launchCount'] !== 0) {
      throw new Error('runtime projection: continue request never-launched proof is invalid');
    }
    return { kind: 'never-launched', sessionId, attemptCount: 0, launchCount: 0 };
  }
  if (value['kind'] !== 'host-agent') {
    throw new Error('runtime projection: continue request quiescence kind is invalid');
  }
  const evidence = value['evidence'];
  if (!isPlainRecord(evidence)) throw new Error('runtime projection: continue request quiescence evidence is invalid');
  const sessionId = evidence['sessionId'];
  const agentId = evidence['agentId'];
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || agentId !== sessionId) {
    throw new Error('runtime projection: continue request quiescence evidence is not bound to one Agent');
  }
  const lists = ['liveDescendantAgentIds', 'terminalSessionIds', 'inactiveOneShotDescendantIds'];
  for (const key of lists) {
    const list = evidence[key];
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item)) {
      throw new Error('runtime projection: continue request quiescence evidence list is invalid');
    }
  }
  if (evidence['stoppedJobIds'] !== undefined
    && (!Array.isArray(evidence['stoppedJobIds'])
      || (evidence['stoppedJobIds'] as unknown[]).some(item => typeof item !== 'string' || !item))) {
    throw new Error('runtime projection: continue request stopped-job evidence is invalid');
  }
  if (evidence['agentPresence'] !== undefined
    && evidence['agentPresence'] !== 'present' && evidence['agentPresence'] !== 'absent') {
    throw new Error('runtime projection: continue request Agent presence evidence is invalid');
  }
  if ((evidence['liveDescendantAgentIds'] as string[]).length > 0) {
    throw new Error('runtime projection: continue request still has live descendants');
  }
  return {
    kind: 'host-agent',
    evidence: {
      sessionId,
      agentId,
      ...(evidence['agentPresence'] === undefined ? {} : { agentPresence: evidence['agentPresence'] as 'present' | 'absent' }),
      liveDescendantAgentIds: [],
      ...(evidence['stoppedJobIds'] === undefined ? {} : { stoppedJobIds: [...evidence['stoppedJobIds'] as string[]] }),
      terminalSessionIds: [...evidence['terminalSessionIds'] as string[]],
      inactiveOneShotDescendantIds: [...evidence['inactiveOneShotDescendantIds'] as string[]],
      drainedContinuableChildIds: Array.isArray(evidence['drainedContinuableChildIds'])
        ? [...evidence['drainedContinuableChildIds'] as string[]]
        : [],
    },
  };
}

function sameTarget(a: RuntimeTarget, b: RuntimeTarget): boolean {
  return runtimeTargetKey(a) === runtimeTargetKey(b);
}

function requireAdopted(state: BoardState, chainId: string): void {
  if (!state.runtime.adoptedChains.has(chainId)) {
    throw new Error('runtime projection: event requires an adopted V2 chain');
  }
}

function requireTargetChain(target: RuntimeTarget, chainId: string): void {
  if (target.chainId !== chainId) throw new Error('runtime projection: target chain mismatch');
}

function requireTask(state: BoardState, target: RuntimeTarget): Task {
  if (target.kind !== 'task') throw new Error('runtime projection: task target required');
  const task = state.tasks.get(target.taskId);
  if (!task || task.chainId !== target.chainId) throw new Error('runtime projection: unknown task target');
  return task;
}

function updateTask(state: BoardState, taskId: string, status: Task['status']): BoardState {
  const task = state.tasks.get(taskId);
  if (!task) throw new Error('runtime projection: unknown task ' + taskId);
  const tasks = new Map(state.tasks);
  tasks.set(taskId, { ...task, status });
  return { ...state, tasks };
}

function transitionTask(state: BoardState, taskId: string, eventKind: KanbanEvent['kind']): BoardState {
  const task = state.tasks.get(taskId);
  if (!task) throw new Error('runtime projection: unknown task ' + taskId);
  return updateTask(state, taskId, transitionRuntimeTask(task.status, eventKind));
}

function equalStringArrays(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function policyKey(value: RuntimeRound['policySnapshot']): string {
  return JSON.stringify([
    value.deliveryAnchorVersion ?? null,
    value.maxAttemptsPerRound,
    value.maxCallsPerToolPerRound,
    value.unchangedFailureLimit,
    value.closeoutReminders,
    value.maxTrueGreenFailures,
    value.maxReworksPerRole.pt,
    value.maxReworksPerRole.dt,
    value.probeTimeoutMs,
    value.launchTimeoutMs,
    value.retryDelaysMs,
    value.heartbeat.minIntervalMs,
    value.heartbeat.maxCountedCalls,
    value.heartbeat.maxTotalCalls,
  ]);
}

function duplicate<T>(map: Map<string, T>, key: string, label: string): void {
  if (map.has(key)) throw new Error(`runtime projection: duplicate ${label} ${key}`);
}

function eventData(event: KanbanEvent): Record<string, unknown> {
  assertRuntimeEvent(event);
  return event.payload as Record<string, unknown>;
}

function exactString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`runtime projection: invalid ${label}`);
  return value;
}

function runtimeTaskStatusAllowed(task: Task, allowed: readonly Task['status'][], eventKind: string): void {
  if (!allowed.includes(task.status)) {
    throw new Error(`runtime projection: ${eventKind} cannot change task status ${task.status}`);
  }
}

function projectionWith(
  state: BoardState,
  runtime: RuntimeIndex,
  tasks: BoardState['tasks'] = state.tasks,
): BoardState {
  return { ...state, runtime, tasks };
}

export class RuntimeRetryDeferred extends Error {}

/** Apply one strict runtime event to the replay index. Host/service identity is verified before append. */
export function applyRuntimeEvent(state: BoardState, event: KanbanEvent): BoardState {
  if (!isRuntimeEventKind(event.kind)) return state;
  assertRuntimeEvent(event);
  const p = eventData(event);
  const runtime = state.runtime;

  if (event.kind === 'runtime/adopted') {
    const chain = state.chains.get(event.chainId);
    if (!chain || chain.executionContractVersion !== 2) {
      throw new Error('runtime projection: runtime adoption requires a V2 chain');
    }
    duplicate(runtime.adoptedChains, event.chainId, 'chain adoption');
    const policySnapshot = copyRuntimePolicy(p['policySnapshot'] as RuntimeRound['policySnapshot']);
    const adoptedChains = new Map(runtime.adoptedChains).set(event.chainId, policySnapshot);
    return projectionWith(state, { ...runtime, adoptedChains });
  }

  requireAdopted(state, event.chainId);

  if (event.kind === 'runtime/policy-upgraded') {
    if (event.author !== 'human') {
      throw new Error('runtime projection: policy upgrade is human-authored');
    }
    const adopted = runtime.adoptedChains.get(event.chainId)!;
    const previous = copyRuntimePolicy(p['previousPolicySnapshot'] as RuntimeRound['policySnapshot']);
    const next = copyRuntimePolicy(p['policySnapshot'] as RuntimeRound['policySnapshot']);
    if (canonicalDigest(previous) !== canonicalDigest(adopted)) {
      throw new Error('runtime projection: policy upgrade does not start from the adopted policy');
    }
    if (canonicalDigest(previous) === canonicalDigest(next)) {
      throw new Error('runtime projection: policy upgrade does not change the adopted policy');
    }
    const boundInterruptionId = typeof p['interruptionId'] === 'string' ? p['interruptionId'] : null;
    const interrupted = [...runtime.currentByTarget.values()]
      .filter(current => current.target.chainId === event.chainId && current.interruptionId !== null);
    if (interrupted.length > 0) {
      if (!boundInterruptionId || interrupted.length !== 1
        || interrupted[0]?.interruptionId !== boundInterruptionId) {
        throw new Error('runtime projection: policy upgrade does not bind the current interruption');
      }
    } else if (boundInterruptionId) {
      throw new Error('runtime projection: policy upgrade names a non-current interruption');
    }
    const adoptedChains = new Map(runtime.adoptedChains).set(event.chainId, next);
    return projectionWith(state, { ...runtime, adoptedChains });
  }

  if (event.kind === 'runtime/round-opened') {
    const target = validateRuntimeTarget(p['target']);
    requireTargetChain(target, event.chainId);
    const targetKey = runtimeTargetKey(target);
    const current = runtime.currentByTarget.get(targetKey);
    const roundId = exactString(p['roundId'], 'roundId');
    duplicate(runtime.rounds, roundId, 'round');
    const previousRoundId = p['previousRoundId'] as string | null;
    const cause = p['cause'] as RuntimeRound['cause'];
    if (previousRoundId === null) {
      if (current || cause !== 'initial') throw new Error('runtime projection: initial round conflicts with current target');
    } else {
      if (!current || current.roundId !== previousRoundId) throw new Error('runtime projection: stale previous round');
      if (cause === 'initial') throw new Error('runtime projection: initial round cannot replace a prior round');
      if (cause === 'continue' && (!current.interruptionId
        || ![...runtime.continueReceipts.values()].some(receipt => receipt.target.kind === target.kind
          && sameTarget(receipt.target, target) && receipt.expectedInterruptionId === current.interruptionId
          && receipt.controlRef === p['controlRef']))) {
        throw new Error('runtime projection: continue round has no matching trusted continue receipt');
      }
    }
    const adopted = runtime.adoptedChains.get(event.chainId)!;
    if (cause === 'blocked-disposition' && adopted.blockedDispositionVersion === 1) {
      const prior = state.events.at(-1);
      const receipt = prior && isPlainRecord(prior.payload) && isPlainRecord(prior.payload['runtimeDisposition'])
        ? prior.payload['runtimeDisposition'] : null;
      if (target.kind !== 'task' || !prior || prior.kind !== 'task/unblocked' || prior.author !== 'system'
        || prior.chainId !== event.chainId || prior.taskId !== target.taskId || !receipt
        || receipt['controlRef'] !== p['controlRef'] || receipt['roundId'] !== roundId
        || receipt['previousRoundId'] !== previousRoundId) {
        throw new Error('runtime projection: blocked-disposition round requires its adjacent persisted unblock receipt');
      }
    }
    const policySnapshot = copyRuntimePolicy(p['policySnapshot'] as RuntimeRound['policySnapshot']);
    if (policyKey(policySnapshot) !== policyKey(adopted)) {
      throw new Error('runtime projection: round policy differs from adopted policy');
    }
    let next = state;
    if (target.kind === 'task') {
      const task = requireTask(state, target);
      if (task.status === 'done' || task.status === 'archived' || task.status === 'blocked') {
        throw new Error('runtime projection: round cannot reopen terminal or blocked task');
      }
      if ((previousRoundId !== null && task.status === 'interrupted')
        || (previousRoundId === null && task.status === 'todo')) {
        next = transitionTask(state, task.id, event.kind);
      }
    }
    const round: RuntimeRound = {
      id: roundId,
      target,
      previousRoundId,
      cause,
      controlRef: p['controlRef'] as string,
      policySnapshot,
      openedAt: event.at,
    };
    const rounds = new Map(runtime.rounds).set(roundId, round);
    const currentByTarget = new Map(runtime.currentByTarget);
    if (target.kind === 'orchestration') {
      const targetOrder = runtimeOrchestrationPhaseOrder(target.phase);
      for (const [key, existing] of currentByTarget) {
        if (!existing.interruptionId || key === targetKey
          || existing.target.kind !== 'orchestration'
          || existing.target.chainId !== event.chainId) continue;
        const existingOrder = runtimeOrchestrationPhaseOrder(existing.target.phase);
        if (existingOrder < 0 || targetOrder < 0 || existingOrder >= targetOrder) continue;
        if (!runtimeCurrentAttemptSettledOrAbsent(state, existing)) continue;
        currentByTarget.set(key, { ...existing, interruptionId: null });
      }
    }
    currentByTarget.set(targetKey, {
      target, roundId, attemptId: null, interruptionId: null,
    });
    let continueReceipts = runtime.continueReceipts;
    if (cause === 'continue') {
      const matches = [...continueReceipts.entries()].find(([, receipt]) => receipt.controlRef === p['controlRef']);
      if (matches) {
        continueReceipts = new Map(continueReceipts);
        continueReceipts.set(matches[0], { ...matches[1], roundId });
      }
    }
    return projectionWith(next, { ...runtime, rounds, currentByTarget, continueReceipts });
  }

  if (event.kind === 'runtime/phase-card-created') {
    const target = validateRuntimeTarget(p['target']);
    requireTargetChain(target, event.chainId);
    if (target.kind !== 'orchestration') throw new Error('runtime projection: phase card requires orchestration target');
    const createRequestId = p['createRequestId'] as string;
    duplicate(runtime.phaseCards, createRequestId, 'phase card receipt');
    const targetKey = runtimeTargetKey(target);
    const current = runtime.currentByTarget.get(targetKey);
    const attempt = current && !current.interruptionId && [...runtime.attempts.values()].find(value =>
      sameTarget(value.identity.target, target)
      && value.identity.roundId === current.roundId
      && value.identity.attemptId === current.attemptId);
    if (!attempt || attempt.status !== 'active') {
      throw new Error('runtime projection: phase card requires the current active orchestration attempt');
    }
    if (p['admissionId'] !== `phase:${canonicalDigest(attempt.identity)}`) {
      throw new Error('runtime projection: phase card admission does not match the current attempt');
    }
    const taskId = p['taskId'] as string;
    const task = state.tasks.get(taskId);
    if (!task || task.chainId !== event.chainId || event.taskId !== taskId) {
      throw new Error('runtime projection: phase card references an unknown or cross-chain task');
    }
    const previous = state.events.at(-1);
    if (!previous || previous.kind !== 'task/created' || previous.chainId !== event.chainId
      || previous.taskId !== taskId) {
      throw new Error('runtime projection: phase-card-created must follow its task/created event in one batch');
    }
    const commit = (previous.payload as Record<string, unknown>)['phaseCardCommit'];
    if (typeof commit !== 'object' || commit === null || Array.isArray(commit)) {
      throw new Error('runtime projection: task/created is missing its phase admission commit');
    }
    const commitRecord = commit as Record<string, unknown>;
    const requiredCommitKeys = ['admissionId', 'createRequestId', 'callId', 'phase', 'phaseRevision', 'parentTaskIds'];
    const optionalCommitKeys = ['acceptanceCandidateDigest', 'acceptanceRound'];
    const commitKeys = [...requiredCommitKeys, ...optionalCommitKeys];
    if (Object.keys(commitRecord).some(key => !commitKeys.includes(key))
      || requiredCommitKeys.some(key => !Object.hasOwn(commitRecord, key))) {
      throw new Error('runtime projection: unexpected phase admission commit key set');
    }
    const commitHasAcceptanceDigest = Object.hasOwn(commitRecord, 'acceptanceCandidateDigest');
    const receiptHasAcceptanceDigest = Object.hasOwn(p, 'acceptanceCandidateDigest');
    const commitHasAcceptanceRound = Object.hasOwn(commitRecord, 'acceptanceRound');
    const receiptHasAcceptanceRound = Object.hasOwn(p, 'acceptanceRound');
    if (commitHasAcceptanceDigest !== receiptHasAcceptanceDigest
      || commitHasAcceptanceRound !== receiptHasAcceptanceRound
      || commitHasAcceptanceDigest !== commitHasAcceptanceRound
      || (commitHasAcceptanceDigest && commitRecord['acceptanceCandidateDigest'] !== p['acceptanceCandidateDigest'])
      || (commitHasAcceptanceRound && commitRecord['acceptanceRound'] !== p['acceptanceRound'])) {
      throw new Error('runtime projection: phase receipt candidate binding does not match task creation commit');
    }
    if (commitRecord['admissionId'] !== p['admissionId']
      || commitRecord['createRequestId'] !== p['createRequestId']
      || commitRecord['callId'] !== p['callId']
      || commitRecord['phaseRevision'] !== p['phaseRevision']
      || commitRecord['phase'] !== target.phase
      || !Array.isArray(commitRecord['parentTaskIds'])
      || !equalStringArrays(commitRecord['parentTaskIds'] as string[], p['parentTaskIds'] as string[])) {
      throw new Error('runtime projection: phase receipt does not match task creation commit');
    }
    if (target.phase === 'w3') {
      const requiresCandidateBinding = state.runtime.adoptedChains.get(target.chainId)?.deliveryAnchorVersion === 1;
      if (requiresCandidateBinding && (!receiptHasAcceptanceDigest || !receiptHasAcceptanceRound)) {
        throw new Error('runtime projection: new V2 W3 phase receipt requires an acceptance candidate binding');
      }
      if (receiptHasAcceptanceDigest) {
        const digest = p['acceptanceCandidateDigest'];
        const round = p['acceptanceRound'];
        const candidate = state.acceptances?.candidates.get(target.chainId);
        const acceptance = state.acceptances?.acceptances.get(target.chainId);
        if (candidate) {
          if (typeof digest !== 'string' || candidate.candidateDigest !== digest || !acceptance
            || round !== candidate.round || round !== acceptance.round
            || !acceptanceAppliesTo(acceptance, candidate)) {
            throw new Error('runtime projection: W3 receipt does not match the current accepted candidate');
          }
        } else if (digest !== null || round !== null) {
          throw new Error('runtime projection: W3 receipt names an unavailable acceptance candidate');
        }
      }
    } else if ((receiptHasAcceptanceDigest && p['acceptanceCandidateDigest'] !== null)
      || (receiptHasAcceptanceRound && p['acceptanceRound'] !== null)) {
      throw new Error('runtime projection: acceptance candidate binding is only valid for W3');
    }
    if (task.assignee !== p['assignee'] || task.mode !== p['mode']
      || !equalStringArrays(task.parents, p['parentTaskIds'] as string[])) {
      throw new Error('runtime projection: phase card identity or parents do not match created task');
    }
    const phaseCards = new Map(runtime.phaseCards).set(createRequestId, {
      target,
      admissionId: p['admissionId'] as string,
      phaseRevision: p['phaseRevision'] as number,
      createRequestId,
      callId: p['callId'] as string,
      taskId,
      assignee: p['assignee'] as string,
      mode: p['mode'] as string,
      parentTaskIds: [...p['parentTaskIds'] as string[]],
      ...(receiptHasAcceptanceDigest ? {
        acceptanceCandidateDigest: p['acceptanceCandidateDigest'] as string | null,
        acceptanceRound: p['acceptanceRound'] as number | null,
      } : {}),
    });
    return projectionWith(state, { ...runtime, phaseCards });
  }

  if (event.kind === 'runtime/attempt-reserved') {
    const identity = validateRuntimeIdentity(p['identity']);
    const targetKey = runtimeTargetKey(identity.target);
    const current = runtime.currentByTarget.get(targetKey);
    const existing = [...runtime.attempts.values()].find(attempt =>
      attempt.identity.roundId === identity.roundId
      && sameTarget(attempt.identity.target, identity.target)
      && (attempt.status === 'reserved' || attempt.status === 'active'));
    // A prior split-brain writer may have persisted a second reservation before
    // the shared event log lock was added. Keep the first reservation as the
    // canonical runtime owner so startup replay remains deterministic.
    if (existing && current?.attemptId === existing.identity.attemptId
      && current.roundId === identity.roundId
      && p['ordinal'] === existing.ordinal) {
      return projectionWith(state, { ...runtime });
    }
    if (!current || current.roundId !== identity.roundId || current.attemptId !== null || current.interruptionId) {
      throw new Error('runtime projection: attempt reservation is stale or already occupied');
    }
    const ordinal = p['ordinal'] as number;
    const expectedOrdinal = nextAttemptOrdinal(runtime, targetKey, identity.roundId);
    const policy = runtime.rounds.get(identity.roundId)?.policySnapshot;
    if (!policy || ordinal !== expectedOrdinal || ordinal > policy.maxAttemptsPerRound) {
      throw new Error('runtime projection: invalid or exhausted attempt ordinal');
    }
    if (ordinal > 1) {
      const retryKey = JSON.stringify([targetKey, identity.roundId, ordinal]);
      const scheduled = runtime.retrySchedules.get(retryKey);
      if (!scheduled || scheduled.cancelled) throw new Error('runtime projection: retry attempt was not scheduled or was cancelled');
      if (!(event.at >= scheduled.notBefore)) throw new RuntimeRetryDeferred('runtime retry is not due yet');
    }
    const key = runtimeAttemptKey(identity);
    duplicate(runtime.attempts, key, 'attempt');
    const attempt: RuntimeAttempt = {
      identity,
      ordinal,
      launchRequestId: p['launchRequestId'] as string,
      status: 'reserved',
      turn: null,
      step: null,
      outcome: null,
      failure: null,
    };
    const attempts = new Map(runtime.attempts).set(key, attempt);
    const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, attemptId: identity.attemptId });
    return projectionWith(state, { ...runtime, attempts, currentByTarget });
  }

  if (event.kind === 'runtime/delivery-anchor-bound') {
    if (event.author !== 'system') throw new Error('runtime projection: delivery worktree anchor is host-authored');
    const anchor = p as unknown as RuntimeDeliveryAnchor;
    const identity = validateRuntimeIdentity(anchor.identity);
    const task = requireTask(state, identity.target);
    const adopted = runtime.adoptedChains.get(event.chainId);
    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
    if (identity.target.kind !== 'task' || task.assignee !== 'd' || task.mode !== 'execute'
      || adopted?.deliveryAnchorVersion !== 1
      || task.sessionId !== identity.sessionId || task.status !== 'ready'
      || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
      || current.interruptionId || !attempt || attempt.status !== 'reserved') {
      throw new Error('runtime projection: delivery worktree anchor requires the current reserved V2 D attempt');
    }
    if (anchor.taskId !== task.id || anchor.chainId !== task.chainId) {
      throw new Error('runtime projection: delivery worktree anchor task binding mismatch');
    }
    if ((task.reworkOfTaskId ?? null) !== anchor.sourceTaskId) {
      throw new Error('runtime projection: delivery worktree anchor source delivery mismatch');
    }
    const sourceIssue = deliveryAnchorSourceIssue(state, task, anchor);
    if (sourceIssue) throw new Error('runtime projection: ' + sourceIssue);
    const approvedBindings = (() => {
      const active = state.contracts?.active.get(task.chainId);
      const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
      return policy ? approvedRepoBindings(policy.body) : [];
    })();
    const existingAnchors = deliveryAnchorsForTask(runtime, task.id);
    const sameRepo = existingAnchors.find(existing => existing.repoDir === anchor.repoDir);
    if (sameRepo && sameRepo.identity.sessionId === anchor.identity.sessionId) {
      throw new Error(`runtime projection: [anchor-duplicate-for-repo]: delivery worktree anchors allow only one anchor per repository per D task (duplicate: ${anchor.repoDir}). Keep the existing anchor for this repository or bind a different approved repository, then retry.`);
    }
    if (sameRepo && canonicalDigest({ ...sameRepo, identity: anchor.identity }) !== canonicalDigest(anchor)) {
      throw new Error(`runtime projection: [anchor-duplicate-for-repo]: the rotated session cannot rebind a different delivery worktree for the same repository (duplicate: ${anchor.repoDir}).`);
    }
    const repoOrder = new Map(approvedBindings.map((binding, index) => [binding.repoDir, index] as const));
    const mergedAnchors = sameRepo
      ? existingAnchors.map(existing => existing.repoDir === anchor.repoDir ? anchor : existing)
      : [...existingAnchors, anchor];
    const orderedAnchors = [...mergedAnchors].sort((left, right) =>
      (repoOrder.get(left.repoDir) ?? Number.MAX_SAFE_INTEGER) - (repoOrder.get(right.repoDir) ?? Number.MAX_SAFE_INTEGER));
    const deliveryAnchors = new Map(runtime.deliveryAnchors).set(task.id, orderedAnchors);
    return projectionWith(state, { ...runtime, deliveryAnchors });
  }

  if (event.kind === 'runtime/attempt-started') {
    const identity = validateRuntimeIdentity(p['identity']);
    const key = runtimeAttemptKey(identity);
    const attempt = runtime.attempts.get(key);
    if (!attempt || attempt.status !== 'reserved') throw new Error('runtime projection: attempt start requires a reserved attempt');
    if (identity.target.kind === 'task') {
      const task = requireTask(state, identity.target);
      if (task.status !== 'running') throw new Error('runtime projection: attempt-started requires task/claimed in the same batch');
      const adopted = runtime.adoptedChains.get(task.chainId);
      if (adopted?.deliveryAnchorVersion === 1 && task.assignee === 'd' && task.mode === 'execute') {
        const approvedRepoDirs = resolveApprovedRepoBindings(state, task.chainId).map(binding => binding.repoDir);
        const issue = deliveryAnchorSetIssue({
          anchors: deliveryAnchorsForTask(runtime, task.id),
          chainId: task.chainId, taskId: task.id, approvedRepoDirs,
          target: { kind: 'task', chainId: task.chainId, taskId: task.id },
        });
        if (issue) {
          throw new Error('runtime projection: D attempt-started requires its persisted delivery worktree anchor'
            + (issue.code === 'anchor-missing-for-repo' ? `: ${issue.message}` : ''));
        }
      }
    }
    const attempts = new Map(runtime.attempts).set(key, {
      ...attempt,
      status: 'active',
      turn: p['turn'] as number,
      step: p['step'] as number,
      roleContextDigest: p['roleContextDigest'] as string,
      taskFactsDigest: p['taskFactsDigest'] as string,
      contractRefs: [...p['contractRefs'] as string[]],
      ...(p['reviewTarget'] === undefined ? {} : { reviewTarget: structuredClone(p['reviewTarget']) as RuntimeAttempt['reviewTarget'] }),
    });
    return projectionWith(state, { ...runtime, attempts });
  }

  if (event.kind === 'runtime/attempt-ended') {
    const identity = validateRuntimeIdentity(p['identity']);
    const key = runtimeAttemptKey(identity);
    const attempt = runtime.attempts.get(key);
    if (!attempt || (attempt.status !== 'active' && attempt.status !== 'reserved')) {
      throw new Error('runtime projection: attempt end requires a live attempt');
    }
    const failure = p['failure'] as Record<string, unknown> | null;
    if (failure?.['blocker']) {
      const blocker = failure['blocker'] as { cwd: string };
      const task = identity.target.kind === 'task' ? state.tasks.get(identity.target.taskId) : undefined;
      const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
      if (event.author !== 'system' || !task || task.chainId !== event.chainId
        || task.assignee !== 'dt' || task.mode !== 'review-impl' || task.status !== 'ready'
        || attempt.status !== 'reserved' || current?.roundId !== identity.roundId
        || current.attemptId !== identity.attemptId || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(blocker.cwd)) {
        throw new Error('runtime projection: OCR preflight blocker requires the current reserved DT attempt');
      }
    }
    const attempts = new Map(runtime.attempts).set(key, {
      ...attempt,
      status: 'settled',
      outcome: p['outcome'] as RuntimeAttempt['outcome'],
      failure: p['failure'] as Record<string, unknown> | null,
    });
    return projectionWith(state, { ...runtime, attempts });
  }

  if (event.kind === 'runtime/retry-scheduled') {
    const target = validateRuntimeTarget(p['target']);
    const targetKey = runtimeTargetKey(target);
    const current = runtime.currentByTarget.get(targetKey);
    const roundId = p['roundId'] as string;
    const previousAttemptId = p['previousAttemptId'] as string;
    if (!current || current.roundId !== roundId || current.attemptId !== previousAttemptId || current.interruptionId) {
      throw new Error('runtime projection: retry schedule is stale');
    }
    const previous = [...runtime.attempts.values()].find(attempt => attempt.identity.attemptId === previousAttemptId
      && attempt.identity.roundId === roundId && sameTarget(attempt.identity.target, target));
    if (!previous || previous.status !== 'settled' || previous.outcome !== 'failure') {
      throw new Error('runtime projection: retry requires a settled failed attempt');
    }
    const nextOrdinal = p['nextOrdinal'] as number;
    const policy = runtime.rounds.get(roundId)?.policySnapshot;
    if (!policy || nextOrdinal !== previous.ordinal + 1 || !Number.isSafeInteger(nextOrdinal)
      || nextOrdinal > policy.maxAttemptsPerRound) throw new Error('runtime projection: retry exceeds the adopted attempt budget');
    const scheduleKey = JSON.stringify([targetKey, roundId, nextOrdinal]);
    duplicate(runtime.retrySchedules, scheduleKey, 'retry schedule');
    const retrySchedules = new Map(runtime.retrySchedules).set(scheduleKey, {
      target, roundId, previousAttemptId, nextOrdinal, notBefore: p['notBefore'] as number,
      causeRefs: [...p['causeRefs'] as string[]], cancelled: false,
    });
    const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, attemptId: null });
    let next = projectionWith(state, { ...runtime, retrySchedules, currentByTarget });
    if (target.kind === 'task') {
      const task = requireTask(state, target);
      runtimeTaskStatusAllowed(task, ['running'], event.kind);
      next = transitionTask(next, task.id, event.kind);
    }
    return next;
  }

  if (event.kind === 'runtime/retry-cancelled') {
    const target = validateRuntimeTarget(p['target']);
    const targetKey = runtimeTargetKey(target);
    const schedule = currentRuntimeRetry(runtime, target);
    if (!schedule || schedule.roundId !== p['roundId'] || schedule.nextOrdinal !== p['scheduledOrdinal'] || schedule.cancelled) {
      throw new Error('runtime projection: retry cancellation is stale');
    }
    const scheduleKey = JSON.stringify([targetKey, p['roundId'], p['scheduledOrdinal']]);
    const retrySchedules = new Map(runtime.retrySchedules).set(scheduleKey, { ...schedule, cancelled: true });
    return projectionWith(state, { ...runtime, retrySchedules });
  }

  if (event.kind === 'runtime/interrupted') {
    const target = validateRuntimeTarget(p['target']);
    const targetKey = runtimeTargetKey(target);
    const identity = p['identity'] === null ? null : validateRuntimeIdentity(p['identity']);
    if (identity && !sameTarget(identity.target, target)) throw new Error('runtime projection: interruption identity target mismatch');
    const id = p['id'] as string;
    duplicate(runtime.interruptions, id, 'interruption');
    const interruption = {
      id,
      identity,
      target,
      code: p['code'] as RuntimeInterruption['code'],
      category: p['category'] as RuntimeInterruption['category'],
      source: p['source'] as RuntimeInterruption['source'],
      confidence: p['confidence'] as RuntimeInterruption['confidence'],
      detail: p['detail'] as string,
      evidenceRefs: [...p['evidenceRefs'] as string[]],
    } satisfies RuntimeInterruption;
    const interruptions = new Map(runtime.interruptions).set(id, interruption);
    const current = runtime.currentByTarget.get(targetKey);
    const retry = currentRuntimeRetry(runtime, target);
    const cancelledRetryMatches = retry?.cancelled && retry.previousAttemptId === identity?.attemptId;
    const currentMatches = !!current && (!identity
      ? true
      : (current.roundId === identity.roundId && current.attemptId === identity.attemptId)
        || (current.roundId === identity.roundId && cancelledRetryMatches));
    let nextRuntime = { ...runtime, interruptions };
    let next = projectionWith(state, nextRuntime);
    if (currentMatches && current) {
      const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, interruptionId: id });
      nextRuntime = { ...runtime, interruptions, currentByTarget };
      next = projectionWith(state, nextRuntime);
      if (target.kind === 'task') {
        const task = requireTask(state, target);
        if (task.status === 'running' || task.status === 'ready') next = transitionTask(next, task.id, event.kind);
      }
    }
    return next;
  }

  if (event.kind === 'runtime/continue-requested') {
    const target = validateRuntimeTarget(p['target']);
    const targetKey = runtimeTargetKey(target);
    const current = runtime.currentByTarget.get(targetKey);
    if (!current || current.interruptionId !== p['expectedInterruptionId']) {
      throw new Error('runtime projection: continue request targets a stale interruption');
    }
    if (target.kind === 'task') {
      const task = requireTask(state, target);
      if (task.status !== 'interrupted') throw new Error('runtime projection: continue request cannot bypass a blocked or terminal task');
    }
    const requestId = p['requestId'] as string;
    duplicate(runtime.continueReceipts, requestId, 'continue request');
    const receipt: RuntimeContinueReceipt = {
      requestId,
      target,
      expectedInterruptionId: p['expectedInterruptionId'] as string,
      controlRef: p['controlRef'] as string,
      sourceKind: p['sourceKind'] as RuntimeContinueReceipt['sourceKind'],
      roundId: null,
      qualityScope: [...(p['qualityScope'] as string[] | undefined ?? [])],
      ...(p['continuationNote'] === undefined ? {} : { continuationNote: p['continuationNote'] as string }),
      ...(p['quiescence'] === undefined ? {} : { quiescence: validateContinueQuiescence(p['quiescence']) }),
    };
    const continueReceipts = new Map(runtime.continueReceipts).set(requestId, receipt);
    return projectionWith(state, { ...runtime, continueReceipts });
  }

  if (event.kind === 'runtime/tool-used') {
    const identity = validateRuntimeIdentity(p['identity']);
    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
      throw new Error('runtime projection: tool use is not bound to the current attempt');
    }
    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
    if (!attempt || attempt.status !== 'active') {
      // A stale live session can still emit a final tool call after its attempt
      // has ended. Rejecting the whole store would make the board unloadable.
      // Keep the authoritative runtime index unchanged; the call is already
      // rejected by admission and must never affect live state.
      return state;
    }
    const use: RuntimeToolUse = {
      callId: p['callId'] as string,
      tool: p['tool'] as string,
      signatureDigest: p['signatureDigest'] as string,
      contextDigest: p['contextDigest'] as string,
      counterClass: p['counterClass'] as RuntimeToolUse['counterClass'],
      ...(p['dryRun'] === true ? { dryRun: true } : {}),
    };
    const key = runtimeToolUseKey(identity, use.callId);
    duplicate(runtime.toolUses, key, 'tool call');
    const toolUses = new Map(runtime.toolUses).set(key, { identity, use, recordedAt: event.at });
    return projectionWith(state, { ...runtime, toolUses });
  }

  if (event.kind === 'runtime/tool-result') {
    const identity = validateRuntimeIdentity(p['identity']);
    const callId = p['callId'] as string;
    const useKey = runtimeToolUseKey(identity, callId);
    if (!runtime.toolUses.has(useKey)) return state;
    const result: RuntimeToolResult = {
      callId,
      stage: p['stage'] as RuntimeToolResult['stage'],
      outcome: p['outcome'] as RuntimeToolResult['outcome'],
      stableCode: p['stableCode'] as string | null,
      evidenceRefs: [...p['evidenceRefs'] as string[]],
    };
    const resultKey = JSON.stringify([useKey, result.stage]);
    duplicate(runtime.toolResults, resultKey, 'tool result');
    const toolResults = new Map(runtime.toolResults).set(resultKey, { identity, result });
    return projectionWith(state, { ...runtime, toolResults });
  }

  if (event.kind === 'runtime/tool-finalized') {
    const identity = validateRuntimeIdentity(p['identity']);
    const callId = p['callId'] as string;
    const useKey = runtimeToolUseKey(identity, callId);
    if (!runtime.toolResults.has(JSON.stringify([useKey, 'dispatch']))) {
      return state;
    }
    const finalResult = p['finalResult'] as { outcome: RuntimeToolResult['outcome']; stableCode: string | null };
    const result: RuntimeToolResult = {
      callId, stage: 'final', outcome: finalResult.outcome,
      stableCode: finalResult.stableCode, evidenceRefs: [...p['evidenceRefs'] as string[]],
    };
    const resultKey = JSON.stringify([useKey, 'final']);
    duplicate(runtime.toolResults, resultKey, 'final tool result');
    const toolResults = new Map(runtime.toolResults).set(resultKey, { identity, result });
    return projectionWith(state, { ...runtime, toolResults });
  }

  if (event.kind === 'runtime/launch-prepared') {
    const identity = validateRuntimeIdentity(p['identity']);
    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
    if (!attempt || attempt.status !== 'reserved' || attempt.launchRequestId !== p['launchRequestId']) {
      throw new Error('runtime projection: launch does not match a reserved attempt');
    }
    const launchRequestId = p['launchRequestId'] as string;
    duplicate(runtime.launches, launchRequestId, 'launch request');
    const launch: RuntimeLaunch = {
      identity, launchRequestId, messageId: p['messageId'] as string,
      contentRef: p['contentRef'] as string, contentDigest: p['contentDigest'] as string,
      notBefore: p['notBefore'] as number, status: 'prepared', evidenceRefs: [],
    };
    const launches = new Map(runtime.launches).set(launchRequestId, launch);
    return projectionWith(state, { ...runtime, launches });
  }

  if (event.kind === 'runtime/launch-observed') {
    const launchRequestId = p['launchRequestId'] as string;
    const launch = runtime.launches.get(launchRequestId);
    if (!launch) throw new Error('runtime projection: launch observation has no prepared launch');
    const status = p['status'] as RuntimeLaunch['status'];
    const order: RuntimeLaunch['status'][] = ['prepared', 'queued', 'claimed', 'activated'];
    if (order.includes(launch.status) && order.includes(status)
      && order.indexOf(status) < order.indexOf(launch.status)) {
      throw new Error('runtime projection: launch observation regressed');
    }
    if (launch.status === 'rejected' || launch.status === 'activated') {
      if (launch.status !== status) throw new Error('runtime projection: launch observation changed a terminal state');
    }
    const launches = new Map(runtime.launches).set(launchRequestId, {
      ...launch, status, evidenceRefs: [...p['evidenceRefs'] as string[]],
    });
    return projectionWith(state, { ...runtime, launches });
  }

  if (event.kind === 'runtime/quality-extension-granted') {
    const window = p['window'] as RuntimeQualityWindow;
    if (window.chainId !== event.chainId) throw new Error('runtime projection: quality window chain mismatch');
    duplicate(runtime.qualityWindows, window.id, 'quality window');
    const qualityWindows = new Map(runtime.qualityWindows).set(window.id, window);
    return projectionWith(state, { ...runtime, qualityWindows });
  }

  if (event.kind === 'runtime/quality-run-bound') {
    const identity = validateRuntimeIdentity(p['identity']);
    const runId = p['runId'] as string;
    if (identity.target.chainId !== event.chainId) throw new Error('runtime projection: quality run binding crosses chains');
    const targetKey = runtimeTargetKey(identity.target);
    const current = runtime.currentByTarget.get(targetKey);
    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
      || !attempt || attempt.status !== 'active') {
      throw new Error('runtime projection: quality run binding requires the current active attempt');
    }
    duplicate(runtime.qualityRunBindings, runId, 'quality run binding');
    const windowIds = [...p['windowIds'] as string[]];
    if (!windowIds.length || windowIds.some(id => runtime.qualityWindows.get(id)?.chainId !== event.chainId)) {
      throw new Error('runtime projection: quality run references an unknown or cross-chain window');
    }
    const binding: RuntimeQualityRunBinding = { runId, windowIds, identity };
    const qualityRunBindings = new Map(runtime.qualityRunBindings).set(runId, binding);
    return projectionWith(state, { ...runtime, qualityRunBindings });
  }

  if (event.kind === 'runtime/dt-recheck-run-bound') {
    const identity = validateRuntimeIdentity(p['identity']);
    const runId = p['runId'] as string;
    const reviewer = requireTask(state, identity.target);
    const delivery = resolveDtDeliveryTask(state, reviewer);
    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
    const request = state.contracts?.pendingRuns.get(runId)?.request.request;
    if (identity.target.chainId !== event.chainId || event.taskId !== reviewer.id
      || reviewer.sessionId !== identity.sessionId || !delivery || delivery.id !== p['deliveryTaskId']
      || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
      || current.interruptionId || !attempt || attempt.status !== 'active'
      || !request || request.origin !== 'dt-recheck' || request.taskId !== reviewer.id
      || request.chainId !== reviewer.chainId) {
      throw new Error('runtime projection: DT recheck requires the current reviewer and completed delivery');
    }
    duplicate(runtime.dtRecheckRunBindings, runId, 'DT recheck run binding');
    if (runtime.qualityRunBindings.has(runId)) throw new Error('runtime projection: DT recheck cannot bind a GREEN run');
    const dtRecheckRunBindings = new Map(runtime.dtRecheckRunBindings).set(runId, {
      runId, deliveryTaskId: delivery.id, identity,
    });
    return projectionWith(state, { ...runtime, dtRecheckRunBindings });
  }

  if (event.kind === 'runtime/rework-bound') {
    const reworkTaskId = p['reworkTaskId'] as string;
    const task = state.tasks.get(reworkTaskId);
    if (!task || task.chainId !== event.chainId) throw new Error('runtime projection: rework binding references an unknown task');
    const windowId = p['windowId'] as string;
    const window = runtime.qualityWindows.get(windowId);
    if (!window || window.chainId !== event.chainId) throw new Error('runtime projection: rework binding references an unknown window');
    const reviewRootId = p['reviewRootId'] as string;
    duplicate(runtime.reworkBindings, reworkTaskId, 'rework binding');
    const reworkBindings = new Map(runtime.reworkBindings).set(reworkTaskId, { reworkTaskId, windowId, reviewRootId } satisfies RuntimeReworkBinding);
    return projectionWith(state, { ...runtime, reworkBindings });
  }

  if (event.kind === 'runtime/completion-intent') {
    const identity = validateRuntimeIdentity(p['identity']);
    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
      throw new Error('runtime projection: completion intent is not bound to the current attempt');
    }
    const requestId = p['requestId'] as string;
    duplicate(runtime.completionIntents, requestId, 'completion intent');
    const completionIntents = new Map(runtime.completionIntents).set(requestId, {
      requestId, identity, actor: p['actor'] as string, contentRef: p['contentRef'] as string,
      digest: p['digest'] as string, contractRefs: [...p['contractRefs'] as string[]],
    });
    return projectionWith(state, { ...runtime, completionIntents });
  }

  if (event.kind === 'runtime/finalization-pending') {
    const completionRequestId = p['completionRequestId'] as string;
    const finalizationTarget = validateRuntimeTarget(p['target']);
    const completedTask = finalizationTarget.kind === 'task' ? state.tasks.get(finalizationTarget.taskId) : undefined;
    // The obligation is bound to a real completion: either the attempt-scoped
    // completion intent, or the completion fact of the very card it follows.
    if (!runtime.completionIntents.has(completionRequestId)
      && !(completedTask && completedTask.status === 'done')) {
      throw new Error('runtime projection: finalization requires a completion intent or a completed task');
    }
    const operationKey = p['operationKey'] as string;
    duplicate(runtime.finalization, operationKey, 'finalization operation');
    const finalization = new Map(runtime.finalization).set(operationKey, {
      operationKey, completionRequestId, kind: p['kind'] as string,
      target: finalizationTarget, evidenceRefs: [...p['evidenceRefs'] as string[]],
      result: 'pending',
    } satisfies RuntimeFinalization);
    return projectionWith(state, { ...runtime, finalization });
  }

  if (event.kind === 'runtime/finalization-settled') {
    const operationKey = p['operationKey'] as string;
    const prior = runtime.finalization.get(operationKey);
    if (!prior) throw new Error('runtime projection: unknown finalization operation');
    if (prior.result !== 'pending' && prior.result !== p['result']) throw new Error('runtime projection: finalization result changed after settlement');
    const finalization = new Map(runtime.finalization).set(operationKey, {
      ...prior, result: p['result'] as RuntimeFinalization['result'], evidenceRefs: [...p['evidenceRefs'] as string[]],
    });
    return projectionWith(state, { ...runtime, finalization });
  }

  throw new Error('runtime projection: unhandled event ' + event.kind);
}
