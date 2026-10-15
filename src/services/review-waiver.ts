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
  await Promise.all(ids.map(id => agents?.get('kbn-' + id)?.cancel('waived-rework-closed')));
  return event;
}
