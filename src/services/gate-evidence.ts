// src/services/gate-evidence.ts
/** 执行闸证据落盘（E10 恢复存档）：一次闸执行的事实（命令/退出码/信号/超时/耗时/判据理由/输出尾部）
 *  与留痕钩子（日志闸 sessionTrace、工作区差异）追加写 `<dir>/gate-logs/<taskId>.log`——
 *  单文件 per task、**追加写**（每轮一条时间戳头），历史轮次不被覆盖；返回路径供 detail 引用翻账对质。
 *  本函数失败会抛（IO 故障不得被吞成静默丢证）：调用方 try/catch 兜底，**落盘失败绝不影响 verdict**。 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface GateLogEntry {
  command: string; exitCode: number | null; signal: string | null; timedOut: boolean;
  durationMs: number; reason: string; verdict: 'pass' | 'fail' | 'env';
  outputTail: string; sessionTrace?: string; workspaceDelta?: string;
}

/** 追加一条闸执行记录，返回日志路径 `<dir>/gate-logs/<taskId>.log`。 */
export async function writeGateLog(dir: string, taskId: string, entry: GateLogEntry): Promise<string> {
  const logDir = join(dir, 'gate-logs');
  await mkdir(logDir, { recursive: true });
  const path = join(logDir, `${taskId}.log`);
  const lines: string[] = [
    `== ${new Date().toISOString()} command=${entry.command} verdict=${entry.verdict}`,
    `exitCode=${entry.exitCode === null ? 'null' : entry.exitCode} signal=${entry.signal ?? 'null'}`
      + ` timedOut=${entry.timedOut} durationMs=${entry.durationMs}`,
    `reason=${entry.reason}`,
  ];
  if (entry.sessionTrace) lines.push(`sessionTrace=${entry.sessionTrace}`);
  if (entry.workspaceDelta) lines.push(`workspaceDelta=${entry.workspaceDelta}`);
  if (entry.outputTail) lines.push('-- outputTail', entry.outputTail);
  await appendFile(path, lines.join('\n') + '\n');
  return path;
}
