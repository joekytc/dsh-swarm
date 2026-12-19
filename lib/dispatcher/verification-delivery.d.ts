import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, Task } from '../domain/types.js';
/** The audit marker of one delivered verification result. */
export declare const VERIFICATION_DELIVERY_MARKER = "[verification-delivered]";
export interface VerificationDelivery {
    taskId: string;
    chainId: string;
    sessionId: string;
    attemptId: string;
    itemIds: string[];
    runIds: string[];
    assessmentIds: string[];
}
/**
 * Decide whether a finished verification still has to reach its card.
 *
 * The executor never completes a card: it records evidence and returns it to
 * the card that asked for it. When the card's turn ended before the result
 * arrived, nobody is left to read that result, so the delivery has to be
 * repeated — but only to a live session, and only once per result.
 */
export declare function verificationDeliveryDue(state: BoardState, task: Task): VerificationDelivery | null;
/** Deliver one finished verification to the live session of its card. */
export declare function deliverVerificationResult(input: {
    kanban: KanbanService;
    agents: unknown;
    delivery: VerificationDelivery;
    log?: (message: string) => void;
}): Promise<boolean>;
