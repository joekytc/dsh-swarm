import { runtimeTargetKey } from '../domain/runtime-execution.js';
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
    const stop = v2 ? latestInterruption(state, target) : null;
    const identity = v2 ? identityOf(state, target) : null;
    const actions = [];
    if (v2 && lifecycle === 'interrupted' && stop) {
        // An interrupted card continues on the same card. The continuation note
        // is optional: an empty note still continues, and a note never replaces
        // the system stop reason.
        actions.push({
            kind: 'continue',
            target,
            interruptionId: stop.id,
            noteOptional: true,
        });
    }
    else if (lifecycle === 'blocked') {
        // A really blocked card needs a disposition and a mandatory reason.
        // Only the audited `continue` adapter exists for adopted V2 chains;
        // exposing the historical four options would give the user dead buttons
        // that all fail with condition-unverified. Legacy chains keep history.
        actions.push({
            kind: 'disposition',
            target,
            dispositions: v2 ? ['continue'] : ['continue', 'external-fixed', 'redirect', 'abandon'],
            reasonRequired: true,
        });
    }
    if (!TERMINAL.includes(lifecycle) && lifecycle !== 'blocked') {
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
