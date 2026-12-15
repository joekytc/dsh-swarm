/** 任务上下文纯拼装：V2 角色合同派发上下文。
 *
 * 历史链已只读；非 V2 链不生成执行 prompt，避免出现第二套运行时合同。
 * V2 合同视图不可用时直接拒绝派发，不回退到任何降级 prompt。 */
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { Task } from '../domain/types.js';
/** A V2 contract-view refusal stops dispatch without falling back to a degraded prompt.
 *  The runner records a runtime interruption; after the persisted chain facts are
 *  repaired, the user can continue the same card with the full contract reloaded. */
export declare class ContractContextUnavailableError extends Error {
    constructor(message: string);
}
export declare function runnerContextAdditions(assignee: Task['assignee'], boundReviewTarget: boolean, ocrUnavailable: boolean): string;
/** 组装派发上下文。仅 V2 链可执行；legacy 链为只读历史，不生成执行 prompt。 */
export declare function buildContext(_configProvider: ConfigProvider, task: Task, state: Awaited<ReturnType<KanbanService['snapshot']>>, resume: boolean, delivery?: 'card' | 'delta' | 'retained-delta' | 'snapshot-action'): string;
