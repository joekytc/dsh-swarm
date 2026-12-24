import type { BoardState, KanbanEvent, ReviewEvidence, Role, Task, TaskMode } from '../domain/types.js';
export type VPhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'summary';
export interface ChainOrchestration {
    chainId: string;
    phase: VPhase;
    sessionId: string | null;
    waitingOn: string | null;
    stallCount?: number;
    /** Bounded receipt-reconciliation rounds after a create call whose result was unreadable. */
    receiptReconciles?: number;
    receiptReconcilePhase?: VPhase;
    /** 已消费的人工恢复事件 seq（chain/reopened）：恢复后重置 stallCount 一次（2026-09-15，防反复清零）。 */
    reopenConsumedSeq?: number;
}
export declare const R20_PHASE_ORDER: VPhase[];
/** 每 phase 的期望建卡（pt 由 P 交付 pt_decision.needed=true 触发；dt 固定）。 */
export declare const R20_PHASE_EXPECT: Record<VPhase, {
    assignee: Role;
    mode: TaskMode;
} | null>;
export declare const MAX_CONTRACT_REVIEW_REWORKS = 3;
export interface ContractActionState {
    board: BoardState;
    cursor: ChainOrchestration;
}
export type ContractAction = {
    kind: 'create';
    phase: VPhase;
    assignee: Role;
    mode: TaskMode;
    parentIds: readonly string[];
    cursor: string;
} | {
    kind: 'wait';
    taskId: string | null;
    reason: string;
    cursor: string;
} | {
    kind: 'coordinate';
    phase: VPhase;
    nextPhase?: VPhase;
    reason: string;
    cursor: string;
};
/** Counts validated, same-chain contract review failures only; legacy review text has no reasonKind proof. */
export declare function countReviewReworks(events: readonly KanbanEvent[], chainId: string, role: 'pt' | 'dt'): number;
/** Computes at most one v2 action from projected same-chain events and the persisted phase cursor. */
export declare function nextContractAction(state: ContractActionState, chainId: string): ContractAction;
/** Stage intent for the v2 contract: one short line per stage, no second copy of the role rules. */
export declare const PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>>;
/** V2 stage intent is the only dispatchable instruction layer. */
export declare function buildPhaseInstruction(phase: VPhase): string;
/** 提取 P 交接里 pt_decision 的 reason（PT 阶段注入 V context，供 PT 卡 body 引用评审理由）。 */
export declare function extractPtReason(state: BoardState, chainId: string): string;
/** 评审 issues 统一格式化：保留定位、依据、问题/建议、refs、对账状态与证据指针。 */
export declare function formatIssues(issues: ReviewEvidence['issues']): string;
/** 最近一次 PT review/passed 的 issues（pass 时即非阻塞建议留档）。 */
export declare function extractPtPassSuggestions(state: BoardState, chainId: string): ReviewEvidence['issues'];
/** 仅评审卡：archived 且从未处理过 verdict = 作废（void）。human 归档评审卡即作废，编排器视其不存在。
 *  非评审卡（p/d/w…）一律返回 false——避免误判"该阶段无卡"而重复建卡。 */
export declare function isVoidReview(task: Task, events: ReadonlyArray<{
    taskId: string | null;
    kind: string;
}>): boolean;
