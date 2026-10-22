export type TddMode = 'tdd' | 'unavailable';
export interface ExistingRunner {
    runner: string;
    command: string[];
    source: string;
    testPattern: string[];
    evidence: string[];
}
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
/** D 紧凑块：逐字执行 + 两条固定约束。 */
export declare function formatTddPlanCompact(plan: TddPlanV1): string;
/** P / PT / DT：完整计划（人工批准原文）。 */
export declare function formatTddPlanFull(plan: TddPlanV1): string;
/** W3：runner + RED/GREEN 摘要（只记录，不执行）；运行证据缺失时只给 runner。 */
export declare function formatTddPlanSummary(plan: TddPlanV1, runtime?: unknown): string;
