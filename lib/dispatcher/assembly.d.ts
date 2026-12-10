import type { Context } from '@deepseek-ai/cordis';
import type { ConfigProvider } from '../services/config-provider.js';
import { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { EventWaker } from './event-waker.js';
import type { ChainOrchestration } from './phase-model.js';
import { VOrchestrator } from './v-orchestrator.js';
import { AgentRunner } from './agent-runner.js';
import { Watchdog } from './watchdog.js';
import { ChainAuditor } from './chain-auditor.js';
import type { AgentModelOptions } from './model-candidates.js';
import type { KanbanService } from '../domain/kanban-service.js';
import { Dispatcher } from './dispatcher.js';
/** 读取部署默认模型（settings 的 agent-default-model 优先，其次 dsh-agent-default-model），角色未单独配置时回退使用。 */
export declare function resolveDefaultModel(ctx: Context): AgentModelOptions | undefined;
/** 注册 bash 大输出落盘策略（宿主 bash 工具，按 exec.name 限定）。 */
export declare function registerBashResultOffload(ctx: Context): () => void;
/** Log wake failures and always settle; strict callers also receive wake failures. */
export declare function makeWakeImpl(wakeV: (chainId: string) => Promise<void>, logFile: string, onSettled: () => void, options?: {
    strict?: boolean;
}): (chainId: string) => Promise<void>;
/** 调度层运行时组件纯对象（design.md D4）：恰好 13 个组件依赖。钩子注册、guard 注册、
 *  provider 注入、dispose、start、IIFE 等副作用装配一律不进 runtime（注册即副作用、
 *  随 dispose 清理，副作用非组件依赖），全部留在 startDispatcherInner 装配批。 */
export interface DispatcherRuntime {
    kanban: KanbanService;
    wiki: WikiVaultClient;
    defaultModel: AgentModelOptions | undefined;
    orchestrations: Map<string, ChainOrchestration>;
    saveOrchs: () => void;
    vOrch: VOrchestrator;
    auditor: ChainAuditor;
    runner: AgentRunner;
    watchdog: Watchdog;
    dispatcher: Dispatcher;
    waker: EventWaker;
    logFile: string;
    storageDir: string;
}
/** 构造调度层全部组件（纯构造、零副作用装配）：构造语句按原 startDispatcherInner 相对顺序
 *  （kanban → wiki → defaultModel → orchestrations/saveOrchs → vOrch → auditor → waker →
 *  runner → watchdog → dispatcher）。 */
export declare function buildDispatcherRuntime(ctx: Context, configProvider: ConfigProvider, storageDir: string, logFile: string, provider: KanbanProvider, agents: unknown): DispatcherRuntime;
/** 注册 standalone/child role 全局执行护栏；成功前不得安装可启动这些角色的 preset。 */
export declare function registerGlobalRoleGuards(ctx: Context, configProvider: ConfigProvider, kanban: KanbanService): void;
/** Role presets are made available only after their global execution guards are live. */
export declare function installRolePresetsAfterGuards<T>(ctx: Context, configProvider: ConfigProvider, kanban: KanbanService, installPresets: () => T): T | Promise<Awaited<T>>;
/** Dispatcher ticks start only after the asynchronous runtime preset registration is complete. */
export declare function startDispatcherAfterRolePresets<T>(installation: PromiseLike<unknown>, start: () => T, signal?: AbortSignal): Promise<T | undefined>;
export interface DispatcherTeardown {
    stop(): void;
}
export declare function claimRuntimeSlot(teardown: DispatcherTeardown, logFile: string): void;
export declare function releaseRuntimeSlot(teardown: DispatcherTeardown): void;
export declare function startDispatcher(ctx: Context, configProvider: ConfigProvider): void;
