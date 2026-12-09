import { Service, type Context } from '@deepseek-ai/cordis';
import { KanbanService } from '../domain/kanban-service.js';
import { type ShellRunExec } from './shell-runner.js';
import type { EvidenceCheckSummary } from '../domain/kanban-service.js';
import { type ContractArtifactStore } from '../domain/execution-contract.js';
import type { KanbanConfig } from '../config.js';
import type { ConfigProvider } from './config-provider.js';
import type { BoardState, Handoff, Role, Task } from '../domain/types.js';
import type { GetToolCaller } from '../tools/tool-caller.js';
import { type ContractProductionInput } from './contract-production.js';
import { ContractPublicationService } from './contract-publication.js';
declare module '@deepseek-ai/cordis' {
    interface Context {
        kanban: KanbanProvider;
    }
}
export declare class KanbanProvider extends Service {
    readonly service: KanbanService;
    /** GUI retry 的任务执行器（由 startDispatcher 装配后注入；webServer 先于 agents 就绪时可为 null）。 */
    runner: {
        runTask(taskId: string): Promise<void>;
    } | null;
    /** 整链硬删除后的联动钩子（由 startDispatcher 装配注入）：dispatcher 游标同步 + V 编排 entry 清理。
     *  purge 收缩事件流后新事件 seq 可能低于运行中实例内存游标，若不同步则删链后新建链的可唤醒事件被永久跳过。 */
    onChainDeleted: ((chainId: string) => Promise<void> | void) | null;
    /** 人工确认后的 dispatcher merge handler；没有 dispatcher 时 GUI 返回 503。 */
    onMergeConfirmed: ((chainId: string) => Promise<'merged' | 'failed' | 'skipped'>) | null;
    /** 闸执行证据落盘根（构造期算好，来自 `config.storageDir`；writeGateLog 内部再拼 `gate-logs/<taskId>.log`）。 */
    private readonly gateLogDir;
    private readonly contractArtifacts?;
    /** Provider-local optional injection used by the main-session wiring after KanbanProvider construction. */
    private runtimeContractArtifacts?;
    private readonly runtimeConfigProvider;
    constructor(ctx: Context, config: KanbanConfig, configProvider: ConfigProvider, contractArtifacts?: ContractArtifactStore);
    /** Build one production v2 execution adapter from the authenticated tool surface. */
    contractExecutionForTool(input: ContractProductionInput): Promise<import("./contract-production.js").ContractProductionExecution>;
    /** Wake the chain owner only after the exact D request and block are durable. */
    notifyRevisionApprovalOwner(input: {
        chainId: string;
        taskId: string;
        candidateId: string;
    }): boolean;
    private verifyCurrentContractInputs;
    verifyCompletedW3Publication(state: BoardState, taskId: string, readPage: (pagePath: string) => Promise<{
        path: string;
        rawMd: string;
    }>): Promise<boolean>;
    readCloseoutReviewArtifact(ref: import('../domain/execution-contract.js').ArtifactRef): Promise<unknown>;
    private verifyCompletionContractInputs;
    private verifyDeliveryLintEvidence;
    /** Inject the same reviewed artifact store used by planning; absence remains fail-closed. */
    setContractArtifactStore(store: ContractArtifactStore): void;
    /** Build a production publication coordinator over the same persisted board and artifact store. */
    contractPublicationService(): ContractPublicationService;
    private installReviewCompletionPreflight;
    /**
     * Install the v2 execution tools into one D or DT agent scope.
     *
     * The DT needs the targeted re-verification tool for its independent review;
     * every tool still refuses a caller that is not the bound role.
     */
    installContractToolsForAgent(role: Role, agentCtx: Context, taskId: string, getCaller: GetToolCaller): void;
    private evaluateGateV2;
    /**
     * Deliver a docs-only plan item without a command run.
     *
     * A docs-only item declares no runner, so there is nothing to execute and
     * no GREEN run to produce. What the system can still prove is the scope of
     * the delivery: the trusted Git difference of this round, compared against
     * the files the plan approved for that item. The result is a separate
     * verification record — it never claims that a command ran.
     */
    private evaluateDocsOnlyGate;
    private evaluateDeliveryLint;
    private contractFailureCount;
    /**
     * The trusted changed-file scope of this round.
     *
     * The scope is the final Git worktree difference from the round's baseline,
     * including untracked files. It never comes from delivery metadata: a model
     * cannot declare its own scope.
     *
     * New V2 deliveries use their persisted task worktree anchor; rework starts
     * at the completed source D commit rather than the original policy baseline.
     * A round that commits in two steps is linted over both steps.
     *
     * `null` means the difference could not be determined — the caller then
     * refuses the delivery instead of assuming a scope.
     */
    private trustedChangedFiles;
    /** The policy baseline remains the source of the approved lint script. */
    private approvedLintBaseline;
    /** Verify the durable worktree binding before deriving this D task's diff base. */
    private lintDiffBase;
    /** 环境类放行留痕计数（F4，只观测不拦截）：数同 task 已发生的「环境类」`task/gate-skipped` 事件，
     *  把本次算作第 N 次拼进 reason（`环境类放行（本任务累计第 N 次）：<原因>`）——让"闸长期环境类放行、
     *  实际没在把关"这件事在事件流里可见。E5 不变：**不计 D 的账、不消耗 bounces**，也不改 verdict。
     *  事件读取失败只降级为不计数（可观测增强绝不阻断闸）。 */
    private annotateEnvSkip;
}
/** 评审证据核验 hook 的装配依赖（PR2）：配置热读 + 看板状态快照。
 *  抽成工厂把「父卡 delegation 留痕 + issues 三级核验 + 合并返回」这段装配路径变为可单测（此前仅纯函数被覆盖）。 */
export interface EvidenceCheckHookDeps {
    configProvider: ConfigProvider;
    snapshot: () => Promise<BoardState>;
    /** 惰性取执行器（`shellExecFrom(ctx)`）；拿不到 → null → 重放走 could-not-replay（不阻断）。 */
    exec?: () => ShellRunExec | null;
}
/** 装配 DT 卡 complete 的评审证据三级核验 hook（缺证标记/纸面核对/白名单重放）。
 *  函数体逐字搬移自 KanbanProvider 构造期闭包：只把 this.service.snapshot()/configProvider 换成 deps 注入。
 *  行为不变（非阻塞）：无新 throw；意外异常记日志返回 null；issues 为空且无 delegation 条目 → null。 */
export declare function buildEvidenceCheckHook(deps: EvidenceCheckHookDeps): (task: Task, handoff: Handoff) => Promise<EvidenceCheckSummary>;
/** 只读解析 TDD 计划的基线提交（/openspec 建卡前填充 baselineRef/baselineSha）：
 *  目标分支（或 origin/HEAD / HEAD）的 commit。失败返回 null——domain 不 spawn，调用方决定放行或拒绝。 */
export declare function resolveTddBaseline(repoDir: string, ref: string | null): Promise<{
    ref: string;
    sha: string;
} | null>;
