import { canonicalDigest } from './execution-contract.js';
import type { RuntimeChecklistRecheckCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';

const CONDITION_KEYS = 'binding,checkedAt,kind';
const BINDING_KEYS = 'blockSeq,handoffDigest,reasonDigest';

/**
 * Validate the persisted facts of a checklist-recheck condition.
 *
 * A correctable-exhausted blocker carries no external probe: the only proof
 * that the condition was resolved is that the same completion preflight now
 * passes. The binding records which preflight ran and on which delivery, so a
 * later disposition cannot claim a resolution for different facts.
 */
export function matchesPersistedChecklistCondition(
  state: BoardState,
  task: Task,
  block: KanbanEvent,
  condition: RuntimeChecklistRecheckCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
      || condition.kind !== 'runtime-checklist-recheck-resolved'
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    const binding = condition.binding as unknown as Record<string, unknown>;
    if (!binding || typeof binding !== 'object'
      || Object.keys(binding).sort().join(',') !== BINDING_KEYS.split(',').sort().join(',')
      || !Number.isSafeInteger(binding['blockSeq']) || binding['blockSeq'] !== block.seq
      || typeof binding['reasonDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['reasonDigest']))
      || typeof binding['handoffDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['handoffDigest']))) return false;
    const reason = block.payload['reason'];
    if (block.kind !== 'task/blocked' || block.author !== 'system'
      || block.taskId !== task.id || block.chainId !== task.chainId
      || task.status !== 'blocked' || task.chainId !== block.chainId) return false;
    if (typeof reason !== 'string' || !reason.trim()
      || canonicalDigest(reason) !== binding['reasonDigest']) return false;
    // The preflight that blocked the card must be the one that now passes. A
    // blocked card has no completed handoff, so the rejected delivery is kept
    // on the block event itself.
    const rejected = block.payload['rejectedHandoff'];
    const recovered = [...state.events].reverse().find(value => value.taskId === task.id
      && value.kind === 'task/blocked-completion-input')?.payload?.['handoff'];
    const handoff = rejected && typeof rejected === 'object' ? rejected
      : recovered && typeof recovered === 'object' ? recovered
        : state.handoffs.get(task.id);
    if (!handoff || canonicalDigest(handoff) !== binding['handoffDigest']) return false;
    return true;
  } catch {
    return false;
  }
}
