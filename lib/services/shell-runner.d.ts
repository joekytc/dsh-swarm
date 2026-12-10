import { type RunVerdict } from '../domain/run-verdict.js';
import type { CollectedOutput, ShellExecution } from '@deepseek-ai/dsh-shell';
export interface ShellRunOutcome extends RunVerdict {
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    aborted?: boolean;
    infrastructureError?: string | null;
    durationMs: number;
    /** 输出尾部（供 agent 自纠），默认裁到最后 2000 字符。 */
    outputTail: string;
    command: string;
    /** The host's original stream facts; outputTail is only a diagnostic projection. */
    stdout?: CollectedOutput;
    stderr?: CollectedOutput;
}
/** 注入式执行器（生产由 {@link shellExecFrom} 用 ctx.get('shell') 包装，测试用假函数）。 */
export type ShellRunExec = (req: {
    command: string;
    workdir: string;
    timeoutMs: number;
    stdoutMaxBytes?: number;
    signal?: AbortSignal;
    /** Extra environment entries for this command only; the host merges them over its own. */
    env?: Record<string, string>;
    onStarted?: (execution: Pick<ShellExecution, 'kill' | 'result'>) => Promise<void>;
}) => Promise<{
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    aborted?: boolean;
    output: string;
    durationMs: number;
    stdout?: CollectedOutput;
    stderr?: CollectedOutput;
    infrastructureError?: string | null;
}>;
export interface ShellRunDeps {
    /** null = 宿主 shell 执行器不可用（fail-open）。 */
    exec: ShellRunExec | null;
    timeoutMs: number;
    stdoutMaxBytes?: number;
}
export interface ShellRunInput {
    command: string;
    workdir: string;
    signal?: AbortSignal;
}
/** 跑一条命令并给判据结论（不抛异常、不重试）。 */
export declare function runTddCommand(deps: ShellRunDeps, input: ShellRunInput): Promise<ShellRunOutcome>;
/** 把宿主 `ShellExecutor` 包装成 {@link ShellRunExec}；`ctx.get('shell')` 缺失 → null（上层 fail-open）。
 *  执行形态：`resolve`（补默认/钳上限）→ `execute` → `result()`（前台投影）；
 *  `onExpiry:'kill'` 到点击杀，`sandboxPolicy` 用 `danger-full-access`——与 D 等价的环境，
 *  `workspace-write` 会因依赖缓存写在 workspace 外而误判 Go/Cargo/Maven/Flutter。 */
export declare function shellExecFrom(ctx: {
    get(name: string): unknown;
}): ShellRunExec | null;
