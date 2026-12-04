import { canonicalDigest } from './execution-contract.js';
import { runtimeAttemptKey, runtimeTargetKey, validateRuntimeIdentity } from './runtime-execution.js';
import type { RuntimeOcrCondition } from './runtime-execution.js';
import type { BoardState, KanbanEvent, Task } from './types.js';

/** Validate persisted facts without consulting the filesystem during replay. */
export function matchesPersistedOcrCondition(
  state: BoardState, task: Task, block: KanbanEvent, condition: RuntimeOcrCondition,
): boolean {
  try {
    if (!condition || typeof condition !== 'object'
      || Object.keys(condition).sort().join(',') !== 'binPath,binding,checkedAt,kind,version'
      || condition.kind !== 'ocr-preflight-available'
      || typeof condition.version !== 'string' || !condition.version.trim()
      || typeof condition.binPath !== 'string' || !condition.binPath.trim()
      || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
    const binding = condition.binding;
    if (!binding || typeof binding !== 'object'
      || Object.keys(binding).sort().join(',') !== 'blockedSeq,cwd,endedSeq,factsDigest,identity'
      || typeof binding.cwd !== 'string' || !binding.cwd.trim()
      || typeof binding.factsDigest !== 'string' || !/^[a-f0-9]{64}$/.test(binding.factsDigest)
      || !Number.isSafeInteger(binding.endedSeq) || !Number.isSafeInteger(binding.blockedSeq)
      || binding.blockedSeq !== block.seq || binding.endedSeq + 1 !== block.seq) return false;
    const identity = validateRuntimeIdentity(binding.identity);
    if (identity.target.kind !== 'task' || identity.target.chainId !== task.chainId || identity.target.taskId !== task.id
      || task.status !== 'blocked' || task.assignee !== 'dt' || task.mode !== 'review-impl') return false;
    const chain = state.chains.get(task.chainId);
    const ended = state.events.find(event => event.seq === binding.endedSeq);
    const failure = ended?.payload['failure'] as Record<string, unknown> | undefined;
    const blocker = failure?.['blocker'] as Record<string, unknown> | undefined;
    if (!chain || block.kind !== 'task/blocked' || block.author !== 'system'
      || block.taskId !== task.id || block.chainId !== task.chainId
      || ended?.kind !== 'runtime/attempt-ended' || ended.author !== 'system'
      || ended.taskId !== task.id || ended.chainId !== task.chainId
      || ended.payload['outcome'] !== 'failure'
      || canonicalDigest(ended.payload['identity']) !== canonicalDigest(identity)
      || failure?.['code'] !== 'real-blocker' || failure['category'] !== 'environment-unavailable'
      || blocker?.['kind'] !== 'ocr-preflight-unavailable' || blocker['cwd'] !== binding.cwd) return false;
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
    const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
      || !attempt || attempt.status !== 'settled' || attempt.outcome !== 'failure') return false;
    const parent = (task.parents ?? []).map(id => state.tasks.get(id))
      .find(item => item?.assignee === 'd' && item.mode === 'execute');
    const card = chain.specCardId ? state.specCards.get(chain.specCardId) : null;
    return canonicalDigest({ task, chain, parent: parent ?? null, card: card ?? null, ended, block, current, attempt, cwd: binding.cwd })
      === binding.factsDigest;
  } catch {
    return false;
  }
}
