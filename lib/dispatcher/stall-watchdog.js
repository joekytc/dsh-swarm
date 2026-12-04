import { logToFile } from './dispatcher-log.js';
/** 防线①：链级进度看门狗阈值。tick=2000ms × 45 ticks = 90s 无进展即重唤醒。 */
export const STALL_WATCHDOG_TICKS = 45;
/** 防线①：链级重唤醒上限（超限 [create-failed] + chain/blocked）。 */
export const STALL_WATCHDOG_REWAKE_LIMIT = 3;
export class ChainStallWatchdog {
    kanban;
    logFile;
    stallProbe;
    stallState = new Map();
    constructor(deps) {
        this.kanban = deps.kanban;
        this.logFile = deps.logFile;
        this.stallProbe = deps.stallProbe;
    }
    /** 防线①：链级进度看门狗（与 wakeVInner 内建 stall 互补，后者挂在 wakeVInner 内部，
     *  异常退出/挂起/未触发时失效——2026-09-04 mtmgp81q）。只看最终事实：
     *  executing 非 summary + 链上零非终态任务卡 + 无在途唤醒 + 本链无新看板事件，
     *  持续 STALL_WATCHDOG_TICKS 个 tick → 重唤醒（≤STALL_WATCHDOG_REWAKE_LIMIT 次）→
     *  仍停滞 → [create-failed] 评论（有锚点卡时）+ blockChain 终态（人工恢复=kanban_reopen_chain）。 */
    async tick(state) {
        if (!this.stallProbe)
            return;
        for (const chain of state.chains.values()) {
            if (chain.executionContractVersion !== 2)
                continue;
            if (chain.status !== 'executing') {
                this.stallState.delete(chain.id);
                continue;
            }
            const orch = this.stallProbe.orchestrationOf(chain.id);
            if (!orch || orch.phase === 'summary') {
                this.stallState.delete(chain.id);
                continue;
            }
            const seen = this.stallState.get(chain.id) ?? { ticks: 0, rewakes: 0, lastSeq: -1 };
            const set = () => this.stallState.set(chain.id, seen);
            // 本链最新事件 seq：有新事件 = 链有活动（任何 kind，含评论/心跳）。
            // 重置计数后不 continue：无新事件的首个观测 tick 即停滞计数起点（否则 45 tick 只累计 44，
            // 与 brief 测试「STALL_WATCHDOG_TICKS 个 tick → 重唤醒」差一拍——实测 2026-09-04）。
            let chainMaxSeq = -1;
            for (let i = state.events.length - 1; i >= 0; i--) {
                const e = state.events[i];
                if (e.chainId === chain.id) {
                    chainMaxSeq = e.seq;
                    break;
                }
            }
            if (chainMaxSeq > seen.lastSeq) {
                seen.lastSeq = chainMaxSeq;
                seen.ticks = 0;
                set();
            }
            if (this.stallProbe.isWakeInFlight(chain.id)) {
                seen.ticks = 0;
                set();
                continue;
            }
            const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
            if (chainTasks.some((t) => t.status !== 'done' && t.status !== 'archived')) {
                seen.ticks = 0;
                set();
                continue;
            }
            seen.ticks += 1;
            if (seen.ticks < STALL_WATCHDOG_TICKS) {
                set();
                continue;
            }
            if (seen.rewakes < STALL_WATCHDOG_REWAKE_LIMIT) {
                seen.rewakes += 1;
                seen.ticks = 0;
                set();
                logToFile(this.logFile, `[stall-watchdog] zero-progress chain=${chain.id} phase=${orch.phase} → rewake ${seen.rewakes}/${STALL_WATCHDOG_REWAKE_LIMIT}`);
                this.stallProbe.wake(chain.id).catch((err) => logToFile(this.logFile, '[stall-watchdog] wake failed chain=' + chain.id + ': ' + String(err)));
                continue;
            }
            // 终态显形
            const anchor = chainTasks.at(-1);
            if (anchor) {
                const already = state.events.some((e) => e.taskId === anchor.id && e.kind === 'task/commented' && String(e.payload['body'] ?? '').startsWith('[create-failed]'));
                if (!already) {
                    try {
                        await this.kanban.comment(anchor.id, `[create-failed] 看门狗：链持续无进展且自动重唤醒 ${STALL_WATCHDOG_REWAKE_LIMIT} 次未建卡（phase=${orch.phase}），已置 blocked，请人工处理。`, 'system');
                    }
                    catch (err) {
                        logToFile(this.logFile, '[stall-watchdog] comment failed chain=' + chain.id + ': ' + String(err));
                    }
                }
            }
            try {
                await this.kanban.blockChain(chain.id, `[stall-watchdog] phase=${orch.phase} 持续无进展，重唤醒 ${STALL_WATCHDOG_REWAKE_LIMIT} 次未建卡`);
            }
            catch (err) {
                logToFile(this.logFile, '[stall-watchdog] blockChain failed chain=' + chain.id + ': ' + String(err));
            }
            logToFile(this.logFile, `[stall-watchdog] chain=${chain.id} → blocked`);
            this.stallState.delete(chain.id);
        }
    }
}
