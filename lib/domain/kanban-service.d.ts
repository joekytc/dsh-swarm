import type { EventStore } from './event-store.js';
import { type Actor } from './permissions.js';
import type { AuditEvidence, BoardState, Chain, ChecklistLifecycleVerdict, Handoff, KanbanEvent, SpecCard, SpecCardAttachment, SpecCardSections, Task, TaskMode, Role, ReviewEvidence, ReviewIssue } from './types.js';
import type { CapabilitySnapshot } from './capability.js';
import { type TddPlanV1 } from './tdd-plan.js';
export type KanbanListener = (event: KanbanEvent) => void;
/** 首句：trim 后按首个换行或「。？！ 」截断；超长兜底 40 字（需求标题规范化）。 */
export declare function firstSentence(text: string): string;
/** 默认链标题：【需求】<一句话需求描述>。来源优先级 /plan: rest 首句 → checklist.problem 首句 → 未命名需求。 */
export declare function buildChainTitle(requirementName: string | null, _openspecRest: string, problem: string): string;
/** gate hook 三态裁决（PR1 互证 → 2026-10-17 执行闸 v2）：null=不适用（总开关关/非 D/旧卡，静默零事件）；
 * {skipped,reason}=警报放行（task/gate-skipped 留痕后照常 completed；含**环境类**执行失败）；
 * {ok,detail}=执行闸裁决（ok=false → gate-failed + throw 同会话修复重交）。 */
export type GateHookVerdict = {
    ok: boolean;
    detail: string;
} | {
    skipped: true;
    reason: string;
} | null;
/** 同一任务执行闸打回上限（累计计数）：超过后 blockTask 转人工。
 * gate fail 不走 failTask、attempts 不递增（仅会话死亡路径 +1），故按 gate-failed 事件数自建计数。
 * **环境类失败不消耗预算**（走 task/gate-skipped，天然不增长本计数），故 3 次全部留给真实失败。 */
export declare const MAX_GATE_BOUNCES = 3;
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
/** 看板领域门面：三界面（工具/CLI/UI）统一路由的唯一入口。 */
export declare class KanbanService {
    private state;
    /** Execution guards require a synchronous read of persisted task state. */
    snapshotSync(): BoardState;
    private readonly store;
    private readonly getKbUrlBase;
    private emitQueue;
    private readonly completingTasks;
    private readonly listeners;
    private onChainExecutionDoneHook;
    private onTaskCompletedHook;
    private gateHook;
    private evidenceCheckHook;
    private checklistLifecycleHook;
    constructor(store: EventStore, getKbUrlBase?: () => string | undefined);
    private emit;
    private emitBatch;
    /** 注入 W3 收尾钩子（由调度层设置；仅一个消费者）。 */
    setOnChainExecutionDone(hook: (chainId: string) => void | Promise<void>): void;
    /** 注入任务完成互链登记钩子（由调度层设置；仅一个消费者）。 */
    setOnTaskCompleted(hook: (taskId: string) => void | Promise<void>): void;
    /** 注入实测闸钩子（由装配层设置；null=关闭实测闸，行为与旧版逐字节一致）。 */
    setGateHook(hook: ((task: Task, handoff: Handoff) => Promise<GateHookVerdict>) | null): void;
    /** 注入评审证据核验钩子（PR2；null=关闭，行为与旧版一致）。 */
    setEvidenceCheckHook(hook: ((task: Task, handoff: Handoff) => Promise<EvidenceCheckSummary>) | null): void;
    /** 注入 OpenSpec checklist 生命周期闸钩子（独立单槽；null=关闭，行为与旧版一致）。 */
    setChecklistLifecycleHook(hook: ((task: Task, handoff: Handoff, state: BoardState) => Promise<ChecklistLifecycleVerdict>) | null): void;
    /** 订阅持久化后的看板事件；返回解除订阅函数。listener 异常不影响已落盘状态。 */
    subscribe(listener: KanbanListener): () => void;
    /** 返回 seq >= 入参 的事件（与 EventStore.readSince 同为 inclusive 语义）。 */
    eventsSince(seq: number): Promise<KanbanEvent[]>;
    private publish;
    private chainOf;
    private taskOf;
    createChain(input: {
        title: string;
        ownerSessionId: string;
        workspaceDir?: string | null;
        checklistContractVersion?: 1;
        capabilities?: CapabilitySnapshot | null;
    }, actor: Actor): Promise<Chain>;
    createSpecCard(chainId: string, sections: SpecCardSections, actor: Actor, targetBranch?: string | null, tddPlan?: TddPlanV1 | null, baseline?: {
        ref: string;
        sha: string;
    } | null): Promise<SpecCard>;
    /** 计划入卡前硬校验：非法计划拒绝建卡（旧链缺省 → null）。 */
    private normalizeTddPlan;
    /** 链规格卡的 targetBranch；无链/无卡/未声明 → null。直读内存 state。 */
    specCardBranchOf(chainId: string): string | null;
    editSpecCard(cardId: string, sections: SpecCardSections, actor: Actor): Promise<SpecCard>;
    approveSpecCard(cardId: string, actor: Actor): Promise<SpecCard>;
    /** 链级停滞终态（防线A，看门狗/V stall 超限专用机械记账）：executing → blocked。
     *  非 executing 调用即抛（fail-closed）；人工恢复=GUI 删链重跑（blocked 无出边）。 */
    blockChain(chainId: string, reason: string): Promise<void>;
    /** IM 投递失败留痕（仅 system 机械记账）：非状态转换注记事件，仅落盘供取证/GUI 观察。
     *  投递是旁路通知，失败绝不 block 链（评审决议）；留痕满足「禁止静默 skip」红线。 */
    noteImDeliveryFailed(chainId: string, detail: string, actor: Actor): Promise<KanbanEvent>;
    /** 链缺能力快照留痕（仅 system 机械记账）：旧链/手工建链无 preflight，按 local 继续。 */
    noteCapabilityMissing(chainId: string): Promise<KanbanEvent>;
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
    completeTask(taskId: string, handoff: Handoff, actor: Actor, opts?: {
        boundTaskId?: string;
    }): Promise<Task>;
    private completeTaskOnce;
    /** W3 收尾后进入人工合入确认；没有 D feature branch 的旧链显式跳过合入并完成。 */
    requestChainMerge(chainId: string): Promise<KanbanEvent>;
    /** 人工确认合入（reason 入事件流）；状态保持 awaiting，执行器成功后另发 chain/completed。 */
    confirmMerge(chainId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /** 合入已由 dispatcher 验证成功，完成等待确认的链。 */
    completeChainMerge(chainId: string): Promise<KanbanEvent>;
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
    }): Promise<Task>;
    unblockTask(taskId: string, reason: string, actor: Actor): Promise<Task>;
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
    addSpecCardAttachment(cardId: string, attachment: SpecCardAttachment, actor: Actor): Promise<SpecCard>;
    /** 评审事件（交付质量链）：recordReview 记录评审卡结论并更新被评审任务 reviewStatus。
     *  actor 必须 system（V/角色不可伪造评审结论）；verdict=pass → review/passed，否则 review/failed。
     *  投影（projection.ts）据事件更新 target.reviewStatus（passed/failed）。 */
    recordReview(reviewTaskId: string, targetTaskId: string, evidence: ReviewEvidence, actor: Actor): Promise<KanbanEvent>;
    /** 评审超限放弃：review/gave-up（含证据链信息）。仅 system。 */
    reviewGaveUp(reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /** 人工恢复被 blocked 的链（2026-09-15 恢复能力）：仅 human；fail-closed 只接受 blocked。
     *  发 chain/reopened（状态机 blocked → executing），并向链末锚点卡写 [recovery] 审计评论（禁止静默恢复）。 */
    reopenChain(chainId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
    /** 人工评审豁免（2026-09-15 恢复能力）：仅 human；要求目标 reviewStatus ∈ {failed, gave-up}（防误豁免 passed/pending）。
     *  先记 review/waived，再在同一持久化批次中关闭该评审创建的返工卡。 */
    waiveReview(reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor): Promise<KanbanEvent>;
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
