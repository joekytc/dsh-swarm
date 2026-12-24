import { recoveryAdapter } from '../domain/block-recovery.js';
import { canCheckEmptyRound, runtimeContinuationWindowReady, runtimeTargetKey, runtimeTerminalReviewGate, runtimeLimitGateState, } from '../domain/runtime-execution.js';
const TERMINAL = ['done', 'archived'];
function lifecycleOf(task) {
    return task.status;
}
function latestInterruption(state, target) {
    const key = runtimeTargetKey(target);
    const current = state.runtime.currentByTarget.get(key);
    if (!current?.interruptionId)
        return null;
    const interruption = state.runtime.interruptions.get(current.interruptionId);
    return interruption ?? null;
}
function identityOf(state, target) {
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    if (!current?.attemptId || current.interruptionId)
        return null;
    for (const attempt of state.runtime.attempts.values()) {
        if (attempt.identity.roundId === current.roundId
            && attempt.identity.attemptId === current.attemptId
            && runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target)
            && attempt.status === 'active') {
            return attempt.identity;
        }
    }
    return null;
}
/**
 * Build the shared runtime view of one task.
 *
 * A chain that never adopted the V2 protocol keeps its historical state: the
 * view reports the historical lifecycle and offers no new-protocol action.
 */
export function buildRuntimeView(state, task) {
    const chain = state.chains.get(task.chainId);
    const v2 = chain?.executionContractVersion === 2 && state.runtime.adoptedChains.has(chain.id);
    const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
    const lifecycle = lifecycleOf(task);
    const ownStop = v2 ? latestInterruption(state, target) : null;
    const terminalGate = v2 && !ownStop ? runtimeTerminalReviewGate(state, task) : null;
    const reviewGate = v2 && chain?.status === 'executing' ? terminalGate : null;
    const stop = ownStop ?? reviewGate?.stop ?? null;
    const identity = v2 ? identityOf(state, target) : null;
    const actions = [];
    const sessionGone = !!ownStop && !!ownStop.identity && ownStop.identity.sessionId === task.sessionId
        && /session-(missing|identity-unknown):/.test(ownStop.detail);
    const rotationEvent = v2 && lifecycle === 'interrupted' && ownStop && ownStop.identity
        && ownStop.identity.sessionId !== task.sessionId
        ? [...state.events].reverse().find(event => event.kind === 'task/session-rotated' && event.taskId === task.id
            && typeof event.payload['requestId'] === 'string'
            && ![...state.runtime.continueReceipts.values()].some(receipt => receipt.controlRef === 'board:' + event.payload['requestId'] && receipt.roundId !== null))
        : undefined;
    if (v2 && chain?.status === 'executing' && lifecycle === 'interrupted' && ownStop && rotationEvent) {
        // A human rotation was committed but its continuation round did not open.
        // Retrying the same action resumes that rotation without rotating again.
        const requestId = String(rotationEvent.payload['requestId']);
        actions.push({
            kind: 'rotate-session',
            target,
            interruptionId: ownStop.id,
            sessionId: ownStop.identity.sessionId,
            ...(requestId ? { requestId } : {}),
        });
    }
    else if (v2 && chain?.status === 'executing' && lifecycle === 'interrupted' && ownStop && sessionGone) {
        // The stored session cannot be resumed. Automatic recovery may rotate a
        // proven absent session; the board keeps the human-confirmed action for
        // cases where automatic proof is unavailable.
        actions.push({
            kind: 'rotate-session',
            target,
            interruptionId: ownStop.id,
            sessionId: task.sessionId,
        });
    }
    else if (v2 && chain?.status === 'executing' && lifecycle === 'interrupted' && ownStop
        && (ownStop.identity || canCheckEmptyRound(state, task, ownStop))
        && runtimeContinuationWindowReady(state, target, ownStop)) {
        // An interrupted card continues on the same card. The continuation note
        // is optional: an empty note still continues, and a note never replaces
        // the system stop reason.
        const grantsWindow = ownStop.code === 'green-limit' || ownStop.code === 'rework-limit'
            ? runtimeLimitGateState(state, target, ownStop).status === 'active'
            : undefined;
        actions.push({
            kind: 'continue',
            target,
            interruptionId: ownStop.id,
            noteOptional: true,
            ...(grantsWindow === undefined ? {} : { grantsWindow }),
        });
    }
    else if (v2 && chain?.status === 'executing' && lifecycle === 'done' && reviewGate) {
        // The completed review card stays immutable. Its phase gate is owned by
        // the live orchestration attempt; a trusted continuation grants the next
        // finite rework window and wakes the orchestrator for the same review.
        const grantsWindow = runtimeLimitGateState(state, reviewGate.target, reviewGate.stop).status === 'active';
        actions.push({
            kind: 'continue',
            target: reviewGate.target,
            interruptionId: reviewGate.stop.id,
            noteOptional: true,
            grantsWindow,
        });
    }
    else if (v2 && lifecycle === 'blocked') {
        const block = state.events.findLast(event => event.taskId === task.id && event.kind === 'task/blocked');
        if (chain?.status === 'executing' && block && task.blockedEpochId
            && recoveryAdapter(state, task, block) !== 'unsupported') {
            actions.push({ kind: 'disposition', target, dispositions: ['continue'], reasonRequired: true });
        }
    }
    if (v2 && !TERMINAL.includes(lifecycle) && lifecycle !== 'blocked') {
        actions.push({ kind: 'comment', target });
    }
    if (actions.length === 0)
        actions.push({ kind: 'none' });
    const activity = activityOf(lifecycle, stop, identity);
    const waitingFor = v2 ? upstreamWaitOf(state, task) : null;
    return {
        chainId: task.chainId,
        taskId: task.id,
        lifecycle,
        activity,
        stop: stop ? {
            code: stop.code,
            category: stop.category,
            confidence: stop.confidence,
            detail: stop.detail,
            evidenceRefs: [...stop.evidenceRefs],
        } : null,
        actions,
        delivery: {
            role: task.assignee,
            mode: task.mode,
            delivered: lifecycle === 'done',
            reviewStatus: task.reviewStatus,
        },
        v2,
        identity,
        waitingFor,
    };
}
/**
 * The blocked upstream card this card waits for.
 *
 * Only a **really blocked** upstream counts. An interrupted upstream keeps
 * its own continuation path, so the waiting card points at it as well, but
 * the derived wait never turns the waiting card into a blocked card and never
 * invents a chain-level block.
 */
function upstreamWaitOf(state, task) {
    // A card that is itself blocked, done or archived has its own state; the
    // derived wait must not replace it. Only a card that is still working
    // waits for its upstream.
    if (TERMINAL.includes(task.status) || task.status === 'blocked')
        return null;
    for (const parentId of task.parents) {
        const parent = state.tasks.get(parentId);
        if (!parent || parent.chainId !== task.chainId)
            continue;
        if (parent.status !== 'blocked' && parent.status !== 'interrupted')
            continue;
        const target = { kind: 'task', chainId: parent.chainId, taskId: parent.id };
        const interruption = latestInterruption(state, target);
        return {
            taskId: parent.id,
            lifecycle: parent.status,
            stop: interruption ? {
                code: interruption.code,
                category: interruption.category,
                confidence: interruption.confidence,
                detail: interruption.detail,
                evidenceRefs: [...interruption.evidenceRefs],
            } : null,
        };
    }
    return null;
}
/**
 * The activity label of a card.
 *
 * A ready or starting card never claims that the model already ran, and a
 * failure never reads as a success.
 */
function activityOf(lifecycle, stop, identity) {
    switch (lifecycle) {
        case 'todo':
            return '待办';
        case 'ready':
            return '就绪';
        case 'running':
            return identity ? '执行中' : '启动准备';
        case 'interrupted':
            return stop ? `执行中断（${stop.detail}）` : '执行中断';
        case 'blocked':
            return '受阻';
        case 'done':
            return '完成';
        case 'failed':
            return '失败';
        case 'archived':
            return '已归档';
    }
}
