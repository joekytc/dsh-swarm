import type { KanbanService } from '../domain/kanban-service.js';
import type { Actor } from '../domain/permissions.js';

export interface WaiverAgents {
  get(id: string): { cancel(reason: string): void | Promise<void> } | undefined;
}

/** Cancel only the tasks closed by the committed waiver, after its atomic service batch. */
export async function waiveReviewAndCancel(
  service: KanbanService,
  reviewTaskId: string,
  targetTaskId: string,
  reason: string,
  actor: Actor,
  agents?: WaiverAgents,
) {
  const event = await service.waiveReview(reviewTaskId, targetTaskId, reason, actor);
  const ids = [event.payload['reworkTaskId'], event.payload['followupReviewTaskId']]
    .filter((id): id is string => typeof id === 'string');
  const results = await Promise.all(ids.map(async (taskId) => {
    const sessionId = 'kbn-' + taskId;
    try {
      await agents?.get(sessionId)?.cancel('waived-rework-closed');
      return null;
    } catch {
      return { taskId, sessionId, code: 'cancel-failed' as const };
    }
  }));
  const cancellationFailures = results.filter(result => result !== null);
  return {
    ...event,
    committed: true,
    cancellationFailures,
    ...(cancellationFailures.length ? {
      warning: 'Review waiver committed. Failed sessions may still be running; manually stop the sessions listed in cancellationFailures.',
    } : {}),
  };
}
