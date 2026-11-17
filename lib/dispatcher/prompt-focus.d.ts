import type { Task } from '../domain/types.js';
import type { RoleContractView } from '../domain/role-contract.js';
export interface PromptFocusFact {
    readonly label: '目标' | '状态' | '下一步' | '边界';
    readonly text: string;
    readonly sourceRefs: readonly string[];
    readonly sourceFields?: readonly string[];
}
export interface PromptFocusProjection {
    readonly facts: readonly PromptFocusFact[];
    readonly movedTaskEntryIds: readonly string[];
    readonly movedBindingNames: readonly string[];
}
export interface PromptFocusContext {
    readonly task: Pick<Task, 'title' | 'body' | 'status'>;
    readonly effectiveScenario: RoleContractView['scenario'];
    readonly dAnchor?: {
        repoDir: string;
        worktreeDir: string;
        branch: string;
        baseSha: string;
    };
}
export declare function projectPromptFocus(view: RoleContractView, context?: PromptFocusContext): PromptFocusProjection;
export declare function promptFocusLines(projection: PromptFocusProjection): string[];
