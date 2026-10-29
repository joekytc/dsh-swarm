export { tddPlanSha256 } from './tdd-plan-fingerprint.js';
export type TddMode = 'tdd' | 'unavailable';
export interface ExistingRunner {
    runner: string;
    command: string[];
    source: string;
    testPattern: string[];
    evidence: string[];
}
export type TddTestScope = {
    kind: 'explicit-files';
    files: string[];
} | {
    kind: 'explicit-patterns';
    patterns: string[];
} | {
    kind: 'runner-default';
    patterns: string[];
};
export interface TddPlanPayload {
    runner: string;
    command: string[];
    source: string;
    devDependencies: Record<string, string>;
    writeFiles: Array<{
        path: string;
        content: string;
        sha256: string;
    }>;
    testFiles: string[];
    /** 新增业务源码路径；bootstrap 不写入这些文件，闸只允许本清单声明的新文件。 */
    implementationFiles?: string[];
    testSkeleton: string;
    installCommand: string[];
    probeCommand: string[];
}
export interface TddPlanV1 {
    version: 1;
    mode: TddMode;
    existingRunner?: ExistingRunner;
    plan?: TddPlanPayload;
    docsOnly?: boolean;
    unavailable?: {
        reason: string;
        evidence: string[];
    };
}
export declare function matchesTddTestPattern(path: string, patterns: readonly string[]): boolean;
/** The frozen argv is the source of truth for the test scope. */
export declare function deriveTddTestScope(runner: ExistingRunner): TddTestScope;
/** `<安全相对路径>#<锚>`。 */
export declare function splitTddSource(source: string): {
    path: string;
    anchor: string;
} | null;
/** 计划校验：三态、未知字段拒绝、source/hash/argv/依赖一致性。返回值可直接落 SpecCard.tddPlan。 */
export declare function validateTddPlan(v: unknown): {
    ok: true;
    value: TddPlanV1;
} | {
    ok: false;
    errors: string[];
};
/** 当前生效的 runner（existingRunner 优先）：闸与投影共用同一优先级。 */
export declare function activeTddCommand(plan: TddPlanV1): {
    runner: string;
    command: string[];
    source: string;
} | null;
/** D 紧凑块：冻结测试策略；闸执行 canonical command，计划变更需人工确认。 */
export declare function formatTddPlanCompact(plan: TddPlanV1): string;
/** P / PT / DT：完整计划（人工批准原文）。 */
export declare function formatTddPlanFull(plan: TddPlanV1): string;
/** W3：runner + D handoff 自报 RED/GREEN 摘要（只作声明留痕，不是系统闸的实跑证明）。 */
export declare function formatTddPlanSummary(plan: TddPlanV1, runtime?: unknown): string;
/** Human UI approval bound to the normalized candidate and the current card revision. */
export interface TddPlanAmendmentApproval {
    source: 'userQuestions';
    chainId: string;
    specCardId: string;
    revision: number;
    planSha256: string;
}
