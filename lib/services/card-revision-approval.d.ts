import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { createRevisionApproval } from './revision-approval.js';
/** Scheduling a dialog is never an approval. Only the Host supplies the answer. */
export declare function queueCardRevision(service: KanbanService, taskId: string, candidateId: string, agent?: unknown): boolean;
/**
 * Await the presented dialog. Resolves once the human answered, declined,
 * cancelled or the dialog timed out; false when it could not be presented.
 * Used by the D revision tool so its requesting turn stays active while Ask Me
 * is on screen (Mira drops out-of-turn questions and clears them on turn end).
 */
export declare function queueCardRevisionAnswer(service: KanbanService, taskId: string, candidateId: string, agent?: unknown): Promise<boolean>;
export declare function wireCardRevisionApproval(ctx: Context, service: KanbanService, review: ReturnType<typeof createRevisionApproval>): void;
