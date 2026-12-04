import { canonicalDigest } from './execution-contract.js';
import type { RuntimeEnvironmentContinuationCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';

export function matchesPersistedEnvironmentCondition(
  task: Task,
  block: KanbanEvent,
  condition: RuntimeEnvironmentContinuationCondition,
): boolean {
  try {
    const reason = block.payload['reason'];
    const epoch = block.payload['blockEpoch'] as Record<string, unknown> | undefined;
    return condition.kind === 'runtime-environment-continue-requested'
      && Object.keys(condition).sort().join(',') === 'binding,checkedAt,kind'
      && Object.keys(condition.binding).sort().join(',') === 'blockSeq,identity,reasonDigest'
      && Number.isSafeInteger(condition.checkedAt) && condition.checkedAt > 0
      && block.kind === 'task/blocked' && block.author === 'system'
      && block.taskId === task.id && block.chainId === task.chainId && task.status === 'blocked'
      && typeof reason === 'string' && /^(runner-interrupted|model-unavailable):/.test(reason)
      && condition.binding.blockSeq === block.seq
      && condition.binding.reasonDigest === canonicalDigest(reason)
      && !!epoch && canonicalDigest(epoch['identity']) === canonicalDigest(condition.binding.identity);
  } catch {
    return false;
  }
}
