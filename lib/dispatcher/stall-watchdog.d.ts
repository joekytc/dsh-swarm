import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState } from '../domain/types.js';
import type { DispatcherDeps } from './dispatcher.js';
/** 防线①：链级进度看门狗阈值。tick=2000ms × 45 ticks = 90s 无进展即重唤醒。 */
export declare const STALL_WATCHDOG_TICKS = 45;
/** 防线①：链级重唤醒上限（超限 [create-failed] + chain/blocked）。 */
export declare const STALL_WATCHDOG_REWAKE_LIMIT = 3;
export declare class ChainStallWatchdog {
    private readonly kanban;
    private readonly logFile;
    private readonly stallProbe;
    private stallState;
    constructor(deps: {
        kanban: KanbanService;
        logFile: string;
        stallProbe: DispatcherDeps['stallProbe'];
    });
    /** 防线①：链级进度看门狗（与 wakeVInner 内建 stall 互补，后者挂在 wakeVInner 内部，
     *  异常退出/挂起/未触发时失效——2026-09-04 mtmgp81q）。只看最终事实：
     *  executing 非 summary + 链上零非终态任务卡 + 无在途唤醒 + 本链无新看板事件，
     *  持续 STALL_WATCHDOG_TICKS 个 tick → 重唤醒（≤STALL_WATCHDOG_REWAKE_LIMIT 次）→
     *  仍停滞 → [create-failed] 评论（有锚点卡时）+ blockChain 终态（人工恢复=kanban_reopen_chain）。 */
    tick(state: BoardState): Promise<void>;
}
