import { canonicalDigest } from './execution-contract.js';
export function matchesPersistedEnvironmentCondition(task, block, condition) {
    try {
        const reason = block.payload['reason'];
        const epoch = block.payload['blockEpoch'];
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
    }
    catch {
        return false;
    }
}
