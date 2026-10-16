import { type EvidenceState } from '../domain/evidence-check.js';
export interface EvidenceCheckResult {
    title: string;
    severity: string;
    state: EvidenceState;
    detail: string;
}
/** 重放执行目标（仅证据重放使用；闸零执行，不再有 GateCommand 语义）。 */
interface ReplayCommand {
    command: string;
    cwd: string;
}
interface ReplayResult {
    command: string;
    exitCode: number | null;
    durationMs: number;
    output: string;
    truncated: boolean;
    timedOut?: boolean;
}
/** 单条重放命令执行（spawn bash -c，超时按进程组 SIGKILL、输出截断）。 */
declare function runReplayCommand(cmd: ReplayCommand, timeoutMs: number): Promise<ReplayResult>;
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
    run?: typeof runReplayCommand;
}
export declare function checkIssueEvidence(input: {
    issues: unknown;
} & ReplayCfg): Promise<EvidenceCheckResult[]>;
export {};
