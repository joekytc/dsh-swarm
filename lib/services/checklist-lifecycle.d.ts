import type { ChecklistLifecycleVerdict, BoardState, Handoff, Task } from '../domain/types.js';
import type { TddPlanV1 } from '../domain/tdd-plan.js';
export type { ChecklistLifecycleVerdict };
export interface OpenSpecCliResult {
    ok: boolean;
    version?: string;
    errors?: string[];
}
export interface ChecklistLifecycleDeps {
    /** 执行目录（worktree）。null=无法解析 → fail-closed。 */
    resolveExecutionDir(task: Task, handoff: Handoff, state: BoardState): Promise<string | null> | string | null;
    /** 读文本文件；不可读返回 null（缺文件/越界/符号链接等由实现层保证 fail-closed）。 */
    readText(absPath: string): Promise<string | null> | string | null;
    /** Read a file diff in the bound commit; null means the commit cannot be verified. */
    readCommitDiff(commitHash: string, relativeTasksPath: string, cwd: string): Promise<string | null> | string | null;
    /** 冻结的 TDD 计划；缺省/null = 旧链，不做 docsOnly 判定。 */
    tddPlanOf?(task: Task): TddPlanV1 | null;
    /** 可选 OpenSpec CLI 严格校验；null=本机无 CLI，降级本地解析。 */
    validateTasks?(input: {
        tasksPath: string;
        execDir: string;
    }): Promise<OpenSpecCliResult | null> | OpenSpecCliResult | null;
}
type LifecycleStage = 'p' | 'd' | 'dt' | 'w3';
/** 阶段识别：p:openspec=P（任务7A 清单预校验）、d:execute=D、dt:review-impl=DT、
 *  w:kb 且语义父=D（D 已终态）=W3；其余（PT/W2）不适用。 */
export declare function checklistStageOf(task: Task, state: BoardState): LifecycleStage | null;
/** 绑定提交 diff 中某 ref 是否从 [ ] 变为 [x]（CRLF 已归一）。 */
export declare function commitDiffProvesTransition(diff: string, ref: string): boolean;
/** 纯编排核对（IO 经 deps 注入）。null=阶段不适用；legacy=旧链兼容放行；ok=false=fail-closed。 */
export declare function evaluateChecklistLifecycle(task: Task, handoff: Handoff, state: BoardState, deps: ChecklistLifecycleDeps): Promise<ChecklistLifecycleVerdict>;
