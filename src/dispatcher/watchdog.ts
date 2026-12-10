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
      if (t.status === 'running' && state.chains.get(t.chainId)?.executionContractVersion === 2) {
        // The reclaim baseline is the newest host-activity fact, not the last
        // heartbeat alone: a task that was re-claimed after its previous
        // attempt stopped beating is alive again, and measuring it against the
        // older beat would reclaim a freshly started attempt on the first tick.
        const lastBeat = Math.max(
          t.heartbeats.at(-1) ?? Number.NEGATIVE_INFINITY,
          this.lastActivityAt(state, t.id),
        );
        const baseline = Number.isFinite(lastBeat) ? lastBeat : now;
        if (now - baseline > this.cfg.staleTimeoutSeconds * 1000) {
          await this.kanban.blockTask(t.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');
        }
      }
      // failed 任务不在此处理：Dispatcher.tick 负责 attempts<maxRetries 重派 / attempts≥maxRetries 熔断
    }
  }

  /** Newest event that proves the host started work on this card: a claim or a
   *  runtime attempt start both outrank an older heartbeat from a dead attempt. */
  private lastActivityAt(state: Awaited<ReturnType<KanbanService['snapshot']>>, taskId: string): number {
    let latest = Number.NEGATIVE_INFINITY;
    for (const event of state.events) {
      if (event.taskId !== taskId) continue;
      if (event.kind !== 'task/claimed' && event.kind !== 'runtime/attempt-started') continue;
      if (event.at > latest) latest = event.at;
    }
    return latest;
  }

  start(intervalMs: number): void {
    this.stop();
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
