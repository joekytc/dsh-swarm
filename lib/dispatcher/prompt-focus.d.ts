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
export declare function projectPromptFocus(view: RoleContractView): PromptFocusProjection;
export declare function promptFocusLines(projection: PromptFocusProjection): string[];
