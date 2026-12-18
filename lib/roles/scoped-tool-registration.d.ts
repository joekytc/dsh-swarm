type ScopedToolRegistry = {
    register(definition: unknown): () => void;
    get?(name: string, scope?: unknown): unknown;
};
/** 角色工具归属标记：挂在工具定义上（Symbol.for 跨热重载模块实例稳定），
 *  重跑 setup 时据此判定「同 scope 已存在的同名工具是否就是本次要装的同一份组合」。 */
export declare const SCOPED_TOOL_OWNER: unique symbol;
export interface ScopedToolOwner {
    role: string;
    taskId: string;
}
export declare function brandScopedTool<T extends object>(definition: T, owner: ScopedToolOwner): T;
export declare function scopedToolOwnerOf(definition: unknown): ScopedToolOwner | undefined;
/** dsh-tools 同 scope 同名注册的拒绝文案（NamedEntries.duplicateError）。 */
export declare function isScopedToolDuplicateError(error: unknown): boolean;
/** 幂等注册一条工具到 agent scope。
 *  背景：插件热重载会重置 sessionCompositions WeakMap，resume 把仍 live 的会话当成未组合而重跑 setup；
 *  直接 register 会撞 dsh-tools 同 scope 同名冲突，把会话卡在 interrupted。
 *  规则：
 *  - 预检命中同名工具：带归属标记且 role+taskId 一致 → 已是同一份组合，跳过；
 *    带归属标记但归属不同 → 抛归属冲突，不静默顶替；
 *    无归属标记 → 可能是继承的全局工具（需 shadow）或修复前注册的同层工具，照常 register。
 *  - register 抛同名重复：说明同层已有同名工具。带不同归属 → 抛归属冲突；
 *    同归属或修复前遗留（无标记）→ 视为已注册，跳过。 */
export declare function registerScopedToolIdempotent(agentCtx: unknown, registry: ScopedToolRegistry, definition: unknown): boolean;
export {};
