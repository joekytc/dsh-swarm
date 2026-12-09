import { canonicalDigest } from './execution-contract.js';
import { runtimeAttemptKey, runtimeTargetKey, validateRuntimeIdentity } from './runtime-execution.js';
import type { RuntimeStaleReclaimCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';

/** Validate a stale-reclaim disposition proof from persisted facts only. */
export function matchesPersistedStaleReclaimCondition(
  state: BoardState,
  task: Task,
  block: KanbanEvent,
  condition: RuntimeStaleReclaimCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== 'binding,checkedAt,kind'
      || condition.kind !== 'runtime-stale-reclaimed'
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    const binding = condition.binding;
    if (!binding || typeof binding !== 'object'
      || Object.keys(binding).sort().join(',') !== 'blockSeq,identity,reasonDigest'
      || !Number.isSafeInteger(binding.blockSeq) || binding.blockSeq !== block.seq
      || typeof binding.reasonDigest !== 'string' || !/^[a-f0-9]{64}$/.test(binding.reasonDigest)) return false;
    const reason = block.payload['reason'];
    if (typeof reason !== 'string' || !reason.startsWith('stale-reclaim:')
      || canonicalDigest(reason) !== binding.reasonDigest) return false;
    const identity = validateRuntimeIdentity(binding.identity);
    if (identity.target.kind !== 'task' || identity.target.chainId !== task.chainId
      || identity.target.taskId !== task.id || task.status !== 'blocked') return false;
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
      || current.interruptionId || !attempt || attempt.status !== 'settled') return false;
    const blockEpoch = block.payload['blockEpoch'];
    if (!blockEpoch || typeof blockEpoch !== 'object') return false;
    const epochIdentity = (blockEpoch as Record<string, unknown>)['identity'];
    return canonicalDigest(epochIdentity) === canonicalDigest(identity);
  } catch {
    return false;
  }
}
