import type { BoardState } from './types.js';
/** OpenSpec change 目录合同；任务清单唯一事实源是 tasksPath 指向的 tasks.md。 */
export interface OpenSpecChecklistContractV1 {
    checklistContractVersion: 1;
    artifactsPath: string;
    tasksPath: string;
}
export interface ChecklistItem {
    ref: string;
    text: string;
    done: boolean;
    line: number;
}
export interface ChecklistProgress {
    done: number;
    total: number;
    unfinished: string[];
}
export type Validation<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    errors: string[];
};
export type ChecklistContract = OpenSpecChecklistContractV1;
export type ChecklistValidation<T> = Validation<T>;
export type ResolvedChecklistContract = {
    kind: 'v1';
    contract: OpenSpecChecklistContractV1;
} | {
    kind: 'legacy';
} | {
    kind: 'invalid';
    errors: string[];
};
export declare function isSafeChecklistPath(value: unknown): value is string;
export declare function validateOpenSpecChecklistContractV1(raw: unknown): Validation<OpenSpecChecklistContractV1>;
export declare function parseOpenSpecChecklist(markdown: string): Validation<ChecklistItem[]>;
export declare function validateChecklistSnapshot(contract: OpenSpecChecklistContractV1, markdown: string): Validation<ChecklistItem[]>;
export declare function validateChecklistSnapshot(markdown: string, contract: OpenSpecChecklistContractV1): Validation<ChecklistItem[]>;
export declare function checklistProgress(items: readonly ChecklistItem[]): ChecklistProgress;
/** 绑定提交 diff 中从 [ ] 变为 [x] 的 ref 集合（CRLF 已归一，ref 边界精确匹配）。 */
export declare function flippedChecklistRefs(diff: string): string[];
export declare function resolveChainChecklistContract(state: BoardState, chainId: string): ResolvedChecklistContract;
export declare const validateChecklistContract: typeof validateOpenSpecChecklistContractV1;
export declare function resolveChecklistContract(input: unknown): ResolvedChecklistContract;
export declare const resolveLegacyChainContract: typeof resolveChecklistContract;
