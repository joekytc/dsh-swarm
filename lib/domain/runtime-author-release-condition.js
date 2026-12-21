import { canonicalDigest } from './execution-contract.js';
import { classifyBlockRecovery } from './block-recovery.js';
const CONDITION_KEYS = 'binding,checkedAt,kind';
const BINDING_KEYS = 'blockSeq,reasonDigest';
function bindingMatches(block, condition) {
    const binding = condition.binding;
    if (!binding || typeof binding !== 'object'
        || Object.keys(binding).sort().join(',') !== BINDING_KEYS.split(',').sort().join(',')
        || !Number.isSafeInteger(binding['blockSeq']) || binding['blockSeq'] !== block.seq
        || typeof binding['reasonDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['reasonDigest'])))
        return false;
    const reason = block.payload['reason'];
    return typeof reason === 'string' && canonicalDigest(reason) === binding['reasonDigest'];
}
function blockMatches(task, block) {
    return block.kind === 'task/blocked'
        && block.taskId === task.id && block.chainId === task.chainId
        && task.status === 'blocked' && task.chainId === block.chainId;
}
/**
 * Validate the persisted facts of an agent-authored release condition.
 *
 * The block carries no system fact, so the proof is the block itself plus the
 * human disposition that asks for the release. The binding keeps the release
 * bound to the exact block epoch it answered.
 */
export function matchesPersistedAuthorDispositionCondition(task, block, condition) {
    try {
        if (!condition || typeof condition !== 'object'
            || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
            || condition.kind !== 'runtime-author-disposition-release'
            || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0)
            return false;
        if (!blockMatches(task, block))
            return false;
        if (classifyBlockRecovery(String(block.payload['reason'] ?? ''), block.author) !== 'runtime-author-disposition-release')
            return false;
        return bindingMatches(block, condition);
    }
    catch {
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
export function matchesPersistedBudgetWindowCondition(task, block, condition) {
    try {
        if (!condition || typeof condition !== 'object'
            || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
            || condition.kind !== 'runtime-budget-window-release'
            || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0)
            return false;
        if (!blockMatches(task, block))
            return false;
        if (classifyBlockRecovery(String(block.payload['reason'] ?? ''), block.author) !== 'runtime-budget-window-release')
            return false;
        return bindingMatches(block, condition);
    }
    catch {
        return false;
    }
}
