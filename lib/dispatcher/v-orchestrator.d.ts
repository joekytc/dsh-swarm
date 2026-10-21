import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import type { AgentModelOptions } from './model-candidates.js';
import { type AgentLike } from './v-session.js';
import { type ChainOrchestration } from './phase-model.js';
export declare class VOrchestrator {
    private readonly ctx;
    private readonly kanban;
    private readonly agents;
    private readonly configProvider;
    private readonly orchestrations;
    private readonly wiki;
    private readonly defaultModel;
    constructor(ctx: Context, kanban: KanbanService, agents: {
        create(o: unknown): Promise<{
            agent: AgentLike;
        }>;
        resume(o: unknown): Promise<{
            agent: AgentLike;
        }>;
    }, configProvider: ConfigProvider, orchestrations: Map<string, ChainOrchestration>, wiki: WikiVaultClient, defaultModel?: AgentModelOptions);
    private currentPhase;
    /** stall 自动再唤醒上限（同一阶段连续零产出 → 自动重试 ≤3 次，间隔递增）后放弃并显形。 */
    private static readonly STALL_REWAKE_LIMIT;
    /** stall 再唤醒基础延迟（按 stallCount 倍增：5s/10s/15s），给瞬时故障/采样波动恢复窗口。 */
    private static readonly STALL_REWAKE_DELAY_MS;
    private rewakeTimers;
    /** 已写能力缺失留痕的链（同进程只写一次，防每轮唤醒重复事件）。 */
    private capabilityAlarmed;
    /** 同链 wakeV 并发防护：在途时后续唤醒合并为 pending，完成后补跑一次（事件不丢）。 */
    private waking;
    private pendingWake;
    /** orchestration 变更回调（dispatcher 注入 saveOrchs）——stall re-wake 路径绕过
     *  EventWaker，其 stallCount/phase 变化需自行落盘，防重启丢重试进度。 */
    onOrchChange?: () => void;
    wakeV(chainId: string): Promise<void>;
    /** stall 自动再唤醒（≤3 次）。同链 pending 幂等；建卡成功（stallCount=0）后到期的
     *  re-wake 自动作废（回调内按 stallCount 判空跳过）。 */
    private scheduleRewake;
    /** 清理待触发的 re-wake 定时器（插件 dispose 时调用）。 */
    dispose(): void;
    /** 链级看门狗（Dispatcher，防线①）探针：编排 entry；无 entry 返回 null。 */
    orchestrationOf(chainId: string): ChainOrchestration | null;
    /** 链级看门狗探针：该链是否有在途唤醒 / 待补跑唤醒 / 待触发再唤醒——任一为真视为「有人在管」。 */
    isWakeInFlight(chainId: string): boolean;
    /** 链级看门狗重唤醒入口（Dispatcher 防线①）：复用 wakeV（同链并发合并/补跑幂等内建）。 */
    wake(chainId: string): Promise<void>;
    private wakeVInner;
    /** 阻塞复核幂等判定：任务最近一次 task/blocked 之后已存在 [blocked-review] 开头的评论。
     *  注：at 为 Date.now() 毫秒精度，block 与评论可能同毫秒（测试/快路径实测碰撞）→ 用 seq 比较（确定性）。 */
    private hasBlockReview;
    private advance;
}
