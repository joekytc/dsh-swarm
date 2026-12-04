/**
 * bash 写意图判定：把「是否写」与「写到哪」分开。
 *
 * 2026-11-26 P 卡事故（README 徽章任务）三处误判：
 *  - heredoc 正文 / 引号内的 `>` 不是重定向（`<!-- dsh-task:1.1 -->` 被当重定向）；
 *  - `node -e` 只读探查被当写意图；
 *  - 目标解析不出时被断言「改了源码」，而事实只是「无法确认」。
 */
export interface BashWriteAnalysis {
    isWrite: boolean;
    /** 解析出的写目标（相对路径保持原样）；空 = 无法确认。 */
    targets: string[];
}
/** 命令的有效工作目录：最后一个 cd 目标。 */
export declare function effectiveCommandCwd(command: string, fallback: string): string;
export declare function analyzeBashWrite(command: string): BashWriteAnalysis;
