// src/domain/types.ts
import type { CapabilitySnapshot } from './capability.js';
import type { ContractEvent, ContractIndex } from './execution-contract.js';
import type { V2AcceptanceBinding } from './execution-contract-version.js';
import type { TddPlanV1 } from './tdd-plan.js';
import type { RuntimeEventKind, RuntimeIndex } from './runtime-execution.js';
import type {
  AcceptanceAcceptance, AcceptanceCandidate, AcceptanceDraft, AcceptanceHumanSource, AcceptanceIssueBatch,
} from './human-acceptance.js';
export type Role = 'v' | 'p' | 'w' | 'd' | 'pt' | 'dt';
// 'execute'：D 阶段=执行者（实际写代码/git 提交推送）；'align' 保留兼容旧链路（只读对齐/校验语义已废弃）。
// 'review-plan'：PT 计划评审卡；'review-impl'：DT 实现评审卡。
export type TaskMode = 'file' | 'external' | 'kb' | 'openspec' | 'align' | 'execute' | 'review-plan' | 'review-impl';
export type TaskStatus = 'triage' | 'todo' | 'ready' | 'running' | 'interrupted' | 'blocked' | 'done' | 'failed' | 'archived';
export type ChainStatus = 'planning' | 'executing' | 'awaiting-human-acceptance' | 'awaiting-merge-confirm' | 'blocked' | 'completed' | 'aborted';
export type SpecCardStatus = 'draft' | 'approved';

/** 评审状态（交付质量链）：not-required 普通卡 / pending 等待评审 / passed 通过 / failed 失败待返工 / gave-up 超限放弃 / waived 人工豁免。 */
export type ReviewStatus = 'not-required' | 'pending' | 'passed' | 'failed' | 'gave-up' | 'waived';

/** 评审结论：pass=通过 / fail=不通过。 */
export type ReviewVerdict = 'pass' | 'fail';

/** 评审问题条目（PT/DT 交接 evidence.issues）。 */
export interface ReviewIssue {
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  /** Legacy issue text; current reviewers may use problem instead. */
  detail?: string;
  location?: string;
  resolved: boolean;
  /** 依据（上游声明引用或计划内部矛盾点）——评审方运行时扩展字段，注入返工时保留。 */
  basis?: string;
  /** 问题说明（违反什么）。 */
  problem?: string;
  /** 可执行修改建议（怎么改）——返工方最需要的字段。 */
  fix?: string;
  /** 当前评审协议的可执行建议字段；fix 作为历史别名继续读取。 */
  suggestion?: string;
  /** 对账标记：true=上一轮遗留 issue 的对账条目；false/缺省=本轮新问题。用于区分新旧问题来源；新旧问题按同一批准标准，不因发现轮次自动降低等级或改成通过。漏标=false=视为新问题，方向安全。 */
  legacy?: boolean;
  /** 本轮问题关联的 tasks.md 合同 ref；返工轮增量判定据此核验 checkbox 转移。 */
  refs?: string[];
  /** 重放取证（PR2，可选）：评审者声称跑过的命令 + 原始输出存档（绝对路径，首行 [exit code: N]）+ 声明退出码。 */
  evidence?: { file: string; command: string; exit: number };
}

/** TDD 硬要求证据（评审时收集的测试相关元信息）。 */
export interface TddEvidence {
  test_files: string[];
  test_first: boolean;
  skipped?: { reason: string };
}

/** 评审页形状的唯一来源是 role-contract 的 PT review artifact location table。 */
import type { PtReviewPageEvidence } from './role-contract.js';
export type { PtReviewPageEvidence as ReviewPageEvidence } from './role-contract.js';

export interface ReviewEvidence {
  verdict: ReviewVerdict;
  issues: ReviewIssue[];
  tdd?: TddEvidence;
  /** DT 对 tdd.unavailable 计划的显式审批（D 交接侧不自行声明）。 */
  tddUnavailableApproved?: boolean;
  test?: Record<string, unknown>;
  build?: Record<string, unknown>;
  typecheck?: Record<string, unknown>;
  lint?: Record<string, unknown>;
  diff?: Record<string, unknown>;
  git?: Record<string, unknown>;
  openCodeReview?: Record<string, unknown>;
  reviewPage?: PtReviewPageEvidence;
}

export type EventKind =
  | 'chain/created' | 'chain/executing' | 'chain/merge-requested' | 'chain/merge-confirmed' | 'chain/completed' | 'chain/blocked' | 'chain/root-task-set'
  | 'chain/audit-warning' | 'chain/audit-confirmed'
  | 'chain/closeout-stage'
  | 'chain/checklist-legacy'
  | 'task/blocked-completion-input'
  | 'chain/capability-missing' // 链缺能力快照的机械留痕（旧链/手工建链，按 local 继续）
  | 'chain/title-updated' // 链标题改名（GUI human only）
  | 'chain/owner-session-bound' // 人工一次性将旧链的逻辑主会话别名绑定到明确提供的 Host SessionId
  | 'chain/im-delivery-failed' // IM 投递失败留痕（仅 system 机械记账；非状态转换，projection no-op）
  | ContractEvent['type']
  | 'spec-card/created' | 'spec-card/edited' | 'spec-card/approved' | 'spec-card/tdd-plan-amended'
  | 'task/created' | 'task/claimed' | 'task/session-created' | 'task/heartbeat' | 'task/commented'
  | 'task/completed' | 'task/completion-rejected' | 'task/tdd-order-unproven' | 'task/tdd-order-assessed' | 'task/blocked' | 'task/unblocked' | 'task/archived'
  | 'task/gate-passed' | 'task/gate-failed' // 实测闸：completeTask 实测执行结果（gateHook 装配层注入，human 无豁免）
  | 'task/gate-skipped' // 实测闸"本该跑却没跑"警报（PR1 互证：④声明跳过-纯文档放行留痕）
  | 'task/checklist-validated' // OpenSpec tasks.md 校验来源（local 本地解析 / cli 严格校验）
  | 'task/failed'
  | 'task/renamed' // 任务标题改名（GUI human only）
  | RuntimeEventKind
  | 'review/passed' | 'review/failed' | 'review/gave-up'
  | 'review/waived' // 人工评审豁免（仅 human；目标 reviewStatus → waived）
  | 'review/evidence-check' // 评审证据三级核验汇总（PR2，非阻塞留痕：matches/differs/could-not-replay/not-provided）
  | 'acceptance/requested' // DT 之后、有人工必验项：链进入等待人工验收（仅 v2）
  | 'acceptance/draft-saved' // 讨论/问题草稿：只留痕，不推进状态
  | 'acceptance/confirmation-granted' // 人工通道为当前候选签发的确认（验收的真实凭据）
  | 'acceptance/batch-closed' // 返工轮被人工再次接受：上一轮的问题批次就此关闭
  | 'acceptance/submitted' // 显式提交一批问题：原子建一组返工 D 与 DT 复审
  | 'acceptance/passed' // 全部必验项通过且候选有效：回 executing 并放行 W3
  | 'acceptance/failed' // 人工问题批次失败：回 executing 进入返工轮
  | 'chain/reopened'; // 人工恢复被 blocked 的链（仅 human；blocked → executing）

export interface SpecCardSections {
  problem: string;
  solution: string;
  user_stories: string[];
  impl_decisions: string[];
  testing: string;
  out_of_scope: string;
}

/** OpenSpec checklist 生命周期闸裁决（checklistLifecycleHook，独立于 gateHook 单槽）：
 *  ok=false → task/blocked + 拒绝 complete；legacy → 兼容放行（链级 warning 去重留痕）；null=阶段不适用。 */
export type ChecklistValidator = 'local' | 'cli';
export type ChecklistLifecycleVerdict =
  | { ok: true; validator: ChecklistValidator }
  | { ok: false; reason: string }
  | { legacy: true; warning: string }
  | null;

export interface SpecCardAttachment {
  name: string;
  kind: 'file-prefetch' | 'external' | 'kb' | 'other';
  ref: string; // 工作区路径或链接
}

export interface Chain {
  id: string;
  title: string;
  status: ChainStatus;
  rootTaskId: string | null;
  specCardId: string | null;
  ownerSessionId: string;
  /** 发起 /plan: 的主 agent 会话工作目录（角色会话统一创建于此，便于管理 profile 会话）。null=未捕获（GUI 建链），回退 kanban 存储。 */
  workspaceDir: string | null;
  checklistContractVersion?: 1 | null;
  executionContractVersion?: 2 | null;
  /** 建链 preflight 冻结的能力快照；null=旧链/手工建链（按 local 处理并留痕）。 */
  capabilities?: CapabilitySnapshot | null;
  /** 独立 userQuestions 验收决定的不可变凭证摘要；只用于 v2 acceptance 链。 */
  v2Acceptance?: V2AcceptanceBinding;
  createdAt: number;
}

export interface SpecCard {
  id: string;
  chainId: string;
  status: SpecCardStatus;
  sections: SpecCardSections;
  attachments: SpecCardAttachment[];
  /** diff 反证基准与合入目标分支；null=未声明（闸门回落 body 的 TARGET_BRANCH 解析）。 */
  targetBranch: string | null;
  /** 绿地声明（目标目录无 .git 的全新项目）。来自规划期清单，批准后不可变；
   *  true 时 D 卡由系统注入 GREENFIELD=1，merge-gate 据此建立首合入基线。
   *  null/false=既有仓库。 */
  greenfield?: boolean;
  /** 澄清阶段冻结的 TDD 计划；null=旧链（闸留痕 alarm-skip:tdd-plan-missing）。 */
  tddPlan?: TddPlanV1 | null;
  /** Human 追加修订次数；旧事件缺省投影为 0，用于 TDD gate 预算隔离。 */
  tddPlanRevision?: number;
  /** existingRunner 的 source 核对基线；null=未解析/plan 形态。 */
  baselineRef?: string | null;
  baselineSha?: string | null;
  rawDialogueRef: string | null;
  approvedAt: number | null;
  approvedBy: string | null;
}

export interface Task {
  id: string;
  chainId: string;
  title: string;
  body: string;
  assignee: Role;
  status: TaskStatus;
  mode: TaskMode;
  priority: number;
  parents: string[];
  children: string[];
  createdBy: 'v' | 'human' | 'auto';
  attempts: number;
  heartbeats: number[];
  /** 确定性会话 id（kbn-<taskId>），与角色会话 id 一致，供追踪定位与 resume。 */
  sessionId: string;
  /** 返工来源任务 id（评审失败 createReworkTask 生成）；null=非返工卡。 */
  reworkOfTaskId: string | null;
  /** 创建该返工卡的失败评审卡；可选以兼容旧事件。 */
  reworkReviewTaskId?: string;
  /** resume 会话 id（返工卡沿用被返工任务的会话，避免重头）；null=默认 kbn-<taskId>。 */
  resumeSessionId: string | null;
  /** 返工尝试次数（从被返工任务继承 +1）。 */
  reviewAttempt: number;
  /** 评审状态（普通卡 not-required）。 */
  reviewStatus: ReviewStatus;
  /** 建卡时从 Chain 复制的能力快照；角色与闸只读。 */
  capabilities?: CapabilitySnapshot | null;
  /** 人工放弃 blocked 卡后重建的新卡所替代的来源卡。 */
  replacementOfTaskId?: string | null;
  /** 此卡被人工放弃并重建后，新卡 id。 */
  replacedByTaskId?: string | null;
  /** Current V2 blocked epoch, null while unblocked; historical tasks may omit it. */
  blockedEpochId?: string | null;
}

export interface Handoff {
  summary: string;
  metadata: Record<string, unknown>;
  completedAt: number;
}

/** 链完成验收核对证据：主会话越权写工作区产物的单个线索。 */
export interface AuditEvidence {
  source: 'main-session-scan' | 'artifact-reconciliation' | string;
  detail: string;
  paths: string[];
  at?: number;
}

/** 链完成验收核对投影视图：warning 事件 + （可选）用户确认。 */
export interface ChainAudit {
  evidence: AuditEvidence[];
  warnedAt: number;
  warnedSeq: number;
  confirmedAt: number | null;
  confirmedBy: string | null;
  confirmedSeq: number | null;
  /**
   * 收尾审计复核闭环：同一审计器后续零发现后，历史发现不再是待处理问题。
   * 与人工确认（confirmedAt）分开：复核闭环是机器复核结论，人工确认是人的决定。
   */
  resolvedAt: number | null;
  resolvedSeq: number | null;
  resolvedBy: string | null;
}

/**
 * Chain-level human acceptance index, projected from the acceptance events.
 *
 * The index is the single source of truth for both the board view and the
 * conversation control tools: a draft never appears as a result, and an
 * acceptance is always bound to one candidate digest.
 */
export interface HumanAcceptanceIndex {
  /** chainId → the current acceptance candidate. */
  candidates: Map<string, AcceptanceCandidate>;
  /** chainId → the last saved draft. */
  drafts: Map<string, AcceptanceDraft>;
  /** chainId → the accepted record, bound to one candidate. */
  acceptances: Map<string, AcceptanceAcceptance>;
  /** chainId → the submitted issue batches. */
  batches: Map<string, AcceptanceIssueBatch[]>;
  /**
   * The human confirmations the trusted channel issued, keyed by chainId.
   *
   * A confirmation is the human proof for one exact candidate: the board has
   * to present it back when it records the acceptance.
   */
  confirmations?: Map<string, AcceptanceConfirmation[]>;
}

/** A human confirmation the trusted channel issued for one exact candidate. */
export interface AcceptanceConfirmation {
  chainId: string;
  round: number;
  candidateDigest: string;
  confirmation: string;
  source?: AcceptanceHumanSource;
}

/** 审计事件不是状态转换（不改变 Chain 状态，见 state-machine.ts）。 */
export const isAuditEventKind = (kind: EventKind): boolean =>
  kind === 'chain/audit-warning' || kind === 'chain/audit-confirmed' || kind === 'chain/merge-confirmed';

export interface KanbanEvent {
  seq: number;
  chainId: string;
  taskId: string | null;
  kind: EventKind;
  payload: Record<string, unknown>;
  author: string; // 'v'|'p'|'w'|'d'|'human'|'system'|agent id
  at: number;
}

export interface BoardState {
  chains: Map<string, Chain>;
  tasks: Map<string, Task>;
  specCards: Map<string, SpecCard>;
  handoffs: Map<string, Handoff>; // taskId → 完成交接
  auditWarnings: Map<string, ChainAudit>; // chainId → 验收核对视图
  contracts?: ContractIndex;
  /** Event-projected execution state for newly adopted V2 chains only. */
  runtime: RuntimeIndex;
  /** Event-projected chain-level human acceptance state (V2 only). */
  acceptances?: HumanAcceptanceIndex;
  events: KanbanEvent[];
}
