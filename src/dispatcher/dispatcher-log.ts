import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigProvider } from '../services/config-provider.js';

/** 把 [dsh-swarm] 关键事件追加到 storageDir/dispatcher.log，便于无控制台时观测调度器状态。 */
export function logToFile(file: string, msg: string): void {
  try { writeFileSync(file, new Date().toISOString() + ' ' + msg + '\n', { flag: 'a' }); } catch { /* 忽略写失败 */ }
}

/** 关键事件追加落盘 storageDir/dispatcher.log（与 dispatcher.ts 同一文件、同一行格式）——
 *  agent-runner 未注入 logFile，按 dispatcher 同款方式经 configProvider 派生 storageDir；
 *  写失败静默忽略（日志只是观测面，事件日志才是事实源）。 */
export function logToDispatcherLog(configProvider: ConfigProvider, msg: string): void {
  try {
    const storageDir = configProvider.getEffective().storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? process.cwd());
    logToFile(join(storageDir, 'dispatcher.log'), msg);
  } catch { /* 忽略写失败 */ }
}
