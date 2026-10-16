import { Service, type Context } from '@deepseek-ai/cordis';
import { KanbanService } from '../domain/kanban-service.js';
import type { EvidenceCheckSummary } from '../domain/kanban-service.js';
import type { KanbanConfig } from '../config.js';
import type { ConfigProvider } from './config-provider.js';
import type { BoardState, Handoff, Task } from '../domain/types.js';
declare module '@deepseek-ai/cordis' {
    interface Context {
        kanban: KanbanProvider;
    }
}
export declare class KanbanProvider extends Service {
    readonly service: KanbanService;
    /** GUI retry 的任务执行器（由 startDispatcher 装配后注入；webServer 先于 agents 就绪时可为 null）。 */
    runner: {
        runTask(taskId: string): Promise<void>;
    } | null;
    /** 整链硬删除后的联动钩子（由 startDispatcher 装配注入）：dispatcher 游标同步 + V 编排 entry 清理。
     *  purge 收缩事件流后新事件 seq 可能低于运行中实例内存游标，若不同步则删链后新建链的可唤醒事件被永久跳过。 */
    onChainDeleted: ((chainId: string) => Promise<void> | void) | null;
    /** 人工确认后的 dispatcher merge handler；没有 dispatcher 时 GUI 返回 503。 */
    onMergeConfirmed: ((chainId: string) => Promise<'merged' | 'failed' | 'skipped'>) | null;
    private readonly gateLogDir;
    constructor(ctx: Context, config: KanbanConfig, configProvider: ConfigProvider);
}
/** 评审证据核验 hook 的装配依赖（PR2）：配置热读 + 看板状态快照。
 *  抽成工厂把「父卡 delegation 留痕 + issues 三级核验 + 合并返回」这段装配路径变为可单测（此前仅纯函数被覆盖）。 */
export interface EvidenceCheckHookDeps {
    configProvider: ConfigProvider;
    snapshot: () => Promise<BoardState>;
}
/** 装配 DT 卡 complete 的评审证据三级核验 hook（缺证标记/纸面核对/白名单重放）。
 *  函数体逐字搬移自 KanbanProvider 构造期闭包：只把 this.service.snapshot()/configProvider 换成 deps 注入。
 *  行为不变（非阻塞）：无新 throw；意外异常记日志返回 null；issues 为空且无 delegation 条目 → null。 */
export declare function buildEvidenceCheckHook(deps: EvidenceCheckHookDeps): (task: Task, handoff: Handoff) => Promise<EvidenceCheckSummary>;
