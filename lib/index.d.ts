import type { Context } from '@deepseek-ai/cordis';
import { Config, type KanbanConfig } from './config.js';
export declare const name = "dsh-swarm";
export { Config };
export declare const inject: string[];
/** 等待多个服务同时可用后再接线（如 tools 先于 kanban 出现时，单服务轮询会过早执行）。
 *  超时 = 宿主启动慢或服务缺失，该接线永不执行——必须响亮点名缺失服务与接线用途。
 *  双路告警：console.warn（宿主控制台）+ log 回调（落 dispatcher.log）。
 *  超时后仅停止轮询（保持既有停止语义），不重试、不改等待时长。 */
export declare function wireAllAvailable(ctx: Context, names: string[], fn: () => void, timeoutMs?: number, label?: string, log?: (msg: string) => void): () => void;
export declare function apply(ctx: Context, config: KanbanConfig): void;
