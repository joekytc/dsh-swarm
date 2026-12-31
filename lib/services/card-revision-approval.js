import { pendingRevision, revisionRequestBlockEvent } from '../domain/block-recovery.js';
import { hostSessionId, taskIdFromRoleSessionId } from '../domain/session-rotation.js';
import { awaitUntilAbort } from './tdd-plan-confirmation.js';
const openers = new WeakMap();
/** Codes that prove the human was actually presented a question (even if they declined or it timed out). */
const PRESENTED_CODES = new Set(['declined', 'cancelled', 'approval-timeout', 'invalid-answer']);
/** Every alias the Host may use for one session: raw, DSH-native, and Mira's `dsh:` key. */
function sessionIdAliases(sessionId) {
    const normalized = hostSessionId(sessionId);
    if (!normalized)
        return [];
    const raw = typeof sessionId === 'string' ? sessionId.trim() : '';
    return [...new Set([raw, normalized, `dsh:${normalized}`].filter(Boolean))];
}
/** Scheduling a dialog is never an approval. Only the Host supplies the answer. */
export function queueCardRevision(service, taskId, candidateId, agent) {
    return openers.get(service)?.(taskId, candidateId, agent).queued ?? false;
}
/**
 * Await the presented dialog. Resolves once the human answered, declined,
 * cancelled or the dialog timed out; false when it could not be presented.
 * Used by the D revision tool so its requesting turn stays active while Ask Me
 * is on screen (Mira drops out-of-turn questions and clears them on turn end).
 */
export function queueCardRevisionAnswer(service, taskId, candidateId, agent) {
    const opened = openers.get(service)?.(taskId, candidateId, agent, { takeover: true });
    return opened?.queued ? opened.presented : Promise.resolve(false);
}
export function wireCardRevisionApproval(ctx, service, review) {
    if (typeof ctx.on !== 'function' || typeof ctx.effect !== 'function')
        return;
    const registry = () => ctx.get('agents');
    const flights = new Map();
    let stopped = false;
    function boundAgent(taskId, candidateId) {
        const state = service.snapshotSync();
        const task = state.tasks.get(taskId);
        const chain = task && state.chains.get(task.chainId);
        if (!task || chain?.status !== 'executing' || chain.executionContractVersion !== 2
            || pendingRevision(state, task) !== candidateId)
            return;
        const block = revisionRequestBlockEvent(state, candidateId);
        if (!block || state.events.findLast(e => e.taskId === taskId && e.kind === 'task/blocked')?.seq !== block.seq)
            return;
        // Restored role sessions can have no persisted preset. Bind to the current
        // card and the exact incarnation that submitted this request instead.
        const epoch = block.payload['blockEpoch'];
        const expected = hostSessionId(task.sessionId);
        if (!expected || taskIdFromRoleSessionId(task.sessionId) !== task.id
            || hostSessionId(epoch?.identity?.sessionId) !== expected)
            return;
        const agents = registry();
        // Mira exposes the same DSH session as `dsh:<sessionId>`; accept either
        // host form here while still requiring the exact card incarnation.
        const agent = sessionIdAliases(task.sessionId)
            .map(id => agents?.get?.(id))
            .find((candidate) => !!candidate);
        if (!agent || hostSessionId(agent.id) !== expected
            || hostSessionId(agent.session?.header.id) !== expected
            || agent.session.header.origin === 'subagent')
            return;
        return agent;
    }
    const open = (taskId, candidateId, expectedAgent, opts) => {
        const agent = boundAgent(taskId, candidateId);
        if (!agent || (expectedAgent && agent !== expectedAgent) || stopped) {
            return { queued: false, presented: Promise.resolve(false) };
        }
        const existing = flights.get(agent);
        if (existing && !opts?.takeover)
            return { queued: true, presented: existing.presented };
        // A restored/out-of-turn question can be invisible to Mira. When an active
        // turn (the D tool or a fresh user message) asks again, replace the stale
        // flight instead of making the turn wait for its 120s timeout.
        if (existing)
            existing.controller.abort();
        const controller = new AbortController();
        let settlePresented;
        const presented = new Promise(resolve => { settlePresented = resolve; });
        let settleSettled;
        const settled = new Promise(resolve => { settleSettled = resolve; });
        const flight = { controller, presented, settled };
        flights.set(agent, flight);
        const current = () => !controller.signal.aborted && boundAgent(taskId, candidateId) === agent;
        const run = async () => {
            try {
                if (existing) {
                    const drainSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
                    try {
                        await awaitUntilAbort(existing.settled, drainSignal);
                    }
                    catch { /* the previous presentation is still unwinding */ }
                }
                if (!current()) {
                    settlePresented(false);
                    return;
                }
                // Present immediately: Mira only forwards user-questions while a turn
                // is active, and the D revision tool awaits this presentation.
                const result = await review.present(candidateId, { agent, signal: controller.signal }, current);
                settlePresented(result.ok === true || PRESENTED_CODES.has(result.code));
                if (!result.ok) {
                    if (current()) {
                        await service.comment(taskId, '[revision-request] candidateId=' + candidateId
                            + '; 审批未生效（' + result.code + '）。可在本 D 卡输入 /resume 重新打开 Ask Me。', 'system');
                    }
                    return;
                }
                if (!current())
                    return;
                // Applying cancels/quiesces the old Agent, so wait for the requesting
                // turn to finish first (the tool has already returned its answer).
                if (agent.status !== 'idle') {
                    const idleSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
                    try {
                        await awaitUntilAbort(agent.whenIdle(), idleSignal);
                    }
                    catch { /* apply quiesces the agent itself */ }
                }
                if (!current())
                    return;
                const applied = await review.apply(candidateId, result, { agent, signal: controller.signal }, current);
                if (applied && typeof applied === 'object' && !Array.isArray(applied)
                    && applied.ok === false && current()) {
                    const code = applied.code;
                    await service.comment(taskId, '[revision-request] candidateId=' + candidateId
                        + '; 审批未生效（' + String(code ?? 'unknown') + '）。可在本 D 卡输入 /resume 重新打开 Ask Me。', 'system');
                }
            }
            finally {
                settlePresented(false);
                settleSettled();
                if (flights.get(agent) === flight)
                    flights.delete(agent);
            }
        };
        void run().catch(error => {
            if (!controller.signal.aborted)
                console.warn('[dsh-swarm] D revision dialog failed for ' + taskId, error);
        });
        return { queued: true, presented };
    };
    openers.set(service, open);
    // Host-restored cards may already have a persisted request from an older build.
    const restore = (agent) => {
        const ownSessionId = agent?.id ?? agent?.session?.header?.id;
        const taskId = taskIdFromRoleSessionId(ownSessionId);
        if (!taskId)
            return;
        setImmediate(() => {
            if (stopped)
                return;
            try {
                const agents = registry();
                if (!sessionIdAliases(ownSessionId).some(id => agents?.get?.(id) === agent))
                    return;
                const state = service.snapshotSync();
                const task = state.tasks.get(taskId);
                const candidate = task && pendingRevision(state, task);
                if (task && candidate)
                    open(task.id, candidate, agent);
            }
            catch (error) {
                console.warn('[dsh-swarm] D revision restore failed', error);
            }
        });
    };
    ctx.on('agent/created', ({ agent }) => { restore(agent); return undefined; });
    ctx.on('agent/disposed', ({ agent }) => {
        flights.get(agent)?.controller.abort();
        flights.delete(agent);
    });
    // Mira sends `/resume` (and typed agreement) as a normal user message, not
    // a host command. Re-open Ask Me on any user turn in a card awaiting a
    // revision so the active turn can carry the question; the dialog still
    // requires the explicit approval option.
    ctx.on('session/event', (session, event) => {
        const source = event.data?.source;
        if (stopped || event?.type !== 'user/message' || source?.kind !== 'user')
            return;
        const taskId = taskIdFromRoleSessionId(session?.id);
        if (!taskId)
            return;
        setImmediate(() => {
            if (stopped)
                return;
            try {
                const state = service.snapshotSync();
                const task = state.tasks.get(taskId);
                const candidate = task && pendingRevision(state, task);
                if (task && candidate)
                    open(task.id, candidate, undefined, { takeover: true });
            }
            catch { /* best-effort reopen; the card stays blocked */ }
        });
    });
    ctx.effect(() => () => {
        stopped = true;
        if (openers.get(service) === open)
            openers.delete(service);
        for (const flight of flights.values())
            flight.controller.abort();
        flights.clear();
    });
    for (const agent of registry()?.list?.() ?? [])
        restore(agent);
}
