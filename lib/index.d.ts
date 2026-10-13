import type { Context } from '@deepseek-ai/cordis';
import { Config, type KanbanConfig } from './config.js';
export declare const name = "dsh-swarm";
export { Config };
/** 等待多个服务同时可用后再接线（如 tools 先于 kanban 出现时，单服务轮询会过早执行）。
 *  fail-loud 惯例：超时意味着宿主启动慢或服务缺失，该条接线将永不执行、对应功能永久瘫痪——
 *  静默清掉定时器会让用户以为任务卡死，必须响亮点名缺失服务与未接线的用途。
 *  双路告警：console.warn（宿主控制台可收）+ log 回调（落 dispatcher.log 留痕，写失败内部已吞）。
 *  超时后仅停止轮询（保持既有停止语义），不重试、不改等待时长。 */
export declare function wireAllAvailable(ctx: Context, names: string[], fn: () => void, timeoutMs?: number, label?: string, log?: (msg: string) => void): () => void;
export declare function apply(ctx: Context, config: KanbanConfig): void;
