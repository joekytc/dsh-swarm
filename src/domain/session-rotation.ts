import type { Task } from './types.js';

/** The deterministic session id of the next human-confirmed rotation. */
export function nextRotatedSessionId(task: Pick<Task, 'id' | 'sessionId' | 'sessionRotations'>): string {
  const next = (task.sessionRotations ?? 0) + 1;
  return `kbn-${task.id}-r${next}`;
}

/** True when a session id is an incarnation this task may still own. */
export function isTaskSessionIncarnation(taskId: string, sessionId: string): boolean {
  return sessionId === `kbn-${taskId}` || new RegExp(`^kbn-${taskId}-r[1-9][0-9]*$`).test(sessionId);
}
