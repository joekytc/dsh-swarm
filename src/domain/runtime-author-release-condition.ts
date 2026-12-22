import { canonicalDigest } from './execution-contract.js';
import { classifyRecoveryFact } from './block-recovery.js';
import type {
  RuntimeAuthorDispositionCondition, RuntimeBudgetWindowCondition,
} from './runtime-execution.js';
import type { KanbanEvent, Task } from './types.js';

const CONDITION_KEYS = 'binding,checkedAt,kind';
const BINDING_KEYS = 'blockSeq,reasonDigest';

function bindingMatches(block: KanbanEvent, condition: { binding: unknown }): boolean {
  const binding = condition.binding as unknown as Record<string, unknown>;
  if (!binding || typeof binding !== 'object'
    || Object.keys(binding).sort().join(',') !== BINDING_KEYS.split(',').sort().join(',')
    || !Number.isSafeInteger(binding['blockSeq']) || binding['blockSeq'] !== block.seq
    || typeof binding['reasonDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['reasonDigest']))) return false;
  const reason = block.payload['reason'];
  return typeof reason === 'string' && canonicalDigest(reason) === binding['reasonDigest'];
}

function blockMatches(task: Task, block: KanbanEvent): boolean {
  return block.kind === 'task/blocked'
    && block.taskId === task.id && block.chainId === task.chainId
    && task.status === 'blocked' && task.chainId === block.chainId;
}

/** The signed code is authoritative whenever the persisted block carries one. */
function blockRecoveryKind(block: KanbanEvent): ReturnType<typeof classifyRecoveryFact> {
  const fact = block.payload['failureFact'];
  const code = fact && typeof fact === 'object' && !Array.isArray(fact)
    ? (fact as Record<string, unknown>)['code'] : undefined;
  return classifyRecoveryFact(
    typeof code === 'string' ? code : '',
    String(block.payload['reason'] ?? ''),
    block.author,
  );
}

/**
 * Validate the persisted facts of an agent-authored release condition.
 *
 * The block carries no system fact, so the proof is the block itself plus the
 * human disposition that asks for the release. The binding keeps the release
 * bound to the exact block epoch it answered.
 */
export function matchesPersistedAuthorDispositionCondition(
  task: Task,
  block: KanbanEvent,
  condition: RuntimeAuthorDispositionCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
      || condition.kind !== 'runtime-author-disposition-release'
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    if (!blockMatches(task, block)) return false;
    if (blockRecoveryKind(block) !== 'runtime-author-disposition-release') return false;
    return bindingMatches(block, condition);
  } catch {
    return false;
  }
}

/**
 * Validate the persisted facts of a budget-window release condition.
 *
 * The block is an exhausted retry or gate budget. Renewing that window is a
 * human decision, and the release opens the next finite window; the quality
 * budget and the completion gate stay untouched.
 */
export function matchesPersistedBudgetWindowCondition(
  task: Task,
  block: KanbanEvent,
  condition: RuntimeBudgetWindowCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
      || condition.kind !== 'runtime-budget-window-release'
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    if (!blockMatches(task, block)) return false;
    if (blockRecoveryKind(block) !== 'runtime-budget-window-release') return false;
    return bindingMatches(block, condition);
  } catch {
    return false;
  }
}
