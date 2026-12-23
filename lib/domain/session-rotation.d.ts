import type { Task } from './types.js';
/** The deterministic session id of the next human-confirmed rotation. */
export declare function nextRotatedSessionId(task: Pick<Task, 'id' | 'sessionId' | 'sessionRotations'>): string;
/** True when a session id is an incarnation this task may still own. */
export declare function isTaskSessionIncarnation(taskId: string, sessionId: string): boolean;
