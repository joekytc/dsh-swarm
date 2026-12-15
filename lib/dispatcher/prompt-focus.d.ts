import type { Task } from '../domain/types.js';
import type { RoleContractView } from '../domain/role-contract.js';
export interface PromptFocusFact {
    readonly label: '目标' | '状态' | '下一步' | '边界';
    readonly text: string;
    readonly sourceRefs: readonly string[];
    readonly sourceFields?: readonly string[];
    readonly lineParts?: readonly string[];
}
export interface PromptFocusProjection {
    readonly facts: readonly PromptFocusFact[];
    readonly movedTaskEntryIds: readonly string[];
    readonly movedBindingNames: readonly string[];
    /**
     * Evidence bindings that are not focus facts: the persisted D execution
     * anchor. They render under `## 依据与审计` beside `绑定：`, because a worktree
     * path and a base sha are what the delivery is judged against, not work the
     * card asks for. Names already bound with the same value are dropped here so
     * one fact never prints twice.
     */
    readonly evidenceBindingLines?: readonly string[];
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
/**
 * Provenance is folded into one machine marker per fact.
 *
 * The reference list and source-field locators stay on the fact object (they
 * feed the event stream and the attention report), but they never enter the
 * model-visible text: a per-fact ` <prov refs="N" />` carries only the count,
 * which is enough to tell "this fact is sourced" from "this fact is invented"
 * without spending a line per locator.
 */
export declare function promptFocusLines(projection: PromptFocusProjection): string[];
