import { scopeOf } from '@deepseek-ai/dsh-scope';

type ScopedToolRegistry = {
  register(definition: unknown): () => void;
  get?(name: string, scope?: unknown): unknown;
};

/** 角色工具归属标记：挂在工具定义上（Symbol.for 跨热重载模块实例稳定），
 *  重跑 setup 时据此判定「同 scope 已存在的同名工具是否就是本次要装的同一份组合」。 */
export const SCOPED_TOOL_OWNER = Symbol.for('dsh-swarm.scoped-tool-owner');

export interface ScopedToolOwner { role: string; taskId: string }

export function brandScopedTool<T extends object>(definition: T, owner: ScopedToolOwner): T {
  Object.defineProperty(definition, SCOPED_TOOL_OWNER, { value: { role: owner.role, taskId: owner.taskId }, enumerable: false, configurable: true });
  return definition;
}

export function scopedToolOwnerOf(definition: unknown): ScopedToolOwner | undefined {
  const owner = (definition as Record<symbol, unknown> | null | undefined)?.[SCOPED_TOOL_OWNER];
  if (!owner || typeof owner !== 'object') return undefined;
  const { role, taskId } = owner as { role?: unknown; taskId?: unknown };
  return typeof role === 'string' && typeof taskId === 'string' ? { role, taskId } : undefined;
}

/** dsh-tools 同 scope 同名注册的拒绝文案（NamedEntries.duplicateError）。 */
export function isScopedToolDuplicateError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^tool ".*" is already registered\b/.test(message);
}

function ownershipConflict(name: string, have: ScopedToolOwner, wanted: ScopedToolOwner): Error {
  return new Error('tool "' + name + '" is already registered in this scope for role='
    + have.role + ' task=' + have.taskId + '; refusing to reuse it for role=' + wanted.role + ' task=' + wanted.taskId);
}

/** 幂等注册一条工具到 agent scope。
 *  背景：插件热重载会重置 sessionCompositions WeakMap，resume 把仍 live 的会话当成未组合而重跑 setup；
 *  直接 register 会撞 dsh-tools 同 scope 同名冲突，把会话卡在 interrupted。
 *  规则：
 *  - 预检命中同名工具：带归属标记且 role+taskId 一致 → 已是同一份组合，跳过；
 *    带归属标记但归属不同 → 抛归属冲突，不静默顶替；
 *    无归属标记 → 可能是继承的全局工具（需 shadow）或修复前注册的同层工具，照常 register。
 *  - register 抛同名重复：说明同层已有同名工具。带不同归属 → 抛归属冲突；
 *    同归属或修复前遗留（无标记）→ 视为已注册，跳过。 */
export function registerScopedToolIdempotent(
  agentCtx: unknown,
  registry: ScopedToolRegistry,
  definition: unknown,
): boolean {
  const name = (definition as { name?: unknown } | null | undefined)?.name;
  const wanted = scopedToolOwnerOf(definition);
  let scope: unknown;
  try { scope = scopeOf(agentCtx as never); } catch { scope = undefined; }
  const lookup = (): unknown => {
    if (typeof name !== 'string' || !name || scope === undefined || typeof registry.get !== 'function') return undefined;
    try { return registry.get(name, scope); } catch { return undefined; }
  };
  if (wanted) {
    const have = scopedToolOwnerOf(lookup());
    if (have) {
      if (have.role === wanted.role && have.taskId === wanted.taskId) return false;
      throw ownershipConflict(String(name), have, wanted);
    }
  }
  try {
    registry.register(definition);
    return true;
  } catch (error) {
    if (!isScopedToolDuplicateError(error)) throw error;
    const have = scopedToolOwnerOf(lookup());
    if (have && wanted && (have.role !== wanted.role || have.taskId !== wanted.taskId)) {
      throw ownershipConflict(String(name), have, wanted);
    }
    return false;
  }
}
