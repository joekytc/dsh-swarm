import type { KanbanService } from '../domain/kanban-service.js';
import type { Actor } from '../domain/permissions.js';
import { runtimeControlFor } from './runtime-control.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';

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
  host?: RuntimeQuiescenceHost,
) {
  // The waiver is committed by the runtime control service: when the phase
  // still carries the rework-limit gate of the waived lineage, the release
  // needs the Host quiescence proof and opens the fresh round atomically.
  const event = await runtimeControlFor(service).waiveReviewWithGateRelease(
    { reviewTaskId, targetTaskId, reason, actor }, host,
  );
  const ids = [event.payload['reworkTaskId'], event.payload['followupReviewTaskId']]
    .filter((id): id is string => typeof id === 'string');
  const results = await Promise.all(ids.map(async (taskId) => {
    const sessionId = service.snapshotSync().tasks.get(taskId)?.sessionId ?? 'kbn-' + taskId;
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
