import type { KanbanService } from '../domain/kanban-service.js';
import type { Actor } from '../domain/permissions.js';
export interface WaiverAgents {
    get(id: string): {
        cancel(reason: string): void | Promise<void>;
    } | undefined;
}
/** Cancel only the tasks closed by the committed waiver, after its atomic service batch. */
export declare function waiveReviewAndCancel(service: KanbanService, reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor, agents?: WaiverAgents): Promise<import("../domain/types.js").KanbanEvent>;
