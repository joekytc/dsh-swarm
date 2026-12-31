import type { TddPlanAmendmentApproval } from './tdd-plan.js';
import type { EventStore } from './event-store.js';
import { type Actor } from './permissions.js';
import type { AuditEvidence, BoardState, Chain, ChecklistLifecycleVerdict, Handoff, KanbanEvent, SpecCard, SpecCardAttachment, SpecCardSections, Task, TaskMode, Role, ReviewEvidence, ReviewIssue } from './types.js';
import type { CapabilitySnapshot } from './capability.js';
import { type FailureFact, type FailureFactCategory } from './failure-fact.js';
import { type TransportCoercion } from './transport-coercion.js';
import { type TddPlanV1 } from './tdd-plan.js';
import { type ApprovalReceipt, type ContractArtifactStore, type ContractEvent, type ContractReviewResult, type DocsVerificationRecord, type GateV2CompletionGuard, type GateV2Outcome, type GreenFailureEntry, type PlanBody, type PlanningPolicyReceipt, type PolicyBody, type Ref, type RunRecord, type Versioned } from './execution-contract.js';
import { closeoutBinding } from './contract-policy.js';
import { type V2AcceptanceBinding, type V2AdmissionContext, type V2AdmissionMode } from './execution-contract-version.js';
import { type PlanningFactsScope, type PlanningApprovalBinding, type PlanningWriteIntent, type PlanningJournalEvent, type PlanningScope, type PendingRunnerScan, type V2AcceptanceJournalRecord } from './planning-journal.js';
import { type PlanningPrefetchFacts } from './planning-facts.js';
import type { V2AcceptanceRequestBinding, V2ChainAcceptanceReceipt } from './execution-contract-version.js';
import { type RuntimeActivationContext, type RuntimeDeliveryAnchor, type RuntimeControlReceipt, type RuntimeBlockedDispositionControl, type RuntimeBlockedDispositionInput, type RuntimeBlockedDispositionResult, type ContinueRuntimeInput, type ContinueRuntimeResult, type RuntimeIdentity, type RuntimeInterruption, type RuntimeFailureCategory, type RuntimeFinalization, type PhaseCardAdmission, type RuntimePolicySnapshot, type RuntimeRound, type RuntimeToolUse, type RuntimeToolUseAdmission, type RuntimeToolResult, type RuntimePhase, type RuntimeTarget } from './runtime-execution.js';
import type { ArtifactRef, RevisionCandidateRecord } from './execution-contract.js';
import type { PlanningChecklist } from './planning-checklist.js';
import type { AcceptanceCandidate, AcceptanceHumanSource, AcceptanceIssueBatch, AcceptanceScenarioResult } from './human-acceptance.js';
import { type RoleDeliveryContext } from './role-contract.js';
export type { RecentRejection } from './role-contract.js';
export type KanbanListener = (event: KanbanEvent) => void;
/** 首句：trim 后按首个换行或「。？！ 」截断；超长兜底 40 字（需求标题规范化）。 */
export declare function firstSentence(text: string): string;
export declare function contractGateFailureCategory(outcome: Extract<GateV2Outcome, {
    ok: false;
}>): FailureFactCategory;
/** 默认链标题：【需求】<一句话需求描述>。来源优先级 /plan: rest 首句 → checklist.problem 首句 → 未命名需求。 */
export declare function buildChainTitle(requirementName: string | null, _openspecRest: string, problem: string): string;
export interface GateV2HookContext {
    protocol: 2;
    taskId: string;
    taskChainId: string;
    sessionId: string;
    policyRef: Ref;
    planRef: Ref;
    worktreeDir: string;
    branch: string;
    commitHash: string;
    selectedFiles: readonly string[];
}
export interface GateV2HookResult {
    outcome: GateV2Outcome;
    run: RunRecord | null;
}
export interface ContractFailureAdmission {
    entry: GreenFailureEntry;
    count: number;
    limit: number;
    decision: 'continue' | 'human-decision-required';
}
export type ApprovedPolicy = {
    policy: Versioned<PolicyBody>;
    approval: ApprovalReceipt;
    approvalRef: string;
    artifactIdentity: string;
    deltaDigest?: never;
} | {
    policy: Versioned<PolicyBody>;
    approval: Extract<PlanningPolicyReceipt, {
        source: 'userMessage';
    }>;
    approvalRef: string;
    artifactIdentity: string;
    deltaDigest: string;
};
/** Build a correction reason carrying field path, expectation, received value and fix for each missing delivery key. */
export declare function formatDeliveryRequiredReason(missing: readonly string[], metadata: Readonly<Record<string, unknown>>): string;
export type CompletionPreflightLayer = 'delivery-keys' | 'checklist-contract' | 'checklist-lifecycle' | 'descriptor';
export interface CompletionPreflightIssue {
    layer: CompletionPreflightLayer;
    path: string;
    expected: string;
    actual: string;
    fix: string;
    owner: string;
}
export interface CompletionPreflightResult {
    readiness?: 'ready' | 'not-ready' | 'requires-execution' | 'completed';
    observedFingerprint?: string;
    checked?: string[];
    pendingChecks?: string[];
    taskId: string;
    role: Role;
    mode: TaskMode;
    ok: boolean;
    errors: CompletionPreflightIssue[];
    /** Transport-level type restorations applied before validation (numbers/arrays sent as strings). */
    coerced?: TransportCoercion[];
}
export declare function formatCompletionPreflightReason(result: CompletionPreflightResult): string;
/**
 * Some completion gates do not merely reject the payload: the formal receiver
 * seals the task into `blocked` (an invalid D delivery, and the checklist
 * lifecycle for D/DT/W3). A preflight-only short circuit would silently
 * downgrade that authority to "correctable rejection and keep running", so
 * those layers must still reach the formal completion path.
 *
 * W publication failures use a correctable fact and therefore only append a
 * completion rejection in both paths; they keep the richer preflight message.
 */
export declare function completionPreflightRequiresAuthoritativeGate(result: CompletionPreflightResult): boolean;
/** 评审证据核验汇总（PR2，非阻塞）：仅 DT 卡 complete 时调用，结果只发事件留痕
 * （differs/could-not-replay 不阻塞 complete、不改 verdict——转人工信号走事件流）。 */
export type EvidenceCheckSummary = {
    results: Array<{
        title: string;
        severity: string;
        state: string;
        detail: string;
    }>;
} | null;
/** DT 一致性输入通道（C7/M1，纯函数：只读 task parents / rework 溯源与 handoffs 映射，零 IO）：
 * 从 DT 卡 parents 对应任务的 handoff 取第一个 metadata.tdd.runner 非空字符串——
 * 首评卡父卡是 D 交卡；**复审卡父卡是 D 返工卡**，返工 D 未必重报 tdd.runner（未重报时 DT 侧
 * 正确写 go-unit 反而会被判不一致而误拦），故直接 parents 无 runner 时沿 `reworkOfTaskId`
 * 有界回溯原 D 卡（≤3 层、带去重防环），取第一个非空 runner。
 * 全部都没有 → null（validateReviewEvidence 回落 'vitest'，现网兼容）。 */
export declare const MAX_RUNNER_LOOKBACK_HOPS = 3;
export declare function resolveDeclaredRunner(parents: readonly string[], handoffs: ReadonlyMap<string, Handoff>, tasks: ReadonlyMap<string, Task>): string | null;
export declare class KanbanService {
    private state;
    private readonly store;
    /** 已投影到的日志字节偏移；下一次快照只读这之后新增的事件。 */
    private projectedOffset;
    private readonly reviewContextResolver?;
    private contractArtifacts;
    private readonly getKbUrlBase;
    private runtimeControlVerifier;
    private runtimeBlockedDispositionVerifier;
    private emitQueue;
    private readonly completingTasks;
    private readonly phaseCardAdmissions;
    private readonly listeners;
    private onChainExecutionDoneHook;
    private onTaskCompletedHook;
    private gateV2Hook;
    private gateV2CompletionHook;
    private reviewCompletionPreflight;
    private evidenceCheckHook;
    private checklistLifecycleHook;
    private readonly planningStore?;
    private readonly getV2AdmissionMode;
    /** Configured D true-failure budget per obligation; the service owns the limit. */
    private greenFailureLimit?;
    constructor(store: EventStore, getKbUrlBase?: () => string | undefined, planningStore?: EventStore<PlanningJournalEvent>, reviewContextResolver?: (task: Task, state: BoardState) => RoleDeliveryContext | null, getV2AdmissionMode?: () => V2AdmissionMode);
    /** Whether this event log can coordinate writes across OS processes. */
    get crossProcessWriteLockEnabled(): boolean;
    /** Bind the service-only control authority verifier once during plugin assembly. */
    setRuntimeControlVerifier(verifier: (receipt: RuntimeControlReceipt) => boolean): void;
    setRuntimeBlockedDispositionVerifier(verifier: (control: RuntimeBlockedDispositionControl, state?: BoardState) => boolean): void;
    private planningQueue;
    /** Session identity must be derived from the authenticated execution context by the caller. */
    beginPlanningFacts(sessionId: string, repoDir: string): Promise<PlanningFactsScope>;
    /** Only a trusted prefetch producer may register its own result. */
    recordPlanningFacts(scope: PlanningFactsScope, ref: ArtifactRef, sessionId: string): Promise<void>;
    readPlanningFacts(sessionId: string, repoDir: string): Promise<{
        scope: PlanningFactsScope;
        results: PlanningPrefetchFacts[];
    } | null>;
    private planningRecords;
    readPendingRunnerScan(scope: PlanningScope, sessionId: string): Promise<PendingRunnerScan | null>;
    readV2AcceptanceRequest(requestId: string): Promise<V2AcceptanceJournalRecord | null>;
    latestV2AcceptanceRequest(binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord | null>;
    isV2AcceptanceConsumed(requestId: string): boolean;
    registerV2AcceptanceRequest(requestId: string, binding: V2AcceptanceRequestBinding): Promise<V2AcceptanceJournalRecord>;
    recordV2AcceptanceDecision(requestId: string, receipt: V2ChainAcceptanceReceipt): Promise<V2AcceptanceJournalRecord>;
    private updateV2AcceptanceRequest;
    private updatePlanningScan;
    recordPendingRunnerScan(scope: PlanningScope, ref: ArtifactRef, sessionId: string): Promise<PendingRunnerScan>;
    approvePendingRunnerScan(scope: PlanningScope, ref: ArtifactRef, approval: PlanningApprovalBinding, sessionId: string): Promise<PendingRunnerScan>;
    intendPendingRunnerScanWrite(scope: PlanningScope, ref: ArtifactRef, intent: PlanningWriteIntent, sessionId: string): Promise<PendingRunnerScan>;
    consumePendingRunnerScan(scope: PlanningScope, ref: ArtifactRef, approvalRef: string, savedRef: string, sessionId: string, checklistArtifact: ArtifactRef): Promise<PendingRunnerScan>;
    /** Historical chains are replayable but not writable. */
    private assertWritableChain;
    private emit;
    /**
     * Run one write under the event log's cross-process lock.
     *
     * The in-process emit queue already serialises writes of one service instance;
     * the store lock serialises instances that share one event log across OS
     * processes. Both apply — neither replaces the other.
     *
     */
    private withExclusiveWrite;
    /** A correctable completion rejection is feedback on the same round. It must not
     *  terminalize the task: the role keeps ownership and can resubmit immediately. */
    private rejectCompletion;
    /**
     * Whether the delivery is a no-code-change delivery whose bundle holds up
     * against the persisted facts.
     *
     * The bundle is a model claim; the commit hash has to be the current head
     * of the bound worktree, the named scenarios have to be approved scenarios
     * of this chain and the named verifications have to be persisted runs of
     * this chain.
     */
    private verifiedNoCodeChangeDelivery;
    /** Human-facing classification. Unknown reasons stay unknown instead of being guessed. */
    private blockDiagnosis;
    /** All system-issued blockers share one persisted diagnosis shape. */
    /** True when host activity after the newest heartbeat proves the card is live. */
    private staleReclaimUnsound;
    private blockedEvent;
    /** Abandonment keeps the old card as a historical record and returns a
     *  structured recovery entry for the replacement's first prompt. */
    private abandonedArchiveEvent;
    private refreshProjection;
    /** Execution guards require a synchronous read of persisted task state. */
    snapshotSync(): BoardState;
    /**
     * Read-only current projection without cloning the whole board.
     *
     * Callers must not mutate the returned state or assume it stays isolated
     * across later writes; use snapshotSync() when a mutable or frozen snapshot
     * is required. The projection is copy-on-write, so reading a current view is
     * safe for synchronous and short-lived read-only verification work.
     */
    snapshotRef(): BoardState;
    /**
     * 增量投影：只把日志尾部新增事件应用到缓存状态。
     * 全量重投影是 O(事件数)：4572 条事件实测 ≈2.5s，而调度器每 2 秒取一次快照——
     * 等于常驻占满一个 CPU 核，还和宿主启动抢资源。增量后快照只读新增字节。
     * 日志被裁剪或重写（purge、外部改写）时退回全量投影，不在旧状态上叠加。
     */
    private projectIncremental;
    private emitBatch;
    private emitBatchAfterPreflight;
    /** 注入 W3 收尾钩子（由调度层设置；仅一个消费者）。 */
    setOnChainExecutionDone(hook: (chainId: string) => void | Promise<void>): void;
    /** 注入任务完成互链登记钩子（由调度层设置；仅一个消费者）。 */
    setOnTaskCompleted(hook: (taskId: string) => void | Promise<void>): void;
    /** Inject the execution-contract-v2 gate boundary. It cannot return a legacy skip verdict. */
    setGateV2Hook(hook: ((task: Task, handoff: Handoff, context: GateV2HookContext) => Promise<GateV2HookResult>) | null): void;
    /** Re-read current inputs at the final serialized completion boundary. */
    setGateV2CompletionHook(hook: GateV2CompletionGuard | null): void;
    /** Provider-owned check that current D code/input verification can still be replayed before DT completion. */
    setReviewCompletionPreflight(hook: ((task: Task) => Promise<Extract<GateV2Outcome, {
        ok: false;
    }> | null>) | null): void;
    verifyReviewInputs(task: Task): Promise<Extract<GateV2Outcome, {
        ok: false;
    }> | null>;
    /** Inject the reviewed content-addressed store used to persist immutable DT ReviewResults. */
    setContractArtifactStore(store: ContractArtifactStore | null): void;
    /** Inject the configured D true-failure budget used by plan adoption snapshots. */
    setGreenFailureLimit(limit: number): void;
    /** Provider-internal read probe for the injected review artifact store. */
    hasContractArtifactStore(): boolean;
    readApprovedPlanningChecklist(card: SpecCard): Promise<PlanningChecklist | undefined>;
    /**
     * Archive a revision candidate content and return its immutable reference.
     *
     * The candidate must be stored before it can be referenced: the contract
     * requires the artifact to be a complete, content-addressed archive entry,
     * not a model-written claim about where the proposal lives.
     */
    archiveRevisionCandidate(content: unknown): Promise<ArtifactRef>;
    /** Persist the trusted completion-intent artifact and read it back before referencing it. */
    archiveCompletionIntent(content: unknown): Promise<ArtifactRef>;
    /** Persist and read back a trusted delivery-lint result before an event references it. */
    archiveDeliveryLintEvidence(content: unknown): Promise<string>;
    /**
     * Persist one system-side verification of a docs-only plan item.
     *
     * A docs-only item runs no command, so this record is the only delivery
     * evidence it can have. It is bound to the current adopted plan and the
     * task's own session, and it never claims that a command ran.
     */
    recordDocsVerification(record: DocsVerificationRecord): Promise<void>;
    /** Bind one trusted completion request to the current active attempt in the runtime index. */
    recordCompletionIntent(input: {
        requestId: string;
        identity: RuntimeIdentity;
        actor: string;
        contentRef: ArtifactRef;
        digest: string;
        contractRefs: readonly string[];
    }): Promise<void>;
    /** Register one mechanical post-completion obligation in the same persisted intent boundary. */
    recordFinalizationPending(input: {
        completionRequestId: string;
        operationKey: string;
        kind: string;
        target: RuntimeTarget;
        evidenceRefs: readonly string[];
    }): Promise<void>;
    /**
     * Close out one adopted-V2 task completion atomically.
     *
     * The completion fact, the runtime attempt settlement and the mechanical
     * post-completion obligations are written in one serialized batch, so a
     * process exit can never leave a done card with a live attempt or with a
     * lost obligation. A replay of the same completion request returns the
     * existing result without rerunning gates or side effects.
     */
    closeOutRuntimeCompletion(input: {
        taskId: string;
        actor: string;
        requestId: string;
        contentRef: ArtifactRef;
        digest: string;
        contractRefs: readonly string[];
        obligations: readonly {
            operationKey: string;
            kind: string;
            evidenceRefs: readonly string[];
        }[];
    }): Promise<{
        completed: boolean;
        settled: boolean;
    }>;
    /**
     * Settle one mechanical post-completion obligation.
     *
     * The settlement is idempotent: replaying the same operation key with the
     * same result is a no-op, and a changed result for a settled obligation is
     * refused rather than overwritten.
     */
    settleFinalization(input: {
        operationKey: string;
        result: 'success' | 'failed' | 'unknown';
        evidenceRefs: readonly string[];
    }): Promise<void>;
    /** List the mechanical post-completion obligations that still need to settle. */
    pendingFinalizations(): readonly RuntimeFinalization[];
    /**
     * Settle the mechanical obligations that a process exit left open.
     *
     * The completion fact itself is already durable: only the mechanical
     * post-completion obligations (the KB linkage of a W2/W3 card, the audit
     * note, the merge request) can still be pending. This worker settles
     * **only** those obligations: it never re-runs the completion, never re-runs
     * a quality gate and never re-approves a merge.
     *
     * `settle` is supplied by the caller because only the dispatcher knows how
     * to perform the obligation. An obligation that cannot be performed is
     * recorded as `unknown` — it stays visible instead of being silently
     * dropped.
     */
    settlePendingFinalizations(settle: (obligation: RuntimeFinalization) => Promise<{
        result: 'success' | 'failed' | 'unknown';
        evidenceRefs: readonly string[];
    }>): Promise<{
        settled: number;
        failed: number;
        unknown: number;
    }>;
    /**
     * Build the runtime side of one adopted-V2 task completion.
     *
     * The intent and the attempt settlement are emitted in the same serialized
     * batch as `task/completed`, so a process exit can never leave a done card
     * with a live attempt. A legacy chain, or a chain without a live attempt,
     * produces no runtime events at all: the historical completion semantics stay
     * untouched.
     */
    private runtimeCompletionCloseoutEvents;
    /**
     * Whether completing this card leaves the chain ready for its closeout.
     *
     * The closeout is owed by the last card of the chain: every other card is
     * already terminal and the delivery that the merge would take is done. A
     * card that is not the last one owns no closeout, so it registers none.
     */
    private chainCloseoutReady;
    /**
     * Read a stored revision candidate back from the artifact store.
     *
     * The recovery service validates a request against the stored candidate and
     * derives the amendment from it, so the candidate has to be readable from
     * the same archive the request was written to.
     */
    readRevisionCandidate(candidate: RevisionCandidateRecord): Promise<RevisionCandidateRecord | null>;
    /** Read and verify the exact immutable candidate envelope for recovery. */
    readRevisionCandidateContent(candidate: RevisionCandidateRecord): Promise<unknown | null>;
    /** Read and verify the immutable ReviewResult bound by a persisted review record. */
    readContractReviewResult(reviewTaskId: string): Promise<ContractReviewResult | null>;
    private reviewContext;
    private reviewAttemptTarget;
    private reviewAttemptTargetError;
    /**
     * Restore transport-level type drift, for both the read-only preflight and the
     * formal completion.
     *
     * 宿主逐字段传 metadata 时会把数字与空数组字符串化；还原只按 descriptor 已声明的
     * 类型（它同时是提示词、工具示例与接收器三方共用的一份描述），不猜、不补值。
     * `coerced` 是审计记录；空数组表示 handoff 未被改动。
     */
    private restorePublicationReceipt;
    private restoreTransportTypes;
    /**
     * Validate a v2 D delegation against the shared role contract.
     *
     * The context comes from the persisted active contract, so the plan items the
     * delegation claims to cover are the real current ones. A missing active
     * contract fails closed: the delivery cannot be judged against an unknown
     * plan, and the model text must never stand in for that fact.
     */
    private v2DDeliveryErrors;
    private v2DelegationErrors;
    /** 注入评审证据核验钩子（PR2；null=关闭，行为与旧版一致）。 */
    setEvidenceCheckHook(hook: ((task: Task, handoff: Handoff) => Promise<EvidenceCheckSummary>) | null): void;
    /** 注入 OpenSpec checklist 生命周期闸钩子（独立单槽；null=关闭，行为与旧版一致）。 */
    setChecklistLifecycleHook(hook: ((task: Task, handoff: Handoff, state: BoardState) => Promise<ChecklistLifecycleVerdict>) | null): void;
    /** 订阅持久化后的看板事件；返回解除订阅函数。listener 异常不影响已落盘状态。 */
    subscribe(listener: KanbanListener): () => void;
    /** 返回 seq >= 入参 的事件（与 EventStore.readSince 同为 inclusive 语义）。 */
    eventsSince(seq: number): Promise<KanbanEvent[]>;
    /** Internal admission operation for the run service; roles receive IDs, never ledger entries. */
    recordContractFailure(runId: string, assessmentId: string, obligationId: string): Promise<ContractFailureAdmission>;
    /** One GREEN assessment may affect several obligations; all debits and any exhaustion interrupt commit together. */
    recordContractFailures(runId: string, assessmentId: string, obligationIds: readonly string[]): Promise<ContractFailureAdmission[]>;
    /**
     * Single GREEN-failure accounting rule for both the explicit admission entry
     * and the runtime-guarded assessment commit. The caller supplies the
     * assessment when it is being appended in the same batch.
     */
    private contractFailureAdmission;
    /** Provider-internal reader for the contract execution adapter. */
    contractIndexSnapshot(): ReturnType<KanbanService['snapshotSync']>['contracts'];
    /**
     * Resolve the live attempt that currently owns one target.
     *
     * A settled attempt, a missing attempt or an interruption never counts as
     * active. Every gate that needs "the current attempt" reads this one
     * definition instead of repeating the lookup.
     */
    private activeRuntimeAttempt;
    /** Read the active finite GREEN window without erasing lifetime failure history. */
    currentGreenFailureBudget(chainId: string, obligationId: string): {
        count: number;
        limit: number;
        reservedCount: number;
    } | null;
    currentRuntimeIdentityForTask(taskId: string, sessionId: string): RuntimeIdentity | null;
    currentDtRecheckRuntimeIdentityForTask(taskId: string, sessionId: string): RuntimeIdentity | null;
    runtimeGreenBudgetForTask(taskId: string, sessionId: string, obligationId: string): {
        count: number;
        limit: number;
        reservedCount: number;
        identity: RuntimeIdentity;
    } | null;
    /** Provider-internal atomic contract-event append; reducer enforces immutable associations. */
    appendContractEvent(event: ContractEvent, taskId: string | null, runtimeGuard?: {
        identity: RuntimeIdentity;
        requestId: string;
        budgetSnapshot?: readonly {
            obligationId: string;
            limit: number;
            count: number;
            reservedCount: number;
        }[];
    }): Promise<void>;
    private publish;
    private chainOf;
    private taskOf;
    /**
     * v2 P producer: validate the delivered plan against the chain's approved policy,
     * evaluate the declared six-category risk, and persist the exact candidate as
     * `contract/plan-proposed`. The proposal stays inactive until an exact adoption
     * event lands; an unadopted plan never reaches W2 or D.
     */
    private proposePlanFromP;
    /**
     * Record the readiness of a rebound task and the outcome of its activation.
     *
     * §4.10: "activation is a side effect after the batch; actual running still
     * follows the real claim/activation result, and a failure keeps a recoverable
     * checkpoint." The ready step says the task may be claimed; the activated or
     * activation-failed step records what the host actually did. A task that was
     * never really running must not be reported as activated.
     */
    recordRevisionActivation(input: {
        candidateId: string;
        outcome: 'activated' | 'activation-failed';
        errorRef?: string;
    }, actor: Actor): Promise<boolean>;
    /**
     * v2 D plan amendment approval (master plan v1.1 T08, §4.10).
     *
     * One batch makes the whole revision self-consistent: the approval, the
     * complete new policy/plan objects, the adoption, the approval consumption,
     * the task rebind and the approved checkpoint. The candidate reference comes
     * from the persisted request — a replay must never depend on in-memory
     * state to supply it.
     */
    approveRevision(input: {
        candidateId: string;
        approval: ApprovalReceipt;
        policy: Versioned<PolicyBody>;
        plan: Versioned<PlanBody>;
        runtimeDispositionControl?: RuntimeBlockedDispositionControl;
    }): Promise<boolean>;
    /**
     * v2 D plan amendment request (master plan v1.1 T08).
     *
     * The D task proposes a complete candidate for a genuine scope/permission
     * change, the system persists the exact candidate together with a `task/blocked` in one batch, and the task waits
     * for an exact user approval before anything is rebound. The candidate is
     * bound to the persisted active contract and the current code facts — the
     * model never gets to name the policy, plan, or code digest it is judged by.
     */
    requestRevision(input: {
        taskId: string;
        candidate: RevisionCandidateRecord;
        reason: string;
    }, actor: Actor): Promise<RevisionCandidateRecord>;
    /**
     * v2 plan adoption: bind the exact proposed plan to an accepted PT review of
     * that same proposal, then commit the adoption with the current policy ref,
     * the configured failure budget, and the per-item obligation bindings.
     * A skipped PT still requires a completed compliant P with a full low-risk
     * declaration; an old pass, a different proposal, or a stale review fails closed.
     */
    adoptProposedPlan(chainId: string, reviewTaskId: string): Promise<boolean>;
    /**
     * Build the adoption event for an accepted PT review. The proposal, the review
     * target, the active policy and the current plan must all agree; otherwise the
     * adoption is refused instead of activating an unreviewed candidate.
     */
    private buildPlanAdoption;
    /** Configured D failure budget for the same obligation; the service owns this limit. */
    private getGreenFailureLimit;
    /**
     * Build the terminal review event for a v2 review completion.
     *
     * `needs-evidence` never reaches this point (the service refuses the
     * completion), and a method revision is a conclusive rejection of the
     * current delivery: the reviewer card completes and the orchestrator
     * routes it to the controlled D rework path. The target is the review-chain root, matching the legacy
     * `recordReview` semantics: a re-review of a reworked delivery still names
     * the root task so the projection keeps a single review status per root.
     */
    private buildTerminalReviewEvent;
    private verifyPersistedV2Acceptance;
    createChain(input: {
        title: string;
        ownerSessionId: string;
        workspaceDir?: string | null;
        checklistContractVersion?: 1;
        capabilities?: CapabilitySnapshot | null;
        v2Admission?: V2AdmissionContext;
        approvedPolicy?: ApprovedPolicy;
        runtimePolicySnapshot?: RuntimePolicySnapshot;
        signal?: AbortSignal;
        beforeCreate?: () => Promise<void>;
    }, actor: Actor): Promise<Chain>;
    findV2AcceptanceChain(binding: V2AcceptanceBinding): Chain | null;
    findPlanningApprovalChain(approval: PlanningPolicyReceipt, state?: BoardState): Chain | null;
    private matchesPlanningCardWrite;
    createSpecCard(chainId: string, sections: SpecCardSections, actor: Actor, targetBranch?: string | null, tddPlan?: TddPlanV1 | null, baseline?: {
        ref: string;
        sha: string;
    } | null, idempotencyKey?: string, greenfield?: boolean): Promise<SpecCard>;
    /** 计划入卡前硬校验：非法计划拒绝建卡（旧链缺省 → null）。 */
    private normalizeTddPlan;
    /** 链规格卡的 targetBranch；无链/无卡/未声明 → null。直读内存 state。 */
    specCardBranchOf(chainId: string): string | null;
    /** v2 链已批准 policy 的目标分支；非 v2 链或无活动合同 → null。 */
    private v2PolicyBranchOf;
    /**
     * The approved target branch for a chain: the active policy's RepoBinding on
     * a v2 chain (the execution contract's only branch authority), the spec card
     * field on a v1 chain. Direct memory read; no snapshot.
     */
    approvedTargetBranchOf(chainId: string): string | null;
    editSpecCard(cardId: string, sections: SpecCardSections, actor: Actor): Promise<SpecCard>;
    /** Human-only amendment of an approved card's TDD plan; the append-only event preserves the original approval and audit trail. */
    amendSpecCardTddPlan(cardId: string, expectedRevision: number, plan: unknown, reason: string, actor: Actor, opts: {
        resumeTaskId?: string;
        approval: TddPlanAmendmentApproval;
        expectedContext?: {
            card: SpecCard;
            chain: Chain;
        };
    }): Promise<SpecCard>;
    approveSpecCard(cardId: string, actor: Actor, idempotencyKey?: string): Promise<SpecCard>;
    /** 链级停滞终态（防线A，看门狗/V stall 超限专用机械记账）：executing → blocked。
     *  非 executing 调用即抛（fail-closed）；人工恢复=reopenChain（blocked 的唯一出边是 chain/reopened）。 */
    blockStalledPhase(chainId: string, observed: BoardState, reason: string, anchorId?: string): Promise<boolean>;
    blockChain(chainId: string, reason: string): Promise<void>;
    /** IM 投递失败留痕（仅 system 机械记账）：非状态转换注记事件，仅落盘供取证/GUI 观察。
     *  投递是旁路通知，失败绝不 block 链（评审决议）；留痕满足「禁止静默 skip」红线。 */
    noteImDeliveryFailed(chainId: string, detail: string, actor: Actor): Promise<KanbanEvent>;
    /**
     * Issue one phase-card admission for an adopted V2 chain.
     *
     * The admission is the server's authority for what the next stage card may
     * be: it names the phase, the expected assignee and mode, the canonical
     * parent set and the phase revision. It is issued only when the chain is
     * adopted, executing, and the orchestration target has a live attempt, so a
     * model cannot invent a stage card for an arbitrary phase.
     */
    issuePhaseCardAdmission(input: {
        chainId: string;
        phase: RuntimePhase;
        phaseRevision: number;
        createRequestId: string;
        callId: string;
    }): Promise<PhaseCardAdmission>;
    /**
     * Create one phase card under a server-issued admission.
     *
     * `task/created` and `runtime/phase-card-created` are written in the same
     * atomic batch, so the stage receipt and the card creation can never
     * diverge. A replayed create request returns the original card instead of
     * creating a second one.
     */
    createPhaseTask(input: {
        admission: PhaseCardAdmission;
        chainId: string;
        title: string;
        body?: string;
        createRequestId: string;
        callId: string;
    }, actor: Actor): Promise<Task>;
    createTask(input: {
        chainId: string;
        title: string;
        body?: string;
        assignee: Role;
        mode: TaskMode;
        parents?: string[];
        reviewAttempt?: number;
    }, actor: Actor): Promise<Task>;
    claimTask(taskId: string, actor: Actor): Promise<Task>;
    /** Open the first execution round for one adopted V2 task or orchestration target. */
    openRuntimeRound(targetInput: RuntimeTarget): Promise<RuntimeRound>;
    /**
     * Append an audited policy upgrade for an already adopted chain.
     *
     * The adopted policy was frozen at adoption; continuing an old chain must not
     * silently reuse an obsolete budget. The upgrade is a new event, never an
     * in-place rewrite: historical rounds keep their own policy snapshot and only
     * rounds opened after this event use the new one.
     *
     * Quiescence here means no Host activity can still execute under the old
     * policy: no reserved/active attempt and no prepared/queued/claimed launch.
     * A settled attempt with a current interruption is allowed only when the
     * human names that exact interruption, so an unbound pending interruption is
     * never silently upgraded around.
     */
    upgradeRuntimePolicy(input: {
        chainId: string;
        requestId: string;
        expectedPolicyDigest: string;
        expectedInterruptionId?: string;
        reason: string;
        policySnapshot: RuntimePolicySnapshot;
    }, actor: Actor): Promise<RuntimePolicySnapshot>;
    /** Reserve one attempt without making the task appear to be running. */
    reserveRuntimeAttempt(targetInput: RuntimeTarget, roundId: string, sessionIdOverride?: string): Promise<RuntimeIdentity>;
    /** Persist the system-created D worktree snapshot before the first model turn can use tools. */
    bindRuntimeDeliveryAnchor(identityInput: RuntimeIdentity, anchorInput: Omit<RuntimeDeliveryAnchor, 'identity' | 'chainId' | 'taskId'>, signal?: AbortSignal): Promise<void>;
    /** Return the current V2 W3 admission blocker from the service's latest projection. */
    runtimeW3AdmissionBlocker(taskId: string): string | null;
    /** Activate a reserved attempt only after the host pre-step admits this exact turn. */
    activateRuntimeAttempt(identityInput: RuntimeIdentity, turn: number, step: number, sessionStartSeq: number, signal: AbortSignal, context: RuntimeActivationContext): Promise<void>;
    settleRuntimeAttempt(identityInput: RuntimeIdentity, outcome: 'success' | 'failure' | 'cancelled' | 'unknown', evidenceRefs?: string[], failure?: Record<string, unknown> | null): Promise<void>;
    /** Reserve a real ToolExecution.callId against the current active attempt before its body runs. */
    recordRuntimeToolUse(identityInput: RuntimeIdentity, useInput: RuntimeToolUse): Promise<RuntimeToolUseAdmission>;
    /** Persist dispatch and final outcomes separately; a late result remains attached to its original attempt. */
    recordRuntimeToolResult(identityInput: RuntimeIdentity, callId: string, stage: 'dispatch' | 'final', outcome: RuntimeToolResult['outcome'], suppliedCode: string | null, evidenceRefs?: string[]): Promise<void>;
    /** Derive the exact finite-window scope a persisted limit interruption may grant. */
    runtimeQualityScopeForInterruption(targetInput: RuntimeTarget, interruptionId: string): string[];
    /** Persist a verified blocker and settle its reserved/active runtime attempt atomically. */
    blockRuntimeTask(identityInput: RuntimeIdentity, reason: string, category?: RuntimeFailureCategory, blocker?: {
        kind: 'ocr-preflight-unavailable';
        cwd: string;
    }): Promise<Task>;
    /** Persist attempt settlement and interruption together; a stale callback cannot change current status. */
    interruptRuntime(identityInput: RuntimeIdentity | null, reason: RuntimeInterruption): Promise<void>;
    /** Record the rework-budget exhaustion of one review lineage on the live V2 attempt.
     *  The lineage keeps its history; only the current attempt is interrupted so a trusted
     *  continuation can grant the next finite window. Selection and write share one
     *  serialized batch so a concurrent identity rebind cannot orphan the interruption. */
    interruptReworkLimit(input: {
        chainId: string;
        role: 'pt' | 'dt';
        reviewRootId: string;
        detail: string;
    }): Promise<void>;
    /** Commit a new recovery round only when a service-side control adapter proves its authority. */
    continueRuntime(input: ContinueRuntimeInput, authority: RuntimeControlReceipt): Promise<ContinueRuntimeResult>;
    /** Record a v2 role session only after the host creation and persistence flush succeed. */
    recordSessionCreated(taskId: string, sessionId: string, actor: Actor, runtimeIdentityInput?: RuntimeIdentity): Promise<void>;
    /**
     * Confirmed rotation of a task to a fresh session incarnation.
     *
     * Human confirmation is the default. Automatic recovery may rotate only
     * through an explicit auto request after proving the old incarnation is gone.
     * The card identity, parents, phase receipt and delivery relations are
     * untouched: only the session binding advances to the next deterministic
     * incarnation. Old receipts and the old session id stay in the event log.
     */
    rotateTaskSession(taskId: string, reasonInput: string, requestIdInput: string, actor: Actor): Promise<Task>;
    completeTask(taskId: string, handoff: Handoff, actor: Actor, opts?: {
        boundTaskId?: string;
    }): Promise<Task>;
    /**
     * Read-only completion preflight shared by the descriptor, dry-run and the
     * formal tool entry.
     *
     * It deliberately runs every layer instead of returning at the first error:
     * an open metadata object plus serial validation was the deadlock that made a
     * role spend its whole budget rediscovering one missing field at a time.
     * This method never advances task state; recording the rejection is audit
     * only and happens solely when the caller asks for it.
     */
    preflightCompletion(taskId: string, handoff: Handoff, actor: Actor, opts?: {
        boundTaskId?: string;
        recordRejection?: boolean;
    }): Promise<CompletionPreflightResult>;
    /** Read-only role completion descriptor for the current task binding. */
    /**
     * Re-run the completion preflight of a blocked card without advancing it.
     *
     * This is the condition check for blockers that have no external probe: the
     * condition is resolved exactly when the same preflight that rejected the
     * card now passes on the same handoff facts. It never writes task state.
     */
    recheckBlockedCompletion(taskId: string, handoff: Handoff): Promise<{
        ok: boolean;
    }>;
    /**
     * Persist the delivery recovered for a blocked card so the disposition and
     * its replay bind to the same facts instead of re-reading the session log.
     */
    recordBlockedCompletionInput(taskId: string, handoff: Handoff): Promise<void>;
    /** The delivery recovered for a blocked card, if one was persisted. */
    blockedCompletionInput(taskId: string): Handoff | null;
    /**
     * Whether the runtime persisted that this attempt already settled as a
     * failure. A blocked card ends its attempt that way, so the Agent is gone
     * because the system stopped it, not because the host lost it.
     */
    isSettledFailureAttempt(identity: RuntimeIdentity): boolean;
    completionDescriptor(taskId: string, actor: Actor, opts?: {
        boundTaskId?: string;
    }): Promise<Record<string, unknown>>;
    private completeTaskOnce;
    /** A rework leaves more than one terminal delivery. Use the same accepted lineage as W3. */
    private closeoutDelivery;
    /** Request closeout for the reviewed delivery, never an earlier superseded commit. */
    requestChainMerge(chainId: string): Promise<KanbanEvent>;
    /** 人工确认合入（reason 入事件流）；状态保持 awaiting，执行器成功后另发 chain/completed。 */
    confirmMerge(chainId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /** 合入已由 dispatcher 验证成功，完成等待确认的链。 */
    completeChainMerge(chainId: string): Promise<KanbanEvent>;
    recordCloseoutStage(chainId: string, taskId: string, stage: 'audit-verified' | 'intent' | 'remote-uncertain' | 'remote-verified' | 'workspace-synced' | 'cleanup-completed', binding: ReturnType<typeof closeoutBinding>, evidenceDigest?: string): Promise<KanbanEvent>;
    /** 链完成验收核对发警告（仅 system/dispatcher 可发）；只记录审计视图，不改变链状态。 */
    auditWarning(chainId: string, evidence: AuditEvidence[], actor: Actor): Promise<KanbanEvent>;
    /** 用户确认产物归属（仅 human，GUI confirm-audit action）；最终汇报仍须等 chain/completed。 */
    confirmAudit(chainId: string, actor: Actor): Promise<KanbanEvent>;
    /** 链标题改名（仅 human，GUI）。发 chain/title-updated 事件（非状态转换）。 */
    updateChainTitle(chainId: string, title: string, actor: Actor): Promise<Chain>;
    /** 整链硬删除（含其下全部角色卡/规格卡事件；仅 human，GUI 二次确认）。物理 purge 事件行，不可恢复。 */
    deleteChain(chainId: string, actor: Actor): Promise<void>;
    renameTask(taskId: string, title: string, actor: Actor): Promise<Task>;
    blockTask(taskId: string, reason: string, actor: Actor, opts?: {
        boundTaskId?: string;
        fact?: FailureFact;
        rejectedHandoff?: Handoff;
    }): Promise<Task>;
    /** Apply one authenticated blocked-task disposition after exact Host quiescence. */
    applyBlockedDisposition(input: RuntimeBlockedDispositionInput, authority: RuntimeBlockedDispositionControl): Promise<RuntimeBlockedDispositionResult>;
    unblockTask(taskId: string, input: string | {
        disposition: 'continue' | 'external-fixed' | 'redirect';
        reason: string;
    }, actor: Actor): Promise<Task>;
    /** Human release of a blocked task. Disposition states what the human changed;
     *  the reason remains the audit note. Block count has no automatic threshold. */
    unblockTaskWithDisposition(taskId: string, input: {
        disposition: 'continue' | 'external-fixed' | 'redirect';
        reason: string;
    }, actor: Actor): Promise<Task>;
    /** Explicit human replacement of an abandoned blocked task. The source task is
     *  archived and points at its one replacement; retries return the same link. */
    replaceBlockedTask(taskId: string, reason: string, actor: Actor): Promise<Task>;
    heartbeat(taskId: string, actor: Actor, opts?: {
        boundTaskId?: string;
    }): Promise<Task>;
    /** 标记任务失败（runner 异常/心跳超时回收）；投影递增 attempts（infra 瞬时错误不计数）。重试由调度器重派。 */
    failTask(taskId: string, reason: string, actor: Actor, opts?: {
        infra?: boolean;
    }): Promise<Task>;
    comment(taskId: string, body: string, actor: Actor, opts?: {
        boundTaskId?: string;
    }): Promise<KanbanEvent>;
    archiveTask(taskId: string, actor: Actor): Promise<Task>;
    /** 仅 draft 规格卡可挂附件（V 挂清单附件（/openspec: 建链）/ human GUI 上传）。 */
    addSpecCardAttachment(cardId: string, attachment: SpecCardAttachment, actor: Actor, idempotencyKey?: string): Promise<SpecCard>;
    /** 评审事件（交付质量链）：recordReview 记录评审卡结论并更新被评审任务 reviewStatus。
     *  actor 必须 system（V/角色不可伪造评审结论）；verdict=pass → review/passed，否则 review/failed。
     *  投影（projection.ts）据事件更新 target.reviewStatus（passed/failed）。 */
    recordReview(reviewTaskId: string, targetTaskId: string, evidence: ReviewEvidence, actor: Actor): Promise<KanbanEvent>;
    /** 评审超限放弃：review/gave-up（含证据链信息）。仅 system。 */
    reviewGaveUp(reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /** 人工恢复被 blocked 的链（2026-09-15 恢复能力）：仅 human；fail-closed 只接受 blocked。
     *  发 chain/reopened（状态机 blocked → executing），并向链末锚点卡写 [recovery] 审计评论（禁止静默恢复）。 */
    reopenChain(chainId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /**
     * Open the chain-level human acceptance for a DT-accepted delivery.
     *
     * The chain enters `awaiting-human-acceptance`, which is a planned state
     * and not a blocked task. The candidate binds the acceptance to the exact
     * final D delivery and the DT review that accepted it, so a later candidate
     * change invalidates the acceptance.
     */
    requestHumanAcceptance(input: {
        chainId: string;
        candidate: AcceptanceCandidate;
    }, actor: Actor): Promise<KanbanEvent>;
    private w3AdmissionBlockerOf;
    /**
     * Check whether W3 may be created for this chain.
     *
     * A chain without mandatory human scenarios has no gate at all and is
     * admitted by the approved contract alone. A chain with scenarios needs a
     * recorded acceptance that still applies to the current candidate.
     */
    private checkHumanAcceptanceForW3;
    /** A candidate cannot be accepted while any submitted issue batch is awaiting its rework review. */
    private assertNoOpenAcceptanceIssueBatch;
    /**
     * The approved mandatory targets that no automated verification covers.
     *
     * A mandatory target the adopted plan verifies with an automated item is
     * proven by the system GREEN run and needs no human confirmation.
     */
    private humanAcceptanceScenariosOf;
    private expectedAcceptanceScenarios;
    /**
     * Save an acceptance draft.
     *
     * A draft is a discussion record only: it never advances the chain state
     * and never creates a card.
     */
    saveAcceptanceDraft(input: {
        chainId: string;
        round: number;
        candidateDigest: string;
        notes: readonly string[];
        issues?: readonly {
            ref: string;
            detail: string;
        }[];
        results: readonly AcceptanceScenarioResult[];
    }, actor: Actor): Promise<KanbanEvent>;
    /**
     * Submit one explicit issue batch.
     *
     * The batch creates exactly one rework D card and one DT re-review card in
     * the same atomic batch, keyed by the batch id, so a repeated submission or
     * a crash between the two writes cannot create a second pair.
     */
    submitAcceptanceIssues(input: {
        chainId: string;
        round: number;
        candidateDigest: string;
        issues: readonly {
            ref: string;
            detail: string;
        }[];
        reworkTitle: string;
        reworkBody: string;
        dtTitle: string;
        dtBody: string;
    }, actor: Actor, source?: AcceptanceHumanSource): Promise<{
        batch: AcceptanceIssueBatch;
        events: KanbanEvent[];
    }>;
    /**
     * Record the human acceptance of every mandatory scenario.
     *
     * The acceptance is bound to the current candidate; a candidate change
     * invalidates it, and the chain returns to `executing` so the W3 admission
     * can be issued.
     */
    recordHumanAcceptance(input: {
        chainId: string;
        round: number;
        candidateDigest: string;
        results: readonly AcceptanceScenarioResult[];
        /** The confirmation the human channel issued for this exact candidate. */
        confirmation?: string;
    }, actor: Actor): Promise<KanbanEvent>;
    /**
     * The confirmation a human channel has to present for this candidate.
     *
     * It is derived from the candidate identity, so it is bound to one exact
     * delivery and one exact round: a confirmation for an older candidate does
     * not release a newer one.
     */
    acceptanceConfirmationOf(candidate: AcceptanceCandidate, results: readonly AcceptanceScenarioResult[]): string;
    /**
     * Issue the human confirmation for the current candidate.
     *
     * Only the trusted human channel calls this, after the real user answered.
     * The grant is bound to one exact candidate: it does not release a newer
     * delivery, and the board has to present it back.
     */
    grantAcceptanceConfirmation(input: {
        chainId: string;
        round: number;
        candidateDigest: string;
        results: readonly AcceptanceScenarioResult[];
        source?: AcceptanceHumanSource;
    }, actor: Actor): Promise<string>;
    /** 人工评审豁免（2026-09-15 恢复能力）：仅 human；要求目标 reviewStatus ∈ {failed, gave-up}（防误豁免 passed/pending）。
     *  先记 review/waived，再在同一持久化批次中关闭该评审创建的返工卡。
     *  当该评审阶段仍有 rework-limit 门禁时，豁免必须附带服务端验证的门禁释放凭证：
     *  同一批次里为该阶段开一个新 round（保留已结算 attempt 的历史，不伪造 attempt），
     *  释放只认这一条 lineage 的 rework-limit 中断，绝不顺带清掉同阶段的其它中断。 */
    waiveReview(reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor, authority?: RuntimeControlReceipt): Promise<KanbanEvent>;
    /**
     * The runtime release a review waiver owns, as part of the same batch.
     *
     * The waiver is a human disposition of one review lineage and never grants a
     * new quality window. Releasing the phase gate opens a fresh round so the
     * next V turn can bind a new attempt; the settled attempt of the interrupted
     * round stays in the audit history and is never rewritten.
     */
    private waiverGateReleaseEvents;
    /** 评审失败返工卡创建（评审失败闭环）：原任务保持 done（不可变），新建返工卡继承 rework 字段。
     *  仅 system（can('create-rework-task')=system）；V 建执行卡、system 建返工卡。
     *  语义（2026-09-07 修正）：返工=该卡自己的独立会话——resumeSessionId 不继承源卡会话（置 null），
     *  首跑由 runTask create `kbn-<reworkId>`，卡自身失败重试再 resume 该会话；reworkOfTaskId 保留溯源。
     *  旧实现继承 source.sessionId 造成三方错位：runTask 首跑不消费它（hasRunHistory=false→create 新会话）、
     *  UI（BoardCard resumeSessionId??sessionId）却跳到源卡会话 → 「返工在后台跑但哪都找不到它」。 */
    private makeReworkTask;
    createReworkTask(input: {
        sourceTaskId: string;
        reviewTaskId: string;
        reason: string;
        issues?: ReviewIssue[];
    }, actor: Actor): Promise<Task>;
    createReworkCycle(input: {
        sourceTaskId: string;
        reviewTaskId: string;
        reason: string;
        issues: ReviewIssue[];
        /** One extra requirement the rework owner has to satisfy in this round. */
        note?: string;
        followup: {
            title: string;
            assignee: 'pt' | 'dt';
            mode: 'review-plan' | 'review-impl';
            body: string;
        };
    }, actor: Actor): Promise<{
        rework: Task;
        review: Task;
    } | null>;
    snapshot(): Promise<BoardState>;
    listTasks(opts?: {
        assignee?: Role;
        status?: Task['status'];
    }): Promise<Task[]>;
}
export interface BoardSnapshotSource {
    snapshotSync(): BoardState;
    snapshotRef?(): BoardState;
}
/** Read the current projection without cloning when a read-only view is available. */
export declare function readBoardSnapshot(service: BoardSnapshotSource): BoardState;
/** Async variant for callers whose test doubles only expose snapshot(). */
export declare function readBoardSnapshotAsync(service: {
    snapshot(): Promise<BoardState>;
    snapshotRef?(): BoardState;
}): Promise<BoardState>;
