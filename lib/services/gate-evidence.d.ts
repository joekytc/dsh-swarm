export interface GateLogEntry {
    command: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number;
    reason: string;
    verdict: 'pass' | 'fail' | 'env';
    outputTail: string;
    sessionTrace?: string;
    workspaceDelta?: string;
}
/** 追加一条闸执行记录，返回日志路径 `<dir>/gate-logs/<taskId>.log`。 */
export declare function writeGateLog(dir: string, taskId: string, entry: GateLogEntry): Promise<string>;
