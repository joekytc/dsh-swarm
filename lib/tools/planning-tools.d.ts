import { PlanningPolicyApprovalContinuationStore, type UserQuestionsLike } from '../services/tdd-plan-confirmation.js';
import type { RuntimeUserInputEvidence } from '../services/runtime-user-input.js';
import { type CustomScriptFact, type TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import { type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { KanbanService } from '../domain/kanban-service.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { type PlanningChecklist } from '../domain/planning-checklist.js';
import { type CapabilityInstaller, type CapabilityProbe } from '../domain/capability.js';
import { type RuntimeCapabilityFacts } from '../services/capability-probe.js';
import type { ToolCaller, ToolExecContext } from './tool-caller.js';
import type { AgentModelOptions } from '../dispatcher/model-candidates.js';
import type { PrefixRoutes } from '../config.js';
import type { V2AdmissionMode } from '../domain/execution-contract-version.js';
/** 工具运行时上下文（dsh-tools ToolRunContext 窄型）：agent loop 注入调用者 Agent 与取消信号。 */
export interface PlanningExecContext {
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
    localWiki?: WikiVaultClient;
    localWikiAvailable?: () => boolean;
    getCaller(exec?: ToolExecContext): ToolCaller;
    tempDir(): string;
    pagePrefix?: string;
    /** KB 双模式：local 时 checklist/learning 落本地库命名空间（wiki/queries/checklists/、wiki/synthesis/learnings/），缺省 remote。 */
    kbMode?: 'remote' | 'local';
    ownerSessionId?: string;
    planningCacheKey?: (exec?: PlanningExecContext) => string;
    /** 斜杠命令前缀路由（单一事实源），用于 description 文案派生。 */
    prefixRoutes: PrefixRoutes;
    defaultModel?: AgentModelOptions;
    /** 清单落库成功回调（kb 与 temp 两分支各调一次），供 main-session-tools 回写 planningBySession。 */
    onChecklistSaved?(saved: {
        ref: string;
        source: 'kb' | 'temp';
        checklist: PlanningChecklist;
    }, exec?: PlanningExecContext): void;
    /** memory.enabled；false 时 planning_memory_recall 返回 disabled 提示（planning_learning_save 不受影响）。 */
    memoryEnabled?: boolean;
    /** 闸1：/plan: 捕获的当前工作区（main-session-tools 注入）；非 null 且与清单 localPath 不一致 → 阻断落库。 */
    resolveWorkspaceDir?: (exec?: PlanningExecContext) => string | null;
    resolvePrimaryRepoDir?: (exec?: PlanningExecContext) => string | undefined;
    /** Read-only TDD check against the target repository baseline; omitted only by isolated tool tests. */
    userQuestions?: UserQuestionsLike;
    /** Host-recorded raw user message evidence; only exact later input may continue a timed-out approval. */
    runtimeUserInput?: Pick<RuntimeUserInputEvidence, 'resolveMessage'>;
    /** Session-scoped timeout continuation state; cleared when its main session is disposed. */
    policyApprovalContinuations?: PlanningPolicyApprovalContinuationStore;
    tddPlanPreflight?: (repoDir: string, baseBranch: string | null, plan: unknown) => Promise<{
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
    /** Resolve the mode of the calling planning session.
     *  'swarm' 时 checklist_save 成功返回体附 nextStep 确认闸指引；前缀模式返回体不变。 */
    flowMode?: (exec?: PlanningExecContext) => 'swarm' | 'prefix' | null;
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
/** 主 agent 规划期工具：需求澄清清单落库（KB 优先/临时目录兜底）+ 人类专属 KB 只读召回。 */
export declare function buildPlanningTools(deps: PlanningToolDeps): ToolDefinition[];
