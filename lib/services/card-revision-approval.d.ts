import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { createRevisionApproval } from './revision-approval.js';
/** Scheduling a dialog is never an approval. Only the Host supplies the answer. */
export declare function queueCardRevision(service: KanbanService, taskId: string, candidateId: string, agent?: unknown): boolean;
export declare function wireCardRevisionApproval(ctx: Context, service: KanbanService, review: ReturnType<typeof createRevisionApproval>): void;
