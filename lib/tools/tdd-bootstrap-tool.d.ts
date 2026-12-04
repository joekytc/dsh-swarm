/** tdd_bootstrap：只执行已冻结且已批准的 TddPlan（writeFiles → installCommand → probeCommand）。
 *  未冻结/不可用/已有 runner 时不做任何事，交由 D 按计划逐字执行。 */
import { type ToolDefinition as ToolDef } from '@deepseek-ai/dsh-tools';
import { type GetToolCaller } from './tool-caller.js';
import type { KanbanService } from '../domain/kanban-service.js';
import type { TddPlanPayload } from '../domain/tdd-plan.js';
import { type BootstrapResult } from '../services/tdd-bootstrap.js';
export interface TddBootstrapRunner {
    (plan: TddPlanPayload, repoDir: string, meta: {
        stack?: string;
    }): Promise<BootstrapResult>;
}
export interface TddBootstrapToolDeps {
    kanban: KanbanService;
    /** 兼容既有配置；enabled=false 时明确跳过执行。 */
    config?: () => {
        enabled?: boolean;
        verifiedStacks?: string[];
    } | undefined;
    run?: TddBootstrapRunner;
    getCaller?: GetToolCaller;
}
/** 从批准计划依赖给出仅用于展示/核对的 framework hint；它不是执行门。 */
export declare function inferTddStack(plan: TddPlanPayload): string | undefined;
export declare function buildTddBootstrapTool(deps: TddBootstrapToolDeps): ToolDef;
