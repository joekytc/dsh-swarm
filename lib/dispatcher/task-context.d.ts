/** 任务上下文纯拼装（agent-runner.ts 三拆之第一拆）：按角色/链状态组装派发给角色 agent 的
 *  prompt 上下文。纯函数——只读 configProvider 与 snapshot，无状态机写、无副作用
 *  （ensureLocalKbRoot 幂等建库根除外，与原实现一致）。 */
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { Task } from '../domain/types.js';
/** A V2 contract-view refusal stops dispatch without falling back to legacy prompts.
 *  The runner records a runtime interruption; after the persisted chain facts are
 *  repaired, the user can continue the same card with the full contract reloaded. */
export declare class ContractContextUnavailableError extends Error {
    constructor(message: string);
}
/** 组装派发上下文（原 AgentRunner 私有方法拆模块函数）：方法体与全部技术注释逐字随迁，
 *  唯一差异 this.configProvider → configProvider 显式传参。 */
export declare function buildContext(configProvider: ConfigProvider, task: Task, state: Awaited<ReturnType<KanbanService['snapshot']>>, resume: boolean): string;
