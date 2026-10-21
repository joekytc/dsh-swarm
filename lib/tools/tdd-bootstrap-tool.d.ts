/** tdd_bootstrap：只执行已冻结的 TddPlan（writeFiles → installCommand → probeCommand）。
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
    /** 配置读取（缺省不启用 verified 自动执行）。 */
    config?: () => {
        enabled?: boolean;
        verifiedStacks?: string[];
    } | undefined;
    run?: TddBootstrapRunner;
    getCaller?: GetToolCaller;
}
/** 首批 verified 栈从计划依赖推断；识别不出即 fallback（不猜框架）。 */
export declare function inferTddStack(plan: TddPlanPayload): string | undefined;
export declare function buildTddBootstrapTool(deps: TddBootstrapToolDeps): ToolDef;
