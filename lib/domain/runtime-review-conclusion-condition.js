import { canonicalDigest } from './execution-contract.js';
const CONDITION_KEYS = 'binding,checkedAt,kind';
const BINDING_KEYS = 'blockSeq,reasonDigest';
/** The blocker a review conclusion raises when it asks for a controlled method revision. */
export const METHOD_REVISION_BLOCK_REASON = /^contract-v2 method-revision-required:/;
/**
 * Legacy completion failures that were misclassified as a review-conclusion
 * blocker. Only this exact text is recoverable through the void-review path;
 * near matches and new completion failures stay fail-closed.
 */
export const LEGACY_REVIEW_CONCLUSION_BLOCK_REASON = 'contract-v2 active references or GREEN evidence changed before completed';
export function isReviewConclusionVoidBlockReason(reason) {
    return METHOD_REVISION_BLOCK_REASON.test(reason) || reason === LEGACY_REVIEW_CONCLUSION_BLOCK_REASON;
}
/** A signed machine code is authoritative even when a newer producer writes a
 *  non-legacy reason string. The runtime control still re-reads and validates
 *  the persisted review conclusion before it grants this release. */
function hasSignedMethodRevisionCode(block) {
    const fact = block.payload['failureFact'];
    return !!fact && typeof fact === 'object' && !Array.isArray(fact)
        && fact['code'] === 'method-revision-required';
}
export function isTerminalReviewKind(kind) {
    return kind === 'review/passed' || kind === 'review/failed'
        || kind === 'review/gave-up' || kind === 'review/waived';
}
/**
 * Validate the persisted facts of a void review-conclusion condition.
 *
 * A method-revision blocker only holds the reviewer card while its recorded
 * conclusion still satisfies the current acceptance rules. The binding names
 * the exact block epoch the void conclusion belongs to, so a later
 * disposition cannot claim the resolution for different facts.
 */
export function matchesPersistedReviewConclusionCondition(task, block, condition) {
    try {
        if (!condition || typeof condition !== 'object'
            || Object.keys(condition).sort().join(',') !== CONDITION_KEYS
            || condition.kind !== 'runtime-review-conclusion-void'
            || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0)
            return false;
        const binding = condition.binding;
        if (!binding || typeof binding !== 'object'
            || Object.keys(binding).sort().join(',') !== BINDING_KEYS.split(',').sort().join(',')
            || !Number.isSafeInteger(binding['blockSeq']) || binding['blockSeq'] !== block.seq
            || typeof binding['reasonDigest'] !== 'string' || !/^[a-f0-9]{64}$/.test(String(binding['reasonDigest'])))
            return false;
        const reason = block.payload['reason'];
        if (block.kind !== 'task/blocked' || block.author !== 'system'
            || block.taskId !== task.id || block.chainId !== task.chainId
            || task.status !== 'blocked' || task.chainId !== block.chainId)
            return false;
        if (typeof reason !== 'string'
            || (!isReviewConclusionVoidBlockReason(reason) && !hasSignedMethodRevisionCode(block))
            || canonicalDigest(reason) !== binding['reasonDigest'])
            return false;
        return true;
    }
    catch {
        return false;
    }
}
export function currentReviewEvents(events, chainId, taskId) {
    const invalidated = new Set();
    let provisional = [];
    let blockedReviews = [];
    let terminal = false;
    let block;
    for (const event of events) {
        if (event.chainId !== chainId || event.taskId !== taskId)
            continue;
        if (event.kind === 'contract/review-recorded')
            provisional.push(event);
        if (event.kind === 'task/completed' || isTerminalReviewKind(event.kind))
            terminal = true;
        if (event.kind === 'task/blocked') {
            block = event;
            blockedReviews = [...provisional];
        }
        if (event.kind !== 'task/unblocked' || event.author !== 'system' || !block || terminal)
            continue;
        const receipt = event.payload['runtimeDisposition'];
        if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt))
            continue;
        const value = receipt;
        const epoch = block.payload['blockEpoch'];
        if (!epoch || typeof epoch !== 'object' || Array.isArray(epoch))
            continue;
        const blockEpochId = epoch['id'];
        const target = value['target'];
        if (!target || typeof target !== 'object' || Array.isArray(target))
            continue;
        const bound = target;
        const condition = value['condition'];
        if (typeof blockEpochId !== 'string' || !blockEpochId
            || value['taskId'] !== taskId || value['blockEpochId'] !== blockEpochId
            || value['expectedBlockEpochId'] !== blockEpochId || event.payload['blockEpochId'] !== blockEpochId
            || value['disposition'] !== 'continue' || bound['kind'] !== 'task'
            || bound['taskId'] !== taskId || bound['chainId'] !== chainId
            || value['blockedSeq'] !== block.seq || event.payload['blockedSeq'] !== block.seq
            || !matchesPersistedReviewConclusionCondition({ id: taskId, chainId, status: 'blocked' }, block, condition))
            continue;
        try {
            if (typeof value['requestId'] !== 'string' || !value['requestId']
                || typeof value['peerId'] !== 'string' || !value['peerId']
                || typeof value['ownerSessionId'] !== 'string' || !value['ownerSessionId']
                || value['controlRef'] !== `blocked-disposition:${value['requestId']}`
                || typeof value['reason'] !== 'string' || event.payload['reason'] !== value['reason']
                || value['reasonDigest'] !== canonicalDigest(value['reason'])
                || value['actionDigest'] !== canonicalDigest({ requestId: value['requestId'], target,
                    blockEpochId, disposition: value['disposition'], reason: value['reason'], peerId: value['peerId'] })
                || value['quiescenceDigest'] !== canonicalDigest(value['quiescence']))
                continue;
        }
        catch {
            continue;
        }
        if (provisional.length === 0 || provisional.length !== blockedReviews.length
            || provisional.some((candidate, index) => candidate !== blockedReviews[index]))
            continue;
        const review = provisional[0].payload['review'];
        if (!review || typeof review !== 'object' || Array.isArray(review)
            || review['reviewTaskId'] !== taskId
            || review['reasonKind'] !== 'method-revision')
            continue;
        try {
            const digest = canonicalDigest(review);
            if (provisional.some(candidate => canonicalDigest(candidate.payload['review']) !== digest))
                continue;
        }
        catch {
            continue;
        }
        for (const candidate of provisional)
            invalidated.add(candidate);
        provisional = [];
    }
    return events.filter(event => !invalidated.has(event));
}
