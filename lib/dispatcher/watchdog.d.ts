import type { KanbanService } from '../domain/kanban-service.js';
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
export declare class Watchdog {
    private timer;
    private readonly kanban;
    private readonly cfg;
    private readonly agents?;
    private readonly logFile?;
    constructor(kanban: KanbanService, cfg: {
        staleTimeoutSeconds: number;
        maxRetries: number;
    }, agents?: unknown, logFile?: string);
    tick(now?: number): Promise<void>;
    /** Newest event that proves the host started work on this card: a claim or a
     *  runtime attempt start both outrank an older heartbeat from a dead attempt. */
    private lastActivityAt;
    start(intervalMs: number): void;
    stop(): void;
}
