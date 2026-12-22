import type { KanbanService } from '../domain/kanban-service.js';
import type { Actor } from '../domain/permissions.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
export interface WaiverAgents {
    get(id: string): {
        cancel(reason: string): void | Promise<void>;
    } | undefined;
}
/** Cancel only the tasks closed by the committed waiver, after its atomic service batch. */
export declare function waiveReviewAndCancel(service: KanbanService, reviewTaskId: string, targetTaskId: string, reason: string, actor: Actor, agents?: WaiverAgents, host?: RuntimeQuiescenceHost): Promise<{
    warning?: string | undefined;
    committed: boolean;
    cancellationFailures: {
        taskId: string;
        sessionId: string;
        code: "cancel-failed";
    }[];
    seq: number;
    chainId: string;
    taskId: string | null;
    kind: import("../domain/types.js").EventKind;
    payload: Record<string, unknown>;
    author: string;
    at: number;
}>;
