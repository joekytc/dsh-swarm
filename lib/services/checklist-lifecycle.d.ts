import type { BoardState, ChecklistLifecycleVerdict, Handoff, Task } from '../domain/types.js';
export type { ChecklistLifecycleVerdict };
export interface ChecklistLifecycleDeps {
    /** 执行目录（worktree）。null=无法解析 → fail-closed。 */
    resolveExecutionDir(task: Task, handoff: Handoff, state: BoardState): Promise<string | null> | string | null;
    /** 读文本文件；不可读返回 null（缺文件/越界/符号链接等由实现层保证 fail-closed）。 */
    readText(absPath: string): Promise<string | null> | string | null;
    /** Read a file diff in the bound commit; null means the commit cannot be verified. */
    readCommitDiff(commitHash: string, relativeTasksPath: string, cwd: string): Promise<string | null> | string | null;
}
type LifecycleStage = 'd' | 'dt' | 'w3';
/** 阶段识别：d:execute=D、dt:review-impl=DT、w:kb 且语义父=D（D 已终态）=W3；其余（P/PT/W2）不适用。 */
export declare function checklistStageOf(task: Task, state: BoardState): LifecycleStage | null;
/** 绑定提交 diff 中逐 ref 证明 checkbox 从 [ ] 变 [x]：必须同时出现移除行与勾选行（CRLF 已归一）。 */
export declare function commitDiffProvesTransition(diff: string, ref: string): boolean;
/** 纯编排核对（IO 经 deps 注入）。null=阶段不适用；legacy=旧链兼容放行；ok=false=fail-closed。 */
export declare function evaluateChecklistLifecycle(task: Task, handoff: Handoff, state: BoardState, deps: ChecklistLifecycleDeps): Promise<ChecklistLifecycleVerdict>;
