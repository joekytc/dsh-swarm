import type { Task } from './types.js';
/**
 * Mira addresses a DSH session as `dsh:<sessionId>` in its own key space.
 * Strip that host-only prefix for identity comparisons/lookups; persisted
 * session ids and DSH host ids stay without it.
 */
export declare function hostSessionId(sessionId: string | null | undefined): string | null;
/** The deterministic session id of the next human-confirmed rotation. */
export declare function nextRotatedSessionId(task: Pick<Task, 'id' | 'sessionId' | 'sessionRotations'>): string;
/** True when a session id is an incarnation this task may still own. */
export declare function isTaskSessionIncarnation(taskId: string, sessionId: string): boolean;
/**
 * Resolve the owning task id from a task role session id.
 *
 * A role session is `kbn-<taskId>` or a rotated incarnation
 * `kbn-<taskId>-r<N>`; both name the same card. Orchestration sessions
 * (`kbn-v-<chainId>`) and unrelated ids return null.
 */
export declare function taskIdFromRoleSessionId(sessionId: string | null | undefined): string | null;
