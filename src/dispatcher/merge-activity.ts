// src/dispatcher/merge-activity.ts
// 工作区活动只读判定：判断交付工作区当前是否仍被宿主会话使用。
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonical } from './merge-git.js';
import { taskIdFromRoleSessionId } from '../domain/session-rotation.js';

export interface WorktreeActivityAgent {
  readonly id: string;
  readonly status: string;
  readonly session?: { header?: { cwd?: string } };
}

/**
 * 只读地判断某个交付工作区当前是否仍被使用。
 * 两个信号：交付会话本身仍非 idle；或任一会话的工作目录落在该工作区内。
 * 不取消、不结束任何会话：无法证明空闲时返回 false，收尾侧据此保留工作区。
 */
export function verifyWorktreeHasNoLiveActivity(
  taskId: string,
  worktreeDir: string,
  agents: readonly WorktreeActivityAgent[],
): boolean {
  const own = agents.filter(agent => taskIdFromRoleSessionId(agent.id) === taskId);
  if (!own.every(agent => agent.status === 'idle' || agent.status === 'terminated')) return false;
  for (const agent of agents) {
    if (agent.status === 'idle' || agent.status === 'terminated') continue;
    const cwd = agent.session?.header?.cwd;
    if (!cwd) continue;
    if (isPathWithin(worktreeDir, cwd)) return false;
  }
  return true;
}

/**
 * 生产收尾用的工作区活动核验器：把宿主活体会话清单交给唯一判定源。
 * 清单不可读 → 无法证明空闲 → false（保持合并），不猜测放行。
 */
export function buildWorktreeIdleVerifier(
  agents: { list?(): readonly WorktreeActivityAgent[] } | undefined,
): (task: { id: string }, worktreeDir: string) => Promise<boolean> {
  return async (task, worktreeDir) => {
    const live = agents?.list?.();
    if (!Array.isArray(live)) return false;
    return verifyWorktreeHasNoLiveActivity(task.id, worktreeDir, live);
  };
}

/** 仓库根与工作区路径比较（保留原始与真实两种写法）。 */
function isPathWithin(root: string, candidate: string): boolean {
  for (const candidatePath of pathVariants(candidate)) {
    for (const rootPath of pathVariants(root)) {
      const delta = relative(rootPath, candidatePath);
      if (delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta)) return true;
    }
  }
  return false;
}

/** 同一路径的原始与真实两种写法；目录不存在时只保留原始写法。 */
function pathVariants(path: string): string[] {
  const variants = new Set<string>([resolve(path)]);
  try { variants.add(canonical(path)); } catch { /* 路径不存在时只有原始写法可比 */ }
  return [...variants];
}
