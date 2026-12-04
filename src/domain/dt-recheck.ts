import type { BoardState, Task } from './types.js';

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
