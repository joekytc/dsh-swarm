import { type TddPlanV1 } from './tdd-plan.js';
/** 执行计划（前置门全过后交装配层执行；留痕口径：命令 / 出处 / runner / 声明测试文件 / 执行目录）。 */
export interface ExecutePlan {
    command: string;
    source: string;
    runner: string | null;
    testFiles: string[] | null;
    workdir: string;
}
export type GateOutcome = {
    kind: 'execute';
    plan: ExecutePlan;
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
/** 一次命令执行的客观事实（与执行器实现无关；provider 直接透传 runTddCommand 的结果）。 */
export interface GateRunFact {
    kind: 'pass' | 'fail' | 'env';
    reason: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number;
    outputTail: string;
}
/** 留痕钩子（**不参与判定**）：日志闸留痕 + 工作区告警。 */
export interface GateHooks {
    sessionTrace?: string;
    workspaceDelta?: string;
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
}): GateOutcome;
/** TDD 计划闸事实（装配层采集：基线/当前文件内容、diff、提交顺序；闸本身不 spawn）。 */
export interface TddGateFacts {
    baselineSha: string | null;
    baselineFileExists(path: string): boolean;
    baselineFileContains(path: string, needle: string): boolean;
    diff: {
        status: string;
        path: string;
    }[];
    /** 基线/当前文件内容（可选）；缺失时跳过依赖与 scripts 超集复核。 */
    baselineFileContent?(path: string): string | null;
    currentFileContent?(path: string): string | null;
    /** a 是否不晚于 b；null/缺省表示提交顺序不可判定。 */
    isAncestor?(commit: string, of: string): boolean | null;
}
/** TDD 计划闸（纯函数，不 spawn）：计划 ↔ 声明一致性 + source 归属/基线 + bootstrap 超集 + RED/GREEN 证据。
 *  旧链无计划 → alarm-skip:tdd-plan-missing（放行，不改变既有执行闸行为）。 */
export declare function evaluateTddGate(plan: TddPlanV1 | null, metadata: Record<string, unknown>, facts: TddGateFacts): {
    ok: boolean;
    alarms: string[];
    reason?: string;
    classification?: 'plan-review-required';
};
/** 执行闸裁决（纯函数）：把「执行计划 + 一次执行事实 + 留痕钩子」判成 gate hook 返回形状。
 *  - run === null（执行器不可用/未执行）→ skipped：留痕放行，不阻断链；
 *  - env（环境类：超时/命令不存在/沙箱不可用…）→ skipped：**不计 D 的账**（不消耗 MAX_GATE_BOUNCES 预算）；
 *  - fail → ok:false：detail 带命令 / 退出码 / 判据理由 / 输出尾部，便于 D 一轮自纠；
 *  - pass → ok:true：detail 带日志闸留痕（sessionTrace）与工作区告警（workspaceDelta）。
 *  **日志闸只进 detail，绝不参与判定**（E3 降级为留痕/告警）。 */
export declare function resolveGateVerdict(input: {
    plan: ExecutePlan;
    run: GateRunFact | null;
    hooks?: GateHooks;
}): {
    ok: boolean;
    detail: string;
} | {
    skipped: true;
    reason: string;
};
