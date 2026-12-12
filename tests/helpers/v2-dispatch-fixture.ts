import type { KanbanService } from '../../src/domain/kanban-service.js';
import type { RuntimeIdentity, RuntimeTarget } from '../../src/domain/runtime-execution.js';

/**
 * V2 dispatch fixture helper.
 *
 * A V2 chain is only dispatchable through a reserved runtime identity: the
 * runner refuses a V2 task dispatch without one. The reservation needs an
 * adopted + executing chain, a live round and a ready task, so downstream
 * tests build that state explicitly instead of bypassing the runner guard.
 */

/** Reserve a runtime attempt for an existing V2 task. */
export async function reserveV2TaskRuntime(service: KanbanService, taskId: string): Promise<RuntimeIdentity> {
  const task = service.snapshotSync().tasks.get(taskId);
  if (!task) throw new Error(`reserveV2TaskRuntime: unknown task ${taskId}`);
  return reserveV2RuntimeForTarget(service, { kind: 'task', chainId: task.chainId, taskId });
}

/** Reserve a runtime attempt for an explicit target. */
export async function reserveV2RuntimeForTarget(service: KanbanService, target: RuntimeTarget): Promise<RuntimeIdentity> {
  const round = await service.openRuntimeRound(target);
  return service.reserveRuntimeAttempt(target, round.id);
}

/** Approve a fixture spec card so the chain reaches the executing state. */
export async function approveFixtureSpecCard(
  service: KanbanService,
  chainId: string,
  options: { problem?: string; solution?: string } = {},
): Promise<string> {
  const card = await service.createSpecCard(chainId, {
    problem: options.problem ?? 'p',
    solution: options.solution ?? 's',
    user_stories: [],
    impl_decisions: [],
    testing: '',
    out_of_scope: '',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');
  return card.id;
}
