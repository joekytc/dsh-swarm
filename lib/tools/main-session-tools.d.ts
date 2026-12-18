import type { Context } from '@deepseek-ai/cordis';
import type { PrefixRoutes } from '../config.js';
import type { ConfigProvider } from '../services/config-provider.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import type { V2ReadinessBinding, V2ReadinessRequest } from '../domain/execution-contract-version.js';
/** v2 规划上下文（/plan: 捕获 → planning_checklist_save 回写 → /openspec: 建链）。模块级内存，随插件进程存活。 */
export interface PlanningContext {
    workspaceDir: string | null;
    sessionId: string;
    checklist: PlanningChecklist | null;
    checklistRef: string | null;
    checklistSource: 'kb' | 'local-kb' | 'temp' | null;
    /** /plan: rest 原始需求描述（建链默认标题来源，优先级最高）。 */
    requirementName: string | null;
    /** 蜂群模式标记：kanban_route 触发方式（intent=swarm / 前缀=prefix）；planning_checklist_save 指导文案分叉数据源。 */
    mode?: 'swarm' | 'prefix' | null;
}
/** Host/application assembly may inject a reviewed artifact store; this module never constructs one. */
export interface MainSessionToolsDeps {
    contractArtifactStore?: ContractArtifactStore;
    /** Optional trusted, read-only current-artifact readiness source. Missing source keeps open mode closed. */
    resolveV2Readiness?: (request: V2ReadinessRequest) => Promise<V2ReadinessBinding | null>;
    /** Test seam for an unavailable local KB; production always uses the configured local llm-wiki root. */
    localWikiUnavailable?: () => boolean;
    localWikiClient?: WikiVaultClient;
}
export declare const planningBySession: Map<string, PlanningContext>;
export declare const KANBAN_HANDOFF_RULE: (routes: PrefixRoutes, opts?: {
    swarm?: boolean;
}) => string;
/** 防线③：/openspec: 成功后的逐链确定性叙述规则（2026-09-04 mtmgp81q：模型口播 ch_1_mtjrhkrf
 *  与工具结果 ch_1_mtmgp81q 脱节）。逐字引用锚点 + firstCard 成败结论；整包缓存回放仍可能
 *  绕过 prompt 层——最终防线是链级看门狗（防线①）。 */
export declare function buildOpenspecNarrationRule(r: {
    chainId: string;
    specCardId: string;
    firstCard?: {
        taskId: string;
        status: string;
    } | {
        pending: true;
    };
}): string;
export declare const RETIRED_PLANNING_TOOL_RECOVERY = "planning_prefetch and planning_prd_collect were retired in 0.5.4. Recovery: upgrade dsh-swarm to >=0.5.4 and clean the residual persona registration (stale installed lib or leftover persona asset). Official research flow: parent agent -> planning_research_code / planning_research_doc / planning_research_web official subagents -> parent planning_checklist_save.";
/** Fail-closed assembly self-check: refuse a main-session tool surface that still exposes retired planning tools. */
export declare function assertNoRetiredPlanningTools(names: readonly string[]): void;
/** v2 主会话工具面：/plan: 捕获规划上下文（零副作用）→ planning_checklist_save 回写 → /openspec: 建链。
 *  工具面 = kanban_route + 只读 kanban 子集 + spec_card_view + planning 工具；
 *  无 spec_card_edit/approve、无 kanban_create/complete/block（主会话越权写由工具面裁剪 + 装配期退役自检双保险）。 */
export declare function registerMainSessionTools(ctx: Context, configProvider: ConfigProvider, deps?: MainSessionToolsDeps): void;
/** 需求调查子代理工具面裁剪：agent/created 时按统一身份判定裁剪继承工具面。 */
export declare function registerPlanningChildToolScope(ctx: Context): void;
