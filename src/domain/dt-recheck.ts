import type { BoardState, Task } from './types.js';
import { deliveryAnchorsForTask } from './runtime-execution.js';

/** Resolve only the completed delivery directly reviewed by this DT task. */
export function resolveDtDeliveryTask(state: BoardState, reviewer: Task): Task | null {
  if (reviewer.assignee !== 'dt' || reviewer.mode !== 'review-impl' || !reviewer.parents.length
    || new Set(reviewer.parents).size !== reviewer.parents.length) return null;
  const parents = reviewer.parents.map(id => state.tasks.get(id));
  if (parents.some(parent => !parent || parent.chainId !== reviewer.chainId)) return null;
  const deliveries = parents.filter((parent): parent is Task =>
    !!parent && parent.assignee === 'd' && parent.mode === 'execute');
  return deliveries.length === 1 && deliveries[0]!.status === 'done' ? deliveries[0]! : null;
}

/** DT reviews every repository anchored by its completed delivery. The session
 *  cwd remains the chain workspace; these paths are the protected review roots. */
export function resolveDtReviewRepoRoots(
  state: BoardState,
  reviewer: Task,
  fallback: string | readonly string[],
): readonly string[] {
  const delivery = resolveDtDeliveryTask(state, reviewer);
  const anchored = delivery
    ? deliveryAnchorsForTask(state.runtime, delivery.id)
      .flatMap(anchor => [anchor.worktreeDir.trim(), anchor.repoDir.trim()])
      .filter(Boolean)
    : [];
  if (anchored.length) return [...new Set(anchored)];
  return typeof fallback === 'string' ? [fallback] : fallback;
}
