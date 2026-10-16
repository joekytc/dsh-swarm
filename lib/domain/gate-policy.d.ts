/** 核验通过的检查项（留痕口径：命令 / 出处 / runner / 会话证据）。 */
export interface GateChecks {
    command: string;
    source: string;
    runner: string | null;
    testFiles: string[] | null;
    /** 命中的会话 id（D 会话或其后代委派会话）与事件 seq。 */
    sessionId: string;
    seq: number | null;
}
export type GateOutcome = {
    kind: 'verify';
    checks: GateChecks;
} | {
    kind: 'bounce';
    reason: string;
} | {
    kind: 'alarm-skip';
    reason: string;
} | {
    kind: 'silent-skip';
    reason: string;
};
/** source 锚核验事实（装配层读 worktree 文件后传入）。 */
export interface GateSourceCheck {
    ok: boolean;
    reason?: string;
}
/** 会话日志核验事实（装配层取 D 会话树后传入；null=不可得 → alarm-skip）。 */
export interface GateSessionCheck {
    match: 'hit-ok' | 'hit-failed' | 'none';
    /** 会话树是否完整可读（false = 部分子会话不可读 → 不得据此 bounce）。 */
    complete: boolean;
    sessionId: string;
    seq?: number;
    note?: string;
}
export type SkippedVerdict = {
    action: 'allow-alarm';
    reason: string;
} | {
    action: 'bounce';
    reason: string;
} | {
    action: 'proceed';
};
/** ④ tdd.skipped 声明互证：diff 实况三分支（改声明 / tdd 先行 / 放行留痕）。
 * 返回类型排除 proceed（proceed 仅为 test_files 对称核验的"放行"语义）。 */
export declare function classifySkippedDeclaration(diffFiles: string[] | null): Exclude<SkippedVerdict, {
    action: 'proceed';
}>;
/** 对称核验：声明 tdd.test_files 但 diff 零测试变更（拿旧测试交差）→ bounce。
 * 注：2026-10-16 起 deriveGatePlan 不再调用本函数（判据改为「command + source + 会话日志」核验），
 * 保留导出供既有调用方/回归测试；test_files 仅作声明形状与路径合法性校验。 */
export declare function classifyTestFilesDeclaration(diffFiles: string[] | null): SkippedVerdict;
/** 分支名白名单（targetBranch 创建校验与 body 解析共用）：仅 [A-Za-z0-9._/-] 且不以 `-` 开头——
 *  拒 git 旗标注入（`--output=/x` 可写任意路径文件）。空串返回 false（调用方决定空值语义）。 */
export declare const isSafeBranchName: (v: string) => boolean;
/** 从 D 卡 body 解析 diff base（`TARGET_BRANCH=<分支名>`）。
 *  upstreamBranch（规格卡 targetBranch 字段）非空白且合法 → 优先采用；否则回落 body 解析。 */
export declare function resolveDiffBase(body: string, upstreamBranch?: string | null): string | null;
export declare function branchMatches(current: string | null, declared: unknown): boolean;
export declare function deriveGatePlan(input: {
    assignee: string;
    mode: string;
    handoff: {
        metadata?: Record<string, unknown>;
    };
    config: {
        enabled: boolean;
    };
    /** 装配层 git diff --name-only base...HEAD 结果；undefined/null=不可得（保守）。 */
    diffFiles?: string[] | null;
    /** source 锚核验事实（装配层读 worktree 文件）；null/缺省=未核验。 */
    sourceCheck?: GateSourceCheck | null;
    /** 会话日志核验事实（装配层取 D 会话树）；null/缺省=不可得。 */
    sessionCheck?: GateSessionCheck | null;
}): GateOutcome;
