/** 监听 kanban 事件并唤醒 V 编排会话（去重：同一链路在途只唤醒一次）。 */
export class EventWaker {
    inFlight = new Set();
    pendingWake = new Set();
    pendingAcceptance = new Map();
    wakeImpl = async () => { };
    constructor(_ctx, _config) { }
    /** 注入真实唤醒实现（VOrchestrator.wakeV——创建/恢复 V 编排 agent 会话，按阶段序列建卡）。 */
    setWakeImpl(impl) { this.wakeImpl = impl; }
    async onEvent(ev) {
        // V 仅在规格卡批准后（spec-card/approved）或任务完成/阻塞（驱动阶段推进）时唤醒；
        // chain/created 不再唤醒 V（V 不再处理旧 w1 预取阶段，等 /openspec: 建卡 + 批准后再行动）。
        // 2026-09-15 恢复能力：人工恢复（chain/reopened）与评审豁免（review/waived）同样唤醒 V，
        // 重入编排按最后一条 review 事件判定推进（否则恢复动作后无人推进 = 恢复形同虚设）。
        // Task 8A：人工验收的结论同样唤醒 V——通过后链回到 executing，必须有人建 W3；
        // 提交问题后链回到 executing，必须有人推进返工轮。待验本身不唤醒（那不是活动）。
        const orchestrationResume = ev.kind === 'runtime/round-opened'
            && ev.payload['cause'] === 'continue'
            && typeof ev.payload['target'] === 'object' && ev.payload['target'] !== null
            && ev.payload['target'].kind === 'orchestration';
        const wakeable = (ev.kind === 'task/completed' || ev.kind === 'task/blocked' || ev.kind === 'spec-card/approved'
            || ev.kind === 'chain/reopened' || ev.kind === 'review/waived'
            || ev.kind === 'acceptance/passed' || ev.kind === 'acceptance/failed'
            || orchestrationResume);
        if (!wakeable)
            return;
        if (this.inFlight.has(ev.chainId)) {
            if (ev.kind === 'review/waived' || ev.kind === 'acceptance/passed' || ev.kind === 'acceptance/failed'
                || orchestrationResume)
                this.pendingWake.add(ev.chainId);
            if (ev.kind === 'acceptance/passed' || ev.kind === 'acceptance/failed') {
                return new Promise((resolve, reject) => {
                    const waiters = this.pendingAcceptance.get(ev.chainId) ?? [];
                    waiters.push({ resolve, reject });
                    this.pendingAcceptance.set(ev.chainId, waiters);
                });
            }
            return;
        }
        this.inFlight.add(ev.chainId);
        let wakeFailed = false;
        let wakeError;
        let firstRound = true;
        try {
            do {
                this.pendingWake.delete(ev.chainId);
                const waiters = this.pendingAcceptance.get(ev.chainId) ?? [];
                this.pendingAcceptance.delete(ev.chainId);
                const acceptance = waiters.length > 0 || (firstRound && (ev.kind === 'acceptance/passed' || ev.kind === 'acceptance/failed'));
                firstRound = false;
                try {
                    await this.wakeImpl(ev.chainId, acceptance);
                    for (const waiter of waiters)
                        waiter.resolve();
                }
                catch (error) {
                    for (const waiter of waiters)
                        waiter.reject(error);
                    if (!wakeFailed)
                        wakeError = error;
                    wakeFailed = true;
                }
            } while (this.pendingWake.has(ev.chainId));
        }
        finally {
            this.inFlight.delete(ev.chainId);
        }
        if (wakeFailed)
            throw wakeError;
    }
}
