import { canonicalDigest } from './execution-contract.js';
import type { RuntimeReviewConclusionVoidCondition } from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';

const CONDITION_KEYS = 'binding,checkedAt,kind';
const BINDING_KEYS = 'blockSeq,reasonDigest';

/** The blocker a review conclusion raises when it asks for a controlled method revision. */
export const METHOD_REVISION_BLOCK_REASON = /^contract-v2 method-revision-required:/;

/**
 * Validate the persisted facts of a void review-conclusion condition.
 *
 * A method-revision blocker only holds the reviewer card while its recorded
 * conclusion still satisfies the current acceptance rules. The binding names
 * the exact block epoch the void conclusion belongs to, so a later
 * disposition cannot claim the resolution for different facts.
 */
export function matchesPersistedReviewConclusionCondition(
  task: Task,
  block: KanbanEvent,
  condition: RuntimeReviewConclusionVoidCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
      || condition.kind !== 'runtime-review-conclusion-void'
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    const binding = condition.binding as unknown as Record<string, unknown>;
    if (!binding || typeof binding !== 'object'
      || Object.keys(binding).sort().join(',') !== BINDING_KEYS.split(',').sort().join(',')
      || !Number.isSafeInteger(binding['blockSeq']) || binding['blockSeq'] !== block.seq
      || typeof binding['reasonDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['reasonDigest']))) return false;
    const reason = block.payload['reason'];
    if (block.kind !== 'task/blocked' || block.author !== 'system'
      || block.taskId !== task.id || block.chainId !== task.chainId
      || task.status !== 'blocked' || task.chainId !== block.chainId) return false;
    if (typeof reason !== 'string' || !METHOD_REVISION_BLOCK_REASON.test(reason)
      || canonicalDigest(reason) !== binding['reasonDigest']) return false;
    return true;
  } catch {
    return false;
  }
}
