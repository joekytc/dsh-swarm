import type { Task } from './types.js';

/**
 * Mira addresses a DSH session as `dsh:<sessionId>` in its own key space.
 * Strip that host-only prefix for identity comparisons/lookups; persisted
 * session ids and DSH host ids stay without it.
 */
export function hostSessionId(sessionId: string | null | undefined): string | null {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith('dsh:') ? trimmed.slice('dsh:'.length).trim() : trimmed;
  return normalized || null;
}

/** The deterministic session id of the next human-confirmed rotation. */
export function nextRotatedSessionId(task: Pick<Task, 'id' | 'sessionId' | 'sessionRotations'>): string {
  const next = (task.sessionRotations ?? 0) + 1;
  return `kbn-${task.id}-r${next}`;
}

/** True when a session id is an incarnation this task may still own. */
export function isTaskSessionIncarnation(taskId: string, sessionId: string): boolean {
  const normalized = hostSessionId(sessionId);
  return normalized === `kbn-${taskId}` || new RegExp(`^kbn-${taskId}-r[1-9][0-9]*$`).test(normalized ?? '');
}

/**
 * Resolve the owning task id from a task role session id.
 *
 * A role session is `kbn-<taskId>` or a rotated incarnation
 * `kbn-<taskId>-r<N>`; both name the same card. Orchestration sessions
 * (`kbn-v-<chainId>`) and unrelated ids return null.
 */
export function taskIdFromRoleSessionId(sessionId: string | null | undefined): string | null {
  const normalized = hostSessionId(sessionId);
  if (!normalized || !normalized.startsWith('kbn-') || normalized.startsWith('kbn-v-')) return null;
  const rest = normalized.slice('kbn-'.length);
  if (!rest) return null;
  const rotated = /^(.*)-r[1-9][0-9]*$/.exec(rest);
  return rotated ? rotated[1]! : rest;
}
