import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { probeOcr } from '../services/ocr-cli.js';
import { type AgentModelOptions } from './model-candidates.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
/** turn 级错误分类（环境中止 ≠ 角色不收敛）：config（模型/effort/模板变量，重派必撞 → block 等人工修）/
 *  transient（配额、限流、网络类 → failTask(infra)）/ unknown（计入 attempts 有界重试）。
 *  三种去向都不写 protocol_violation、不烧 PV 护栏预算——环境错误不是角色协议违规。 */
export declare function classifyTurnError(code: string | null, message: string): 'config' | 'transient' | 'unknown';
/** 配置类错误的可执行修法（字段/取值/配置位置），拼进 block reason 供用户直接改配置。 */
export declare function describeConfigError(code: string | null, message: string): string;
/** 每任务一次性角色 agent：创建/resume、上下文组装、协议违规检测。 */
export declare class AgentRunner {
    private readonly ctx;
    private readonly kanban;
    private readonly configProvider;
    private readonly wiki;
    private readonly defaultModel;
    private readonly probeOcrFn;
    private readonly storageDir?;
    constructor(ctx: Context, kanban: KanbanService, configProvider: ConfigProvider, wiki: WikiVaultClient, defaultModel?: AgentModelOptions, deps?: {
        probeOcrFn?: typeof probeOcr;
        storageDir?: string;
    });
    private persistRevisionActivationAfterSpawn;
    runTask(taskId: string, runtimeIdentity?: RuntimeIdentity): Promise<void>;
    private stopRuntimeForError;
    /**
     * 在真正创建会话前复核跨实例准入。
     *
     * 陈旧回收只把**占位路径**易主，无法通知旧持有者（它手里的准入对象仍然「有效」）。
     * 若不复核，旧持有者会与接管者同时为同一张卡创建会话 —— 正是本机制最初要防的事故形态。
     * 复核失败即放弃创建（fail-closed），不建第二个会话。
     */
    private createWithAdmission;
    /** D(execute) 目标仓库在会话工作空间外时，跑 D 前询问用户是否允许。
     *  经 ctx.userQuestions（GUI 弹窗）单次询问；无询问通道或拒绝 → 返回 false（由调用方 claim+block 等待人工放行）。 */
    private requestRepoPermission;
}
