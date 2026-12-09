import type { Role, Task } from './types.js';
export type KanbanAction = 'create-task' | 'create-chain' | 'claim' | 'complete' | 'block' | 'unblock' | 'comment' | 'view' | 'heartbeat' | 'archive' | 'spec-approve' | 'spec-edit' | 'spec-attach' | 'wiki-write' | 'wiki-read' | 'prefetch' | 'audit-confirm' | 'update-title' | 'bind-owner-session' | 'delete-chain' | 'create-rework-task' | 'reopen-chain' | 'waive-review' | 'request-acceptance' | 'draft-acceptance' | 'submit-acceptance';
export type Actor = Role | 'human' | 'system';
export declare function can(action: KanbanAction, actor: Actor, task: Task | null, opts?: {
    isOwnTask?: boolean;
    boundTaskId?: string;
}): boolean;
