/** DT 评审证据三级核验编排（PR2）：L1 缺证标记 → L2 纸面核对（零执行）→ L3 重放（默认关，非沙箱）。
 * 非阻塞：任何结果只返回留痕数据，不改 verdict、不 throw。
 * 2026-10-17 E9：L3 重放**与执行闸共用一套执行器**（`shell-runner.runTddCommand` + 宿主 ShellExecutor），
 * 本文件不再自建 spawn（原 runReplayCommand/runReplayCommands 已删）；执行器不可用（`exec === null`）或
 * 判 env（环境类）→ `could-not-replay` 留痕，不阻断。
 * replay 特有安全门（allowPrefixes 前缀白名单 + forbidden 子串黑名单）留在本层**先校验**，不下沉到执行器
 * （执行器只管执行，白名单是重放路径自己的授权面）。 */
import { type EvidenceState } from '../domain/evidence-check.js';
import { type ShellRunExec } from './shell-runner.js';
export interface EvidenceCheckResult {
    title: string;
    severity: string;
    state: EvidenceState;
    detail: string;
}
/** 沿父链找最近 execute 卡的 worktree_dir（重放 cwd=被评审代码所在处）。 */
export declare function resolveTargetWorktree(parents: Array<{
    assignee: string;
    mode: string;
    metadata?: Record<string, unknown>;
}>): string | null;
interface ReplayCfg {
    replayEnabled: boolean;
    timeoutMs: number;
    allowPrefixes: string[];
    /** 黑名单子串预检（沿用 gates.forbidden 纵深，评审 Important：不得清空）。 */
    forbidden?: string[];
    worktreeDir: string | null;
    readFile: (p: string) => Promise<string | null>;
    /** 注入执行器（shell-runner 的 ShellRunExec，生产由 `shellExecFrom(ctx)` 提供）；null/缺省=不可用。 */
    exec?: ShellRunExec | null;
}
export declare function checkIssueEvidence(input: {
    issues: unknown;
} & ReplayCfg): Promise<EvidenceCheckResult[]>;
export {};
