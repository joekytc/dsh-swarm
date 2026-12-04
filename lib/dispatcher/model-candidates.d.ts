import type { KanbanConfig } from '../config.js';
import type { Role } from '../domain/types.js';
export interface AgentModelOptions {
    provider: string;
    model: string;
    reasoningEffort?: string;
}
/**
 * 模型候选链（四层）：
 * ① 角色 primary（config.roles.models[role]）→ ② 降级候选（fallbacks，顺序=优先序，≤2）
 * → ③ 全局官方兜底（config.roles.chainFallback，恒垫链尾）→ ④ 宿主默认模型（defaultModel）。
 * 角色链全空 → 官方兜底单候选直用；官方兜底也未配 → 宿主默认模型；都无 → 空链（调用方不传 agentOptions）。
 * reasoningEffort 未指定一律 'high'。
 *
 * @returns 有序候选链（不含不可用者；可能为空 = 无任何配置）
 */
export declare function buildModelCandidates(config: KanbanConfig, role: Role, defaultModel?: AgentModelOptions): AgentModelOptions[];
/**
 * 判定 create/resume 错误是否属于候选不可用（可静默切换下一候选）。
 * 覆盖三类：provider/model 不可用（无适配器/不存在）、凭据缺失（官方账号未登录
 * MISSING_CREDENTIAL / 登录提示——不切换会把登录态问题误判成任务失败）。
 */
export declare function isModelUnavailableError(err: unknown): boolean;
/**
 * 模型候选循环唯一事实源（v-session.ts V 会话与 agent-runner.ts 任务会话两处候选循环合一）：
 * 逐候选 spawn → 成功则 await onSpawned(...)（registerModelChain/审计评论/chainStartIndex 等
 * 调用方特有副作用挂钩）后返回该候选产物；非 model 错误（isModelUnavailableError=false）立即
 * throw；model 错误 console.error 后累计 lastErr；候选耗尽 throw lastErr。
 */
export declare function spawnWithCandidates<T>(opts: {
    candidates: AgentModelOptions[];
    spawn: (candidate: AgentModelOptions) => Promise<T>;
    /** 候选不可用 console.error 前缀差异（V 为 'V '，runner 缺省 ''），保证两处文案逐字节不变 */
    unavailableLogPrefix?: string;
    /** spawn 成功后回调（registerModelChain/评论/chainStartIndex 等调用方特有副作用在此挂钩） */
    onSpawned?: (spawned: T, candidateIndex: number, candidate: AgentModelOptions) => void | Promise<void>;
}): Promise<T>;
