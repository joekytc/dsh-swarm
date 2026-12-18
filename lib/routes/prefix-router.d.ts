import { KanbanService } from '../domain/kanban-service.js';
import type { CapabilitySnapshot } from '../domain/capability.js';
import type { TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { type V2AcceptanceUserQuestions } from '../services/v2-chain-acceptance.js';
import { type PlanningStartProof } from '../services/planning-start-confirmation.js';
import type { PrefixRoutes } from '../config.js';
import { type V2AdmissionMode, type V2ReadinessBinding, type V2ReadinessRequest } from '../domain/execution-contract-version.js';
/** 防线D：/openspec: 建链后同步等待首张任务卡的最长时长与轮询间隔（fail-open：超时返回 pending，
 *  由链级看门狗接管）。可变对象供测试注入短值（vitest 文件级隔离）。 */
export declare const OPENSPEC_FIRST_CARD: {
    timeoutMs: number;
    pollIntervalMs: number;
};
export interface PrefixRouteResult {
    kind: 'plan' | 'openspec' | 'learning' | 'send' | 'none';
    chainId?: string;
    specCardId?: string;
    rest: string;
    brief?: string;
    guidance?: string;
    error?: string;
    /** /openspec: 建链结果；false=被护栏拦截（reason 说明原因），未建任何链/卡。 */
    approved?: boolean;
    reason?: string;
    /** 防线D：建链后同步等待的首卡结果。{taskId,status}=V 已建卡；{pending:true}=等待超时（fail-open，看门狗接管）。 */
    firstCard?: {
        taskId: string;
        status: string;
    } | {
        pending: true;
    };
    /** 本次建链使用的冻结能力快照（与 Chain.capabilities 同源）。 */
    capability?: CapabilitySnapshot;
}
export declare function parsePrefix(message: string, cfg: PrefixRoutes): PrefixRouteResult;
/** v2：/plan: 零副作用——不建链/规格卡/任务卡，仅返回路由结果（workspaceDir/sessionId 由 main-session-tools 捕获）。 */
export declare function handlePlanRoute(message: string, _service: KanbanService, cfg: PrefixRoutes, _ownerSessionId: string): Promise<PrefixRouteResult>;
export interface OpenspecPlanningInput {
    workspaceDir: string | null;
    checklist: PlanningChecklist;
    checklistRef: string;
    /** /plan: rest 原始需求描述；null=无 /plan: 捕获（回退 checklist.problem 首句/未命名需求）。 */
    requirementName?: string | null;
}
/** 建链依赖（可注入，测试不真探测）。能力快照只从清单读取，/openspec 不探测。 */
export interface OpenspecRouteDeps {
    confirmDraft?: (planning: OpenspecPlanningInput, renew?: boolean) => Promise<{
        ok: true;
        checklist: PlanningChecklist;
        proof: PlanningStartProof;
    } | {
        ok: false;
        reason: string;
        failure?: string;
    }>;
    restoreStart?: (planning: OpenspecPlanningInput) => Promise<PlanningStartProof | {
        failure: string;
    } | null>;
    validateStart?: (planning: OpenspecPlanningInput, proof: PlanningStartProof) => Promise<boolean>;
    /** TDD 计划基线解析（只读 git）；缺省用 kanban-provider 的实现，测试可注入。 */
    resolveBaseline?: (repoDir: string, ref: string | null) => Promise<{
        ref: string;
        sha: string;
    } | null>;
    /** 澄清期 TDD 预检；生产注入，测试可隔离。 */
    preflightTddPlan?: (repoDir: string, ref: string | null, plan: unknown, baseline?: {
        ref: string;
        sha: string;
    } | null) => Promise<TddPlanPreflightResult>;
    /** Injected interface only; missing or unverifiable receipts block before chain creation. */
    contractArtifactStore?: ContractArtifactStore;
    /** Real top-level user confirmation seam for the exact acceptance chain request. */
    userQuestions?: V2AcceptanceUserQuestions;
    execution?: {
        agent?: unknown;
        signal?: AbortSignal;
    };
    v2Admission?: {
        mode: V2AdmissionMode;
        resolveReadiness?: (request: V2ReadinessRequest) => Promise<V2ReadinessBinding | null>;
    };
    /** Narrow fault injection for the pre-write branch assembly check. Production omits it. */
    assembleTargetBranch?: (checklist: PlanningChecklist) => string | null;
}
/** v2：/openspec: 建链——从清单机械映射规格卡六段 → 挂 file-prefetch(仓库 localPath)+kb(清单页) → 批准 → executing。 */
export declare function handleOpenspecRoute(message: string, service: KanbanService, cfg: PrefixRoutes, planning: OpenspecPlanningInput, ownerSessionId: string, deps?: OpenspecRouteDeps): Promise<PrefixRouteResult>;
/** /learning 零副作用引导文案：命令串从 config 派生，歧义/未找到时注入主 agent。
 *  五类准入判据（0.3.1）：A 犯错教训 / B 可复用模式 / C 环境陷阱 / D 协作契约 / E 效率模式，
 *  全不满足 → 「无新经验」；样式/文案/字段名等一次性平凡变更明确排除。 */
export declare function buildLearningGuidance(routes: PrefixRoutes): string;
/** v2：/learning 零副作用——不建链建卡，仅机械提取证据包供主 agent 蒸馏。歧义返回候选列表，链不存在返回错误文本（不 throw）。 */
export declare function handleLearningRoute(message: string, service: KanbanService, cfg: PrefixRoutes, _ownerSessionId: string): Promise<PrefixRouteResult>;
