import { PlanningPolicyApprovalContinuationStore, type UserQuestionsLike } from '../services/tdd-plan-confirmation.js';
import type { RuntimeUserInputEvidence } from '../services/runtime-user-input.js';
import { type CustomScriptFact, type TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import { type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { KanbanService } from '../domain/kanban-service.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { type PrefetchManifest } from '../domain/prefetch-manifest.js';
import { type CapabilityInstaller, type CapabilityProbe } from '../domain/capability.js';
import { type RuntimeCapabilityFacts } from '../services/capability-probe.js';
import type { ToolCaller, ToolExecContext } from './tool-caller.js';
import { type PrefetchCacheState } from './prefetch-cache.js';
import type { AgentModelOptions } from '../dispatcher/model-candidates.js';
import type { PrefixRoutes } from '../config.js';
import type { V2AdmissionMode } from '../domain/execution-contract-version.js';
/** 工具运行时上下文（dsh-tools ToolRunContext 窄型）：agent loop 注入调用者 Agent 与取消信号，
 *  planning_prefetch 经官方子代理缝启动时需透传（parent + signal）。 */
export interface PrefetchExecContext {
    agent?: Agent;
    signal?: AbortSignal;
    callId?: string;
}
/** Resolve persistence ownership from the executing top-level agent, after caller authorization. */
export declare function planningSessionPrincipal(exec?: {
    agent?: {
        session?: unknown;
    };
}): string;
export interface PlanningToolDeps {
    service: KanbanService;
    wiki: WikiVaultClient;
    getCaller(exec?: ToolExecContext): ToolCaller;
    /** 真实实现：经官方子代理缝（ctx.subagents.start）启动只读预取子代理并返回其文本输出；测试注入 stub。
     *  parentAgent = 发起调用的主 agent（血缘/模型继承源），由 planning_prefetch 的 exec.agent 透传。 */
    spawnPrefetch?(prompt: string, workspaceDir: string, parentAgent?: Agent, signal?: AbortSignal): Promise<string>;
    /** 采集子代理缝：sourceUrl 是 planning_prd_collect 已 canonicalize 的唯一来源 URL；身份与取消信号来自 exec。 */
    spawnPrdCollect?(prompt: string, workspaceDir: string, sourceUrl: string, parentAgent?: Agent, signal?: AbortSignal): Promise<string>;
    tempDir(): string;
    pagePrefix?: string;
    /** KB 双模式：local 时 checklist/learning 落本地库命名空间（wiki/queries/checklists/、wiki/synthesis/learnings/），缺省 remote。 */
    kbMode?: 'remote' | 'local';
    ownerSessionId?: string;
    /** 斜杠命令前缀路由（单一事实源），用于 description 文案派生。 */
    prefixRoutes: PrefixRoutes;
    defaultModel?: AgentModelOptions;
    /** 清单落库成功回调（kb 与 temp 两分支各调一次），供 main-session-tools 回写 planningBySession。 */
    onChecklistSaved?(saved: {
        ref: string;
        source: 'kb' | 'temp';
        checklist: PlanningChecklist;
    }): void;
    /** memory.enabled；false 时 planning_memory_recall 返回 disabled 提示（planning_learning_save 不受影响）。 */
    memoryEnabled?: boolean;
    /** 闸1：/plan: 捕获的当前工作区（main-session-tools 注入）；非 null 且与清单 localPath 不一致 → 阻断落库。 */
    resolveWorkspaceDir?: () => string | null;
    /** 当前 /plan 的进程内预取缓存；尚未捕获工作区时返回 null。 */
    resolvePrefetchCache?: () => PrefetchCacheState | null;
    /** Read-only TDD check against the target repository baseline; omitted only by isolated tool tests. */
    userQuestions?: UserQuestionsLike;
    /** Host-recorded raw user message evidence; only exact later input may continue a timed-out approval. */
    runtimeUserInput?: Pick<RuntimeUserInputEvidence, 'resolveMessage'>;
    /** Session-scoped timeout continuation state; cleared when its main session is disposed. */
    policyApprovalContinuations?: PlanningPolicyApprovalContinuationStore;
    tddPlanPreflight?: (repoDir: string, targetBranch: string | null, plan: unknown) => Promise<{
        ok: boolean;
        code?: string;
        reason?: string;
        recommendation?: Extract<TddPlanPreflightResult, {
            ok: false;
        }>['recommendation'];
        scan?: Extract<TddPlanPreflightResult, {
            ok: false;
        }>['scan'];
        evidence?: string[];
        customScriptFacts?: CustomScriptFact[];
        baseline?: {
            ref: string;
            sha: string;
        } | null;
    }>;
    /** Explicitly injected persistence seam. Missing T03a-safe production assembly keeps v2 planning approval unavailable. */
    contractArtifactStore?: ContractArtifactStore;
    /** Effective contracts.v2Admission; non-closed modes require a verified EC before checklist persistence. */
    v2AdmissionMode?: () => V2AdmissionMode;
    /** 蜂群模式分叉：main-session-tools 注入 () => planningBySession.get('session_main')?.mode ?? null。
     *  'swarm' 时 checklist_save 成功返回体附 nextStep 确认闸指引；前缀模式返回体不变。 */
    flowMode?: () => 'swarm' | 'prefix' | null;
    /** 能力探测（澄清阶段）；缺省用真实探测，测试注入 stub。 */
    probe?: CapabilityProbe;
    /** 外部 CLI 项目本地安装；只由澄清阶段动作在人类显式同意后调用。 */
    installer?: CapabilityInstaller;
    requiredPresets?: string[];
    hardMcpDependencies?: string[];
    ocrPackage?: {
        packageName: string;
        version: string;
    } | null;
    /** Runtime seam for tests; production reads the executing agent's public tool and preset registries. */
    runtimeCapabilities?: (agent: Agent) => Promise<RuntimeCapabilityFacts>;
}
/** 主 agent 规划期工具：需求澄清清单落库（KB 优先/临时目录兜底）+ 只读仓库预取（子代理）。 */
export declare function buildPlanningTools(deps: PlanningToolDeps): ToolDefinition[];
/** planning_prefetch 完整返回体（未降级形态）。 */
interface PrefetchToolResult {
    ok: true;
    manifest: PrefetchManifest;
    tasks: Array<{
        scope: string;
        files: number;
        findings: number;
        reusedFindings: number;
    }>;
    /** true = 至少一个 task 在自纠重试后仍失败，其余成功结果已正常合并。 */
    partial?: boolean;
    failedTasks?: Array<{
        scope: string;
        attempts: number;
        error: string;
    }>;
    /** 机械纠偏留痕（行号改写、命令串当路径被丢弃等）。 */
    degraded?: string[];
}
/** 降级留痕：compact 截断 excerpt，anchors 仅保留 path/lines。 */
export interface PrefetchTruncation {
    excerptLimit: number;
    anchorsOnly: boolean;
    omittedExcerptChars: number;
    omittedFindings?: number;
    omittedFiles?: number;
    omittedDirtyFiles?: number;
    omittedTaskScopeChars?: number;
    omittedProcessChars?: number;
    omittedRepoChars?: number;
    /** 降级时给主 agent 的取全文指引（pagePath 由调用方在返回体顶部追加）。 */
    notice: string;
    /** compact 级是否已按 finding 收敛摘录条数。 */
    excerptsPerFinding?: number;
}
export interface PrefetchCompaction {
    body: Record<string, unknown>;
    /** null = 未超预算，body 即原样完整返回体。 */
    truncated: PrefetchTruncation | null;
}
/** 返回体体积预算的纯函数实现：小结果原样返回；超预算按 excerpt 阶梯压缩（每 finding 一条摘录），
 *  仍超预算再 anchors（evidence 只留 path/lines）。不读写任何外部状态。 */
export declare function compactPrefetchResult(full: PrefetchToolResult, pagePath?: string): PrefetchCompaction;
export {};
