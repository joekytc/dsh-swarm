import { reconcileOrphanRunningTasks } from './reconcile.js';
import { runtimeAttemptKey, runtimeTargetKey } from '../domain/runtime-execution.js';
/** 心跳超时回收。
 *
 *  Legacy 链：running 无心跳 → failed（可重试）；failed 的熔断
 *  （attempts≥maxRetries → blocked(gave_up)）与重派由调度器（Dispatcher.tick）统一处理。
 *
 *  Adopted V2 链：projection 明确拒绝 `task/failed`（`adopted V2 runtime tasks cannot
 *  return to task/failed`），所以 stale 只能落 `task/blocked`。这不是风格选择：
 *  对 V2 链调用 failTask 会抛异常，让整个 tick 中断、其余任务全部停止调度。
 *  V2 的 stale 是「宿主活动无法确认」而非「需求侧障碍」，因此 block 走
 *  `blockTask`（自动生成 disposition epoch），由人工 disposition 决定 continue/abandon。 */
export class Watchdog {
    timer = null;
    kanban;
    cfg;
    agents;
    logFile;
    constructor(kanban, cfg, agents, logFile) { this.kanban = kanban; this.cfg = cfg; this.agents = agents; this.logFile = logFile; }
    async tick(now = Date.now()) {
        const state = await this.kanban.snapshot();
        for (const t of state.tasks.values()) {
            if (t.status !== 'running')
                continue;
            const adoptedV2 = state.chains.get(t.chainId)?.executionContractVersion === 2
                && state.runtime.adoptedChains.has(t.chainId);
            if (adoptedV2) {
                // The reclaim baseline is the newest host-activity fact, not the last
                // heartbeat alone: a task that was re-claimed after its previous
                // attempt stopped beating is alive again, and measuring it against the
                // older beat would reclaim a freshly started attempt on the first tick.
                const lastBeat = Math.max(t.heartbeats.at(-1) ?? Number.NEGATIVE_INFINITY, this.lastActivityAt(state, t.id));
                const baseline = Number.isFinite(lastBeat) ? lastBeat : now;
                if (now - baseline <= this.cfg.staleTimeoutSeconds * 1000)
                    continue;
                const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
                const attempt = current?.attemptId ? state.runtime.attempts.get(runtimeAttemptKey({
                    target, roundId: current.roundId, attemptId: current.attemptId, sessionId: t.resumeSessionId ?? t.sessionId,
                })) : undefined;
                const active = [...state.runtime.attempts.values()].find(value => runtimeTargetKey(value.identity.target) === runtimeTargetKey(target)
                    && value.identity.roundId === current?.roundId && value.identity.attemptId === current?.attemptId);
                if (attempt && !active)
                    continue;
                if (this.logFile && active?.status === 'active') {
                    await reconcileOrphanRunningTasks(this.kanban, [t], this.logFile, this.agents);
                    continue;
                }
                if (active && active.identity.sessionId === (t.resumeSessionId ?? t.sessionId)) {
                    // The running attempt owns the Host agent. We cannot prove it is
                    // stale from the card heartbeat alone; leave the live owner to the
                    // normal completion path instead of replacing it with a block epoch.
                    try {
                        const agents = this.agents;
                        if (typeof agents?.get === 'function' && agents.get(active.identity.sessionId))
                            continue;
                    }
                    catch { /* an unreadable host registry stays recoverable only after an actual interruption */ }
                }
                await this.kanban.blockTask(t.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');
                continue;
            }
            // A historical non-adopted card keeps its legacy failed/reclaim lifecycle;
            // V2-only execution never dispatches it.
            if (now - (t.heartbeats.at(-1) ?? now) > this.cfg.staleTimeoutSeconds * 1000) {
                await this.kanban.blockTask(t.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');
            }
        }
    }
    /** Newest event that proves the host started work on this card: a claim or a
     *  runtime attempt start both outrank an older heartbeat from a dead attempt. */
    lastActivityAt(state, taskId) {
        let latest = Number.NEGATIVE_INFINITY;
        for (const event of state.events) {
            if (event.taskId !== taskId)
                continue;
            if (event.kind !== 'task/claimed' && event.kind !== 'runtime/attempt-started')
                continue;
            if (event.at > latest)
                latest = event.at;
        }
        return latest;
    }
    start(intervalMs) {
        this.stop();
        this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    }
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
