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
export class Watchdog {
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly kanban: KanbanService;
  private readonly cfg: { staleTimeoutSeconds: number; maxRetries: number };
  constructor(
    kanban: KanbanService,
    cfg: { staleTimeoutSeconds: number; maxRetries: number },
  ) { this.kanban = kanban; this.cfg = cfg; }

  async tick(now = Date.now()): Promise<void> {
    const state = await this.kanban.snapshot();
    for (const t of state.tasks.values()) {
      if (t.status === 'running') {
        const lastBeat = t.heartbeats.at(-1) ?? state.events.find((e) => e.taskId === t.id && e.kind === 'task/claimed')?.at ?? now;
        if (now - lastBeat > this.cfg.staleTimeoutSeconds * 1000) {
          if (state.chains.get(t.chainId)?.executionContractVersion === 2) {
            // V2: the runtime owns the attempt lifecycle, and projection forbids
            // task/failed on an adopted chain. Block with the exact reason so the
            // human disposition protocol can decide continue vs abandon.
            await this.kanban.blockTask(t.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');
          } else {
            await this.kanban.failTask(t.id, 'stale-reclaim', 'system'); // 超时回收发 failed（可重试），不直接 block
          }
        }
      }
      // failed 任务不在此处理：Dispatcher.tick 负责 attempts<maxRetries 重派 / attempts≥maxRetries 熔断
    }
  }

  start(intervalMs: number): void {
    this.stop();
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
