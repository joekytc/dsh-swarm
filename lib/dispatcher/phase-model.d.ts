import type { BoardState, ReviewEvidence, Role, Task, TaskMode } from '../domain/types.js';
export type VPhase = 'p' | 'pt' | 'w2' | 'd' | 'dt' | 'w3' | 'summary';
export interface ChainOrchestration {
    chainId: string;
    phase: VPhase;
    sessionId: string | null;
    waitingOn: string | null;
    stallCount?: number;
    /** 已消费的人工恢复事件 seq（chain/reopened）：恢复后重置 stallCount 一次（2026-09-15，防反复清零）。 */
    reopenConsumedSeq?: number;
}
export declare const R20_PHASE_ORDER: VPhase[];
/** 每 phase 的期望建卡（pt 由 P 交付 pt_decision.needed=true 触发；dt 固定）。 */
export declare const R20_PHASE_EXPECT: Record<VPhase, {
    assignee: Role;
    mode: TaskMode;
} | null>;
/** 每阶段建卡的 body 生成指令（角色定位确定性模板，消除 V 自由发挥导致的角色漂移）。
 *  P=计划者（绝不执行）、D=唯一执行者（TARGET_REPO 必须取自规格卡 file-prefetch 附件 ref，禁止回退/猜测）、
 *  W=KB 同步（绝不执行代码）。V 把对应模板写入 kanban_create 的 body。 */
export declare const PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>>;
/** W 角色知识库双模式：按 kbMode 构建各阶段建卡 body 指令（phase 键控——W2/W3 同为
 *  assignee='w'+mode='kb'，assignee+mode 签名无法区分两相文案；系统状态本就按 phase 键控）。
 *  remote → PHASE_INSTRUCTIONS 原文（护栏测试零改动前提）；local → 覆盖 w2/w3/d/dt 四相
 *  （skill 工具加载 llm-wiki + 本地库 fs 读写，禁 wiki_write/wiki_read），p/pt/summary 原样回落。
 *  ctx.taskId 给出则插值确切页路径，缺省用占位符（建卡时 taskId 尚不存在，消费点传 undefined）。 */
export declare function buildPhaseInstruction(phase: VPhase, ctx: {
    chainId: string;
    taskId?: string;
}, kbMode: 'remote' | 'local'): string;
/** 提取 P 交接里 pt_decision 的 reason（PT 阶段注入 V context，供 PT 卡 body 引用评审理由）。 */
export declare function extractPtReason(state: BoardState, chainId: string): string;
/** 评审 issues 统一格式化（对账/遗留建议注入用）：`- [severity] title — detail（location）`。 */
export declare function formatIssues(issues: ReviewEvidence['issues']): string;
/** 最近一次 PT review/passed 的 issues（pass 时即非阻塞建议留档）：建 D 卡时注入「评审遗留建议」。
 *  取事件 payload.evidence（recordReview 落盘），按 reviewTaskId 回查任务确认 pt/review-plan 归属。 */
export declare function extractPtPassSuggestions(state: BoardState, chainId: string): ReviewEvidence['issues'];
export declare function isVoidReview(task: Task, events: ReadonlyArray<{
    taskId: string | null;
    kind: string;
}>): boolean;
