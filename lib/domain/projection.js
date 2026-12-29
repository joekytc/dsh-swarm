import { applyContractEvent, emptyContractIndex } from './contract-projection.js';
import { canonicalDigest } from './execution-contract.js';
import { transitionChain, transitionSpecCard, transitionTask } from './state-machine.js';
import { tddPlanSha256 } from './tdd-plan-fingerprint.js';
import { isV2AcceptanceBinding, isV2ExecutionContract } from './execution-contract-version.js';
import { applyRuntimeEvent } from './runtime-projection.js';
import { deliveryAnchorsForTask, deliveryAnchorSetIssue, emptyRuntimeIndex, isRuntimeEventKind, runtimeAttemptKey, runtimeBlockedDispositionActionDigest, runtimeBlockedDispositionQuiescenceDigest, runtimeGreenWindowForRun, runtimeTargetKey, validateRuntimeIdentity, } from './runtime-execution.js';
import { applyAcceptanceEvent } from './acceptance-projection.js';
import { matchesPersistedOcrCondition } from './runtime-ocr-condition.js';
import { matchesPersistedStaleReclaimCondition } from './runtime-stale-condition.js';
import { matchesPersistedEnvironmentCondition } from './runtime-environment-condition.js';
import { matchesPersistedChecklistCondition } from './runtime-checklist-condition.js';
import { isTerminalReviewKind, matchesPersistedReviewConclusionCondition } from './runtime-review-conclusion-condition.js';
import { matchesPersistedAuthorDispositionCondition, matchesPersistedBudgetWindowCondition, } from './runtime-author-release-condition.js';
import { resolveApprovedRepoBindings } from './contract-policy.js';
import { nextRotatedSessionId } from './session-rotation.js';
function empty() {
    return {
        chains: new Map(), tasks: new Map(), specCards: new Map(), handoffs: new Map(),
        auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events: [],
        acceptances: {
            candidates: new Map(), drafts: new Map(), acceptances: new Map(), batches: new Map(),
        },
    };
}
function isTddPlanEnvelope(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const plan = value;
    return plan['version'] === 1 && (plan['mode'] === 'tdd' || plan['mode'] === 'unavailable');
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function assertPublicationEnvelope(state, ev, contractEvent) {
    if (contractEvent.type === 'contract/publication-checkpoint') {
        const publication = contractEvent.publication;
        for (const prior of state.events) {
            if (prior.kind !== 'contract/publication-checkpoint')
                continue;
            const priorPublication = isRecord(prior.payload) ? prior.payload['publication'] : null;
            if (!isRecord(priorPublication) || priorPublication['requestId'] !== publication.requestId)
                continue;
            if (prior.chainId !== ev.chainId || prior.taskId !== ev.taskId) {
                throw new Error('projection: publication requestId is already bound to another chain or task');
            }
        }
        if (ev.taskId !== publication.taskId)
            throw new Error('projection: publication checkpoint taskId mismatch');
        const task = state.tasks.get(publication.taskId);
        if (!task || task.chainId !== ev.chainId)
            throw new Error('projection: publication checkpoint task belongs to a different chain');
        return;
    }
    if (contractEvent.type !== 'contract/publication-recorded')
        return;
    const publication = contractEvent.publication;
    if (ev.taskId !== publication.taskId)
        throw new Error('projection: publication event taskId mismatch');
    const task = state.tasks.get(publication.taskId);
    if (!task || task.chainId !== ev.chainId)
        throw new Error('projection: publication task belongs to a different chain');
    const verifiedByRequest = new Map();
    for (const prior of state.events) {
        if (prior.kind !== 'contract/publication-checkpoint' || !isRecord(prior.payload))
            continue;
        const pending = prior.payload['publication'];
        if (!isRecord(pending) || pending['step'] !== 'verified')
            continue;
        if (pending['taskId'] !== publication.taskId || pending['phase'] !== publication.phase
            || pending['pagePath'] !== publication.pagePath || pending['contentDigest'] !== publication.contentDigest
            || canonicalDigest(pending['sourceRefs']) !== canonicalDigest(publication.sourceRefs)
            || canonicalDigest(pending['result']) !== canonicalDigest(publication.result))
            continue;
        if (typeof pending['requestId'] !== 'string')
            throw new Error('projection: malformed publication checkpoint requestId');
        verifiedByRequest.set(pending['requestId'], { event: prior, publication: pending });
    }
    if (verifiedByRequest.size !== 1)
        throw new Error('projection: publication-recorded requires exactly one verified checkpoint');
    const match = verifiedByRequest.values().next().value;
    if (match.event.chainId !== ev.chainId || match.event.taskId !== ev.taskId
        || match.publication.taskId !== publication.taskId) {
        throw new Error('projection: publication checkpoint chain/task mismatch');
    }
}
function requireContractTask(state, chainId, taskId, subject) {
    if (typeof taskId !== 'string' || taskId.trim().length === 0) {
        throw new Error(`projection: missing ${subject} taskId`);
    }
    const task = state.tasks.get(taskId);
    if (!task)
        throw new Error(`projection: unknown contract ${subject} task ${taskId}`);
    if (task.chainId !== chainId) {
        throw new Error(`projection: ${subject} task belongs to a different chain: ${taskId}`);
    }
    return taskId;
}
function requireContractEnvelopeTask(ev, taskId, subject) {
    if (ev.taskId !== taskId)
        throw new Error(`projection: ${subject} event taskId mismatch`);
}
function requireMainSessionEnvelope(ev, kind) {
    if (ev.taskId !== null)
        throw new Error(`projection: ${kind} main-session event taskId must be null`);
}
function nestedValue(value, ...keys) {
    let current = value;
    for (const key of keys) {
        if (!isRecord(current))
            return undefined;
        current = current[key];
    }
    return current;
}
function requireRunSubjectTask(state, chainId, runId, subject) {
    const run = typeof runId === 'string' ? state.contracts?.runs.get(runId) : undefined;
    if (!run || run.chainId !== chainId) {
        throw new Error(`projection: ${subject} run is missing or belongs to a different chain`);
    }
    return requireContractTask(state, chainId, run.taskId, `${subject} run`);
}
function requireAmendmentContextTask(state, chainId, approval, subject) {
    const context = nestedValue(approval, 'context');
    if (!isRecord(context) || context['kind'] !== 'amendment')
        return;
    requireContractTask(state, chainId, context['taskId'], `${subject} approval context`);
}
function assertContractTaskBindings(state, ev, event) {
    switch (event.type) {
        case 'contract/plan-proposed': {
            const producer = requireContractTask(state, ev.chainId, event.producerTaskId, 'plan producer');
            requireContractEnvelopeTask(ev, producer, 'plan-proposed');
            break;
        }
        case 'contract/revision-requested': {
            const requester = requireContractTask(state, ev.chainId, event.taskId, 'revision requester');
            const candidateRequester = requireContractTask(state, ev.chainId, event.candidate.requestingTaskId, 'revision candidate requester');
            if (candidateRequester !== requester)
                throw new Error('projection: revision-requested payload taskId mismatch');
            requireContractEnvelopeTask(ev, requester, 'revision-requested');
            break;
        }
        case 'contract/run-requested': {
            const taskId = requireContractTask(state, ev.chainId, nestedValue(event.request, 'request', 'taskId'), 'run-requested subject');
            requireContractEnvelopeTask(ev, taskId, 'run-requested');
            break;
        }
        case 'contract/run-checkpoint': {
            const taskId = requireContractTask(state, ev.chainId, nestedValue(event.pending, 'request', 'request', 'taskId'), 'run-checkpoint subject');
            requireContractEnvelopeTask(ev, taskId, 'run-checkpoint');
            break;
        }
        case 'contract/run-recorded': {
            const taskId = requireContractTask(state, ev.chainId, event.run.taskId, 'run-recorded subject');
            requireContractEnvelopeTask(ev, taskId, 'run-recorded');
            break;
        }
        case 'contract/run-reconciled': {
            const taskId = requireContractTask(state, ev.chainId, event.run.taskId, 'run-reconciled subject');
            requireContractEnvelopeTask(ev, taskId, 'run-reconciled');
            if (event.reconciliation.runtimeIdentity.target.kind !== 'task'
                || event.reconciliation.runtimeIdentity.target.taskId !== taskId
                || event.reconciliation.runtimeIdentity.target.chainId !== ev.chainId) {
                throw new Error('projection: run-reconciled runtime identity task mismatch');
            }
            break;
        }
        case 'contract/technical-recovery-recorded': {
            const taskId = requireContractTask(state, ev.chainId, event.recovery.taskId, 'technical-recovery');
            requireContractEnvelopeTask(ev, taskId, 'technical-recovery');
            break;
        }
        case 'contract/recovery-checkpoint': {
            const taskId = requireContractTask(state, ev.chainId, event.checkpoint.taskId, 'recovery-checkpoint');
            requireContractEnvelopeTask(ev, taskId, 'recovery-checkpoint');
            break;
        }
        case 'contract/review-recorded': {
            const reviewer = requireContractTask(state, ev.chainId, event.review.reviewTaskId, 'reviewer');
            requireContractEnvelopeTask(ev, reviewer, 'review-recorded');
            requireContractTask(state, ev.chainId, event.review.target.taskId, 'review target');
            break;
        }
        case 'contract/run-assessed': {
            requireRunSubjectTask(state, ev.chainId, event.assessment.runId, 'run assessment subject');
            if (event.assessment.producer === 'agent-analysis') {
                const author = requireContractTask(state, ev.chainId, event.assessment.authorTaskId, 'run assessment author');
                requireContractEnvelopeTask(ev, author, 'run-assessed author');
            }
            else if (event.assessment.producer === 'system-adapter' && ev.taskId !== null) {
                throw new Error('projection: system run assessment must have a null event taskId');
            }
            break;
        }
        case 'contract/failure-ledger-recorded': {
            const entry = event.entry;
            if (entry.action === 'debit') {
                const taskId = requireRunSubjectTask(state, ev.chainId, entry.runId, 'failure debit subject');
                requireContractEnvelopeTask(ev, taskId, 'failure debit');
            }
            else if (entry.action === 'void') {
                const debit = typeof entry.debitId === 'string' ? state.contracts?.failureLedger.get(entry.debitId) : undefined;
                if (!debit || debit.action !== 'debit' || debit.chainId !== ev.chainId) {
                    throw new Error('projection: failure void subject debit is missing or belongs to a different chain');
                }
                const taskId = requireRunSubjectTask(state, ev.chainId, debit.runId, 'failure void subject');
                if (ev.taskId !== null && ev.taskId !== taskId)
                    throw new Error('projection: failure void event taskId mismatch');
            }
            break;
        }
        case 'contract/policy-approved':
            requireMainSessionEnvelope(ev, 'policy-approved');
            requireAmendmentContextTask(state, ev.chainId, event.approval, 'policy');
            break;
        case 'contract/policy-delta-approved':
            requireMainSessionEnvelope(ev, 'policy-delta-approved');
            break;
        case 'contract/revision-approved': {
            requireMainSessionEnvelope(ev, 'revision-approved');
            requireAmendmentContextTask(state, ev.chainId, event.approval, 'revision');
            const candidate = state.contracts?.revisionCandidates.get(event.candidateRef.id);
            if (candidate)
                requireContractTask(state, ev.chainId, candidate.requestingTaskId, 'revision candidate requester');
            break;
        }
        case 'contract/failure-correction-approved': {
            requireMainSessionEnvelope(ev, 'failure-correction-approved');
            for (const debitId of event.debitIds) {
                const debit = state.contracts?.failureLedger.get(debitId);
                if (!debit || debit.action !== 'debit' || debit.chainId !== ev.chainId) {
                    throw new Error('projection: failure correction debit is missing or belongs to a different chain');
                }
                requireRunSubjectTask(state, ev.chainId, debit.runId, 'failure correction subject');
            }
            break;
        }
    }
}
const RUNTIME_BLOCKED_DISPOSITION_RECEIPT_KEYS = [
    'requestId', 'taskId', 'expectedBlockEpochId', 'disposition', 'reason', 'target', 'blockEpochId',
    'previousIdentity', 'ownerSessionId', 'peerId', 'controlRef', 'actionDigest', 'quiescence',
    'blockedSeq', 'previousRoundId', 'roundId', 'reasonDigest', 'quiescenceDigest',
];
function requireNonEmptyText(value, label) {
    if (typeof value !== 'string' || !value.trim())
        throw new Error(`projection: blocked disposition ${label} is required`);
}
function requireTextList(value, label) {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())
        || new Set(value).size !== value.length) {
        throw new Error(`projection: blocked disposition ${label} is invalid`);
    }
}
function validateRevisionApprovalProof(state, event, task, proof) {
    const keys = 'approvalDigest,approvalId,candidateId,candidateRef,codeDigest,sourcePlanRef,sourcePolicyRef';
    if (!isRecord(proof) || Object.keys(proof).sort().join(',') !== keys) {
        throw new Error('projection: approved revision disposition proof has invalid fields');
    }
    for (const key of ['candidateRef', 'sourcePolicyRef', 'sourcePlanRef']) {
        const ref = proof[key];
        if (!isRecord(ref) || Object.keys(ref).sort().join(',') !== 'digest,id,revision'
            || typeof ref['id'] !== 'string' || !ref['id'].trim()
            || !Number.isSafeInteger(ref['revision']) || Number(ref['revision']) < 1
            || typeof ref['digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(ref['digest'])) {
            throw new Error('projection: approved revision disposition reference is invalid');
        }
    }
    requireNonEmptyText(proof['candidateId'], 'revision candidate id');
    requireNonEmptyText(proof['approvalId'], 'revision approval id');
    requireNonEmptyText(proof['approvalDigest'], 'revision approval digest');
    requireNonEmptyText(proof['codeDigest'], 'revision code digest');
    const candidateId = proof['candidateId'];
    const index = state.contracts;
    const request = index?.revisionRequests.get(candidateId);
    const binding = index?.revisionApprovals.get(candidateId);
    const approval = index?.approvals.get(proof['approvalId']);
    const active = index?.active.get(event.chainId);
    if (!request || request.chainId !== event.chainId || request.taskId !== task.id
        || request.candidate.requestingTaskId !== task.id
        || canonicalDigest(request.candidate.ref) !== canonicalDigest(proof['candidateRef'])
        || canonicalDigest(request.oldRefs.policyRef) !== canonicalDigest(proof['sourcePolicyRef'])
        || canonicalDigest(request.oldRefs.planRef) !== canonicalDigest(proof['sourcePlanRef'])
        || request.codeDigest !== proof['codeDigest']
        || !binding || binding.chainId !== event.chainId || binding.approvalId !== proof['approvalId']
        || canonicalDigest(binding.candidateRef) !== canonicalDigest(request.candidate.ref)
        || !approval || canonicalDigest(approval) !== proof['approvalDigest']
        || approval.source !== 'userQuestions' || approval.decision !== 'approved'
        || approval.candidateDigest !== request.candidate.ref.digest
        || approval.context.kind !== 'amendment' || approval.context.chainId !== event.chainId
        || approval.context.taskId !== task.id || approval.context.codeDigest !== request.codeDigest
        || canonicalDigest(approval.context.policyRef) !== canonicalDigest(request.oldRefs.policyRef)
        || canonicalDigest(approval.context.planRef) !== canonicalDigest(request.oldRefs.planRef)
        || index?.consumedApprovals.get(approval.id) !== canonicalDigest(approval)
        || !active || canonicalDigest(active.policyRef) !== canonicalDigest(binding.newPolicyRef)
        || canonicalDigest(active.planRef) !== canonicalDigest(binding.newPlanRef)) {
        throw new Error('projection: approved revision disposition is not bound to the consumed Ask Me receipt and active amendment');
    }
}
function validateBlockedDispositionReceipt(state, event, task, blockEvent) {
    const chain = state.chains.get(task.chainId);
    const policy = state.runtime.adoptedChains.get(task.chainId);
    const raw = event.payload['runtimeDisposition'];
    const optionalKeys = isRecord(raw)
        ? ['condition', 'revisionApproval'].filter(key => Object.hasOwn(raw, key)) : [];
    const keys = [...RUNTIME_BLOCKED_DISPOSITION_RECEIPT_KEYS, ...optionalKeys];
    if (!chain || policy?.blockedDispositionVersion !== 1 || event.author !== 'system'
        || optionalKeys.length > 1 || !isRecord(raw) || Object.keys(raw).sort().join(',') !== keys.sort().join(',')) {
        throw new Error('projection: epoch-bound V2 unblock requires a system disposition receipt');
    }
    const receipt = raw;
    requireNonEmptyText(receipt.requestId, 'requestId');
    requireNonEmptyText(receipt.taskId, 'taskId');
    requireNonEmptyText(receipt.expectedBlockEpochId, 'expectedBlockEpochId');
    requireNonEmptyText(receipt.blockEpochId, 'blockEpochId');
    requireNonEmptyText(receipt.ownerSessionId, 'ownerSessionId');
    requireNonEmptyText(receipt.peerId, 'peerId');
    requireNonEmptyText(receipt.controlRef, 'controlRef');
    requireNonEmptyText(receipt.roundId, 'roundId');
    if (receipt.disposition !== 'continue') {
        throw new Error('projection: this V2 unblock disposition requires additional verified condition evidence');
    }
    if (receipt.taskId !== task.id || event.taskId !== task.id || receipt.target.kind !== 'task'
        || receipt.target.chainId !== task.chainId || receipt.target.taskId !== task.id
        || receipt.ownerSessionId !== chain.ownerSessionId || receipt.controlRef !== `blocked-disposition:${receipt.requestId}`) {
        throw new Error('projection: blocked disposition target or owner binding mismatch');
    }
    const blockEpoch = isRecord(blockEvent.payload) && isRecord(blockEvent.payload['blockEpoch'])
        ? blockEvent.payload['blockEpoch'] : null;
    if (!blockEpoch || blockEvent.seq !== receipt.blockedSeq || blockEpoch['id'] !== receipt.blockEpochId
        || receipt.expectedBlockEpochId !== receipt.blockEpochId || event.payload['blockedSeq'] !== blockEvent.seq
        || event.payload['blockEpochId'] !== receipt.blockEpochId) {
        throw new Error('projection: blocked disposition does not match the current block epoch');
    }
    const previousIdentity = blockEpoch['identity'] === null ? null : validateRuntimeIdentity(blockEpoch['identity']);
    if ((receipt.previousIdentity === null) !== (previousIdentity === null)
        || (previousIdentity && (!receipt.previousIdentity
            || canonicalDigest(receipt.previousIdentity) !== canonicalDigest(previousIdentity)))) {
        throw new Error('projection: blocked disposition previous identity mismatch');
    }
    const reason = event.payload['reason'];
    if (typeof reason !== 'string' || reason.trim().length === 0 || reason !== receipt.reason
        || receipt.reasonDigest !== canonicalDigest(reason)) {
        throw new Error('projection: blocked disposition reason digest mismatch');
    }
    if (receipt.actionDigest !== runtimeBlockedDispositionActionDigest({
        requestId: receipt.requestId, target: receipt.target, blockEpochId: receipt.blockEpochId,
        disposition: receipt.disposition, reason, peerId: receipt.peerId,
        ...(receipt.revisionApproval ? { revisionApproval: receipt.revisionApproval } : {}),
    }))
        throw new Error('projection: blocked disposition action digest mismatch');
    if (receipt.quiescenceDigest !== runtimeBlockedDispositionQuiescenceDigest(receipt.quiescence)) {
        throw new Error('projection: blocked disposition quiescence digest mismatch');
    }
    if (receipt.quiescence?.kind === 'host-agent') {
        const evidence = receipt.quiescence.evidence;
        const evidenceKeys = isRecord(evidence) ? Object.keys(evidence).sort().join(',') : '';
        const isCurrentEvidence = evidenceKeys === 'agentId,drainedContinuableChildIds,inactiveOneShotDescendantIds,liveDescendantAgentIds,sessionId,terminalSessionIds';
        const isExtendedEvidence = evidenceKeys === 'agentId,agentPresence,drainedContinuableChildIds,inactiveOneShotDescendantIds,liveDescendantAgentIds,sessionId,stoppedJobIds,terminalSessionIds';
        if (!previousIdentity || !isRecord(evidence)
            || (!isCurrentEvidence && !isExtendedEvidence)
            || evidence.sessionId !== previousIdentity.sessionId || evidence.agentId !== previousIdentity.sessionId
            || (isExtendedEvidence && evidence.agentPresence !== 'present'
                && !((receipt.condition?.kind === 'runtime-environment-continue-requested'
                    || receipt.condition?.kind === 'runtime-checklist-recheck-resolved') && evidence.agentPresence === 'absent'
                    && Array.isArray(evidence.terminalSessionIds) && evidence.terminalSessionIds.length === 0
                    && Array.isArray(evidence.drainedContinuableChildIds) && evidence.drainedContinuableChildIds.length === 0))) {
            throw new Error('projection: blocked disposition Host evidence is not bound to the stopped Agent');
        }
        requireTextList(evidence.liveDescendantAgentIds, 'liveDescendantAgentIds');
        requireTextList(evidence.terminalSessionIds, 'terminalSessionIds');
        requireTextList(evidence.inactiveOneShotDescendantIds, 'inactiveOneShotDescendantIds');
        if (isCurrentEvidence || isExtendedEvidence)
            requireTextList(evidence.drainedContinuableChildIds, 'drainedContinuableChildIds');
        if (isExtendedEvidence)
            requireTextList(evidence.stoppedJobIds, 'stoppedJobIds');
        if (evidence.liveDescendantAgentIds.length > 0)
            throw new Error('projection: blocked disposition still has live descendants');
    }
    else if (receipt.quiescence?.kind === 'never-launched') {
        const proof = receipt.quiescence;
        if (Object.keys(proof).sort().join(',') !== 'attemptCount,kind,launchCount,sessionId'
            || previousIdentity !== null || proof['sessionId'] !== task.sessionId
            || proof['attemptCount'] !== 0 || proof['launchCount'] !== 0) {
            throw new Error('projection: never-launched proof does not match the task history');
        }
        const targetKey = runtimeTargetKey({ kind: 'task', chainId: task.chainId, taskId: task.id });
        if ([...state.runtime.attempts.values()].some(attempt => runtimeTargetKey(attempt.identity.target) === targetKey)
            || [...state.runtime.launches.values()].some(launch => runtimeTargetKey(launch.identity.target) === targetKey)
            || state.events.some(prior => prior.taskId === task.id && (prior.kind === 'task/session-created' || prior.kind === 'task/claimed'))) {
            throw new Error('projection: never-launched proof conflicts with persisted runtime history');
        }
    }
    else {
        throw new Error('projection: blocked disposition quiescence proof is unavailable');
    }
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(receipt.target));
    if (receipt.previousRoundId !== (current?.roundId ?? null)) {
        throw new Error('projection: blocked disposition previous round is stale');
    }
    if (previousIdentity) {
        const attempt = state.runtime.attempts.get(runtimeAttemptKey(previousIdentity));
        if (!current || current.roundId !== previousIdentity.roundId || current.attemptId !== previousIdentity.attemptId
            || !attempt || attempt.status !== 'settled') {
            throw new Error('projection: blocked disposition owner attempt was not settled');
        }
    }
    else if (current?.attemptId) {
        throw new Error('projection: blocked disposition has an unbound current runtime attempt');
    }
    if (policy.blockedConditionVersion === 1 && !Object.hasOwn(raw, 'condition') && !Object.hasOwn(raw, 'revisionApproval')) {
        throw new Error('projection: blocked disposition condition or approved revision evidence is required');
    }
    if (Object.hasOwn(raw, 'condition')) {
        const condition = receipt.condition;
        const valid = condition.kind === 'ocr-preflight-available'
            ? matchesPersistedOcrCondition(state, task, blockEvent, condition)
            : condition.kind === 'runtime-stale-reclaimed'
                ? matchesPersistedStaleReclaimCondition(state, task, blockEvent, condition)
                : condition.kind === 'runtime-environment-continue-requested'
                    ? matchesPersistedEnvironmentCondition(task, blockEvent, condition)
                    : condition.kind === 'runtime-checklist-recheck-resolved'
                        ? matchesPersistedChecklistCondition(state, task, blockEvent, condition)
                        : condition.kind === 'runtime-review-conclusion-void'
                            ? matchesPersistedReviewConclusionCondition(task, blockEvent, condition)
                            : condition.kind === 'runtime-author-disposition-release'
                                ? matchesPersistedAuthorDispositionCondition(task, blockEvent, condition)
                                : condition.kind === 'runtime-budget-window-release'
                                    ? matchesPersistedBudgetWindowCondition(task, blockEvent, condition)
                                    : false;
        if (!valid)
            throw new Error('projection: blocked disposition condition evidence is invalid or stale');
    }
    if (Object.hasOwn(raw, 'revisionApproval')) {
        validateRevisionApprovalProof(state, event, task, receipt.revisionApproval);
    }
    return receipt;
}
export function applyTo(state, ev) {
    const next = { ...state, events: [...state.events, ev] };
    const kind = ev.kind;
    if (typeof kind === 'string' && kind.startsWith('contract/')) {
        const chain = state.chains.get(ev.chainId);
        if (!chain)
            throw new Error('projection: unknown chain ' + ev.chainId);
        if (chain.executionContractVersion !== 2) {
            throw new Error('projection: contract event requires executionContractVersion 2 for chain ' + ev.chainId);
        }
        if (ev.taskId !== null) {
            if (typeof ev.taskId !== 'string')
                throw new Error('projection: invalid contract event taskId');
            const task = state.tasks.get(ev.taskId);
            if (!task)
                throw new Error('projection: unknown contract event task ' + ev.taskId);
            if (task.chainId !== ev.chainId)
                throw new Error('projection: contract event task belongs to a different chain: ' + ev.taskId);
        }
        const payload = ev.payload;
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
            || (Object.getPrototypeOf(payload) !== Object.prototype && Object.getPrototypeOf(payload) !== null)) {
            throw new Error('projection: malformed contract event payload');
        }
        if (Object.hasOwn(payload, 'type'))
            throw new Error('projection: contract payload must not contain type');
        if (payload['chainId'] !== ev.chainId) {
            throw new Error('projection: contract event chainId mismatch');
        }
        const contractEvent = { ...payload, type: kind };
        if ((contractEvent.type === 'contract/policy-approved' || contractEvent.type === 'contract/policy-delta-approved')
            && chain.v2Acceptance && contractEvent.approval.context.kind === 'planning') {
            if (canonicalDigest(contractEvent.policy.ref) !== canonicalDigest(chain.v2Acceptance.policyRef)
                || canonicalDigest(contractEvent.approval) !== chain.v2Acceptance.approvalDigest
                || contractEvent.approval.context.kind !== 'planning'
                || contractEvent.approval.context.sessionId !== chain.v2Acceptance.sessionId
                || contractEvent.approval.context.repoDir !== chain.v2Acceptance.repoDir) {
                throw new Error('projection: acceptance chain policy receipt binding mismatch');
            }
        }
        assertContractTaskBindings(state, ev, contractEvent);
        const historicalDebitRun = contractEvent.type === 'contract/failure-ledger-recorded'
            && contractEvent.entry.action === 'debit'
            ? state.contracts?.runs.get(contractEvent.entry.runId)
            : undefined;
        const historicalDebit = !!historicalDebitRun && contractEvent.type === 'contract/failure-ledger-recorded'
            && !!runtimeGreenWindowForRun(state, historicalDebitRun, contractEvent.entry.obligationId);
        const contracts = applyContractEvent(state.contracts ?? emptyContractIndex(), contractEvent, historicalDebit);
        assertPublicationEnvelope(state, ev, contractEvent);
        next.contracts = contracts;
        return next;
    }
    if (isRuntimeEventKind(kind)) {
        const runtimeState = applyRuntimeEvent(state, ev);
        return { ...runtimeState, events: next.events };
    }
    switch (ev.kind) {
        case 'chain/created': {
            const p = ev.payload;
            if (typeof p.id !== 'string' || p.id !== ev.chainId) {
                throw new Error('projection: chain/created chainId mismatch');
            }
            if (state.chains.has(p.id)) {
                throw new Error('projection: duplicate chain/created id ' + p.id);
            }
            // 旧事件回放：历史 chain/created 可能缺 marker，只读投影为 null 链；
            // 未识别的 marker 仍抛错，避免把半旧半新的日志静默接受。
            const executionContractV2 = isV2ExecutionContract(p.executionContractVersion);
            if (p.executionContractVersion !== undefined && p.executionContractVersion !== null && !executionContractV2) {
                throw new Error('projection: unsupported executionContractVersion marker');
            }
            if (p.v2Acceptance !== undefined
                && (!executionContractV2 || !isV2AcceptanceBinding(p.v2Acceptance))) {
                throw new Error('projection: malformed v2 acceptance binding');
            }
            next.chains = new Map(state.chains).set(p.id, {
                ...p,
                status: 'planning',
                workspaceDir: p.workspaceDir ?? null,
                checklistContractVersion: p.checklistContractVersion === 1 ? 1 : null,
                executionContractVersion: executionContractV2 ? 2 : null,
                capabilities: p.capabilities ?? null,
            });
            break;
        }
        case 'chain/executing':
        case 'chain/merge-requested':
        case 'chain/completed':
        case 'chain/blocked':
        case 'chain/reopened': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            next.chains = new Map(state.chains).set(ev.chainId, { ...c, status: transitionChain(c.status, ev.kind) });
            break;
        }
        case 'acceptance/requested':
        case 'acceptance/draft-saved':
        case 'acceptance/submitted':
        case 'acceptance/passed':
        case 'acceptance/failed': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            if (c.executionContractVersion !== 2) {
                throw new Error('projection: human acceptance requires an execution-contract-v2 chain');
            }
            next.chains = new Map(state.chains).set(ev.chainId, { ...c, status: transitionChain(c.status, ev.kind) });
            next.acceptances = applyAcceptanceEvent(state.acceptances, ev);
            break;
        }
        // The batch close and the human confirmation are facts about the
        // acceptance; they do not change the chain's lifecycle.
        case 'acceptance/batch-closed':
        case 'acceptance/confirmation-granted': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            if (c.executionContractVersion !== 2) {
                throw new Error('projection: human acceptance requires an execution-contract-v2 chain');
            }
            next.acceptances = applyAcceptanceEvent(state.acceptances, ev);
            break;
        }
        // Confirmation reason is an audit record; chain remains awaiting until merge success.
        case 'chain/merge-confirmed': {
            if (!state.chains.has(ev.chainId))
                throw new Error('projection: unknown chain ' + ev.chainId);
            break;
        }
        case 'chain/closeout-stage': {
            if (!state.chains.has(ev.chainId) || ev.author !== 'system'
                || !['audit-verified', 'intent', 'remote-uncertain', 'remote-verified', 'workspace-synced', 'cleanup-completed'].includes(String(ev.payload['stage']))) {
                throw new Error('projection: invalid closeout stage');
            }
            // 收尾审计复核通过（audit-verified 带证据摘要）：此时审计器零发现，
            // 此前同一审计器留下的发现已不再是待处理问题。审计记录此前只写不闭环，
            // 链完成后卡片仍挂着过期红色告警——这里用可复算的复核事件闭环它。
            if (String(ev.payload['stage']) === 'audit-verified') {
                const existing = state.auditWarnings.get(ev.chainId);
                if (existing && existing.confirmedAt === null && existing.resolvedAt === null
                    && existing.warnedSeq < ev.seq) {
                    next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, {
                        ...existing,
                        resolvedAt: ev.at,
                        resolvedSeq: ev.seq,
                        resolvedBy: 'system',
                    });
                }
            }
            break;
        }
        case 'chain/root-task-set': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            next.chains = new Map(state.chains).set(ev.chainId, { ...c, rootTaskId: String(ev.payload['rootTaskId'] ?? '') });
            break;
        }
        // audit 事件不改 Chain 状态，只写验收核对视图（auditWarnings）
        case 'chain/audit-warning': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            const evidence = (ev.payload['evidence'] ?? []);
            const audit = {
                evidence,
                warnedAt: ev.at,
                warnedSeq: ev.seq,
                confirmedAt: null,
                confirmedBy: null,
                confirmedSeq: null,
                resolvedAt: null,
                resolvedSeq: null,
                resolvedBy: null,
            };
            next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, audit);
            break;
        }
        case 'chain/audit-confirmed': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            const existing = state.auditWarnings.get(ev.chainId);
            if (!existing)
                throw new Error('projection: audit-confirmed without audit-warning: ' + ev.chainId);
            next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, {
                ...existing,
                confirmedAt: ev.at,
                confirmedBy: ev.author,
                confirmedSeq: ev.seq,
            });
            break;
        }
        // 链标题改名（非状态转换，只更新 title；快照重放可见）
        case 'chain/title-updated': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            next.chains = new Map(state.chains).set(ev.chainId, { ...c, title: String(ev.payload['to'] ?? '') });
            break;
        }
        // 任务标题改名（非状态转换，只更新 title）
        case 'task/renamed': {
            if (!ev.taskId)
                throw new Error('projection: event without taskId');
            const t = state.tasks.get(ev.taskId);
            if (!t)
                throw new Error('projection: unknown task ' + ev.taskId);
            next.tasks = new Map(state.tasks).set(ev.taskId, { ...t, title: String(ev.payload['to'] ?? '') });
            break;
        }
        case 'task/created': {
            const p = ev.payload;
            const taskPayload = { ...p };
            delete taskPayload.phaseCardCommit;
            if (!p.id || !p.assignee)
                throw new Error('projection: malformed task/created');
            if (p.chainId !== ev.chainId)
                throw new Error('projection: task/created chainId mismatch');
            if (ev.taskId !== p.id)
                throw new Error('projection: task/created taskId mismatch');
            const chain = state.chains.get(ev.chainId);
            if (!chain || chain.id !== ev.chainId) {
                throw new Error('projection: task/created references unknown chain ' + ev.chainId);
            }
            if (state.tasks.has(p.id)) {
                throw new Error('projection: duplicate task/created id ' + p.id);
            }
            // 归一化缺省字段，使最小 payload 的事件日志可回放（回放为权威）
            const normalized = {
                ...taskPayload,
                status: p.status ?? 'todo',
                parents: p.parents ?? [],
                children: p.children ?? [],
                attempts: p.attempts ?? 0,
                heartbeats: p.heartbeats ?? [],
                sessionId: p.sessionId ?? 'kbn-' + p.id,
                sessionRotations: p.sessionRotations ?? 0,
                reworkOfTaskId: p.reworkOfTaskId ?? null,
                resumeSessionId: p.resumeSessionId ?? null,
                reviewAttempt: p.reviewAttempt ?? 0,
                reviewStatus: p.reviewStatus ?? 'not-required',
                capabilities: p.capabilities ?? null,
                replacementOfTaskId: p.replacementOfTaskId ?? null,
                replacedByTaskId: p.replacedByTaskId ?? null,
            };
            next.tasks = new Map(state.tasks).set(p.id, normalized);
            break;
        }
        case 'task/session-created': {
            const payload = ev.payload;
            if (isRecord(payload) && payload['runtimeIdentity'] === undefined
                && state.runtime.adoptedChains.get(ev.chainId)?.deliveryAnchorVersion !== 1)
                break;
            if (!ev.taskId)
                throw new Error('projection: session creation receipt without taskId');
            const task = state.tasks.get(ev.taskId);
            const chain = task ? state.chains.get(task.chainId) : undefined;
            // Only the current session incarnation needs a creation receipt. Older
            // incarnations keep their receipts as immutable history after a human
            // rotates the card to a fresh session.
            const priorReceipts = state.events.filter(prior => prior.taskId === ev.taskId
                && prior.kind === 'task/session-created');
            const currentReceiptExists = priorReceipts.some(prior => isRecord(prior.payload) && prior.payload['sessionId'] === task?.sessionId);
            if (!task || task.chainId !== ev.chainId || chain?.executionContractVersion !== 2
                || ev.author !== 'system' || !isRecord(payload)
                || Object.keys(payload).some(key => key !== 'sessionId' && key !== 'runtimeIdentity')
                || payload['sessionId'] !== task.sessionId || task.resumeSessionId !== null
                || currentReceiptExists) {
                throw new Error('projection: invalid or duplicate V2 session creation receipt');
            }
            const runtimeIdentityValue = payload['runtimeIdentity'];
            if (runtimeIdentityValue === undefined) {
                throw new Error('projection: V2 runtime session creation receipt requires an identity');
            }
            else {
                const identity = validateRuntimeIdentity(runtimeIdentityValue);
                const target = identity.target;
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
                const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
                const anchorRequired = state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1
                    && task.assignee === 'd' && task.mode === 'execute';
                const anchorIssue = anchorRequired ? deliveryAnchorSetIssue({
                    anchors: deliveryAnchorsForTask(state.runtime, task.id),
                    chainId: task.chainId, taskId: task.id,
                    approvedRepoDirs: resolveApprovedRepoBindings(state, task.chainId).map(binding => binding.repoDir),
                    target, sessionId: identity.sessionId,
                }) : null;
                if (target.kind !== 'task' || target.chainId !== task.chainId || target.taskId !== task.id
                    || identity.sessionId !== payload['sessionId'] || task.status !== 'ready'
                    || current?.roundId !== identity.roundId || current.attemptId !== identity.attemptId
                    || attempt?.status !== 'reserved'
                    || (anchorRequired && anchorIssue !== null)) {
                    throw new Error('projection: V2 runtime session creation receipt is not bound to the reserved attempt'
                        + (anchorIssue?.code === 'anchor-missing-for-repo' ? `: ${anchorIssue.message}` : ''));
                }
            }
            break;
        }
        case 'task/session-rotated': {
            if (!ev.taskId)
                throw new Error('projection: session rotation without taskId');
            const task = state.tasks.get(ev.taskId);
            const payload = ev.payload;
            if (!task || !isRecord(payload))
                throw new Error('projection: invalid session rotation event');
            const automaticRotation = ev.author === 'system'
                && typeof payload['reason'] === 'string' && payload['reason'].startsWith('auto-recovery:')
                && typeof payload['requestId'] === 'string' && payload['requestId'].startsWith('auto:');
            if ((ev.author !== 'human' && !automaticRotation)
                || (automaticRotation && task.status !== 'interrupted')
                || Object.keys(payload).sort().join(',') !== 'fromSessionId,reason,requestId,toSessionId'
                || typeof payload['fromSessionId'] !== 'string' || payload['fromSessionId'] !== task.sessionId
                || typeof payload['toSessionId'] !== 'string' || payload['toSessionId'] !== nextRotatedSessionId(task)
                || typeof payload['requestId'] !== 'string' || payload['requestId'].trim().length === 0
                || state.events.some(prior => prior.kind === 'task/session-rotated'
                    && isRecord(prior.payload) && prior.payload['requestId'] === payload['requestId'])
                || typeof payload['reason'] !== 'string' || payload['reason'].trim().length === 0) {
                throw new Error('projection: invalid session rotation event');
            }
            next.tasks = new Map(state.tasks).set(task.id, {
                ...task,
                sessionId: payload['toSessionId'],
                sessionRotations: (task.sessionRotations ?? 0) + 1,
            });
            break;
        }
        case 'task/claimed':
        case 'task/heartbeat':
        case 'task/completed':
        case 'task/blocked':
        case 'task/unblocked':
        case 'task/failed':
        case 'task/archived': {
            if (!ev.taskId)
                throw new Error('projection: event without taskId');
            const t = state.tasks.get(ev.taskId);
            if (!t)
                throw new Error('projection: unknown task ' + ev.taskId);
            if (ev.kind === 'task/failed' && state.runtime.adoptedChains.has(ev.chainId)) {
                throw new Error('projection: adopted V2 runtime tasks cannot return to task/failed');
            }
            if (ev.kind === 'task/blocked'
                && state.runtime.adoptedChains.get(t.chainId)?.blockedDispositionVersion === 1) {
                const epoch = ev.payload['blockEpoch'];
                if (!isRecord(epoch) || Object.keys(epoch).sort().join(',') !== 'id,identity,reasonDigest'
                    || typeof epoch['id'] !== 'string'
                    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(epoch['id'])
                    || typeof epoch['reasonDigest'] !== 'string' || !/^[0-9a-f]{64}$/i.test(epoch['reasonDigest'])
                    || typeof ev.payload['reason'] !== 'string'
                    || canonicalDigest(ev.payload['reason']) !== epoch['reasonDigest']) {
                    throw new Error('projection: new V2 task block requires a valid disposition epoch');
                }
                if (state.events.some(prior => prior.kind === 'task/blocked' && isRecord(prior.payload)
                    && isRecord(prior.payload['blockEpoch']) && prior.payload['blockEpoch']['id'] === epoch['id'])) {
                    throw new Error('projection: block epoch id is already in use');
                }
                const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
                const epochIdentity = epoch['identity'] === null ? null : validateRuntimeIdentity(epoch['identity']);
                if (epochIdentity && runtimeTargetKey(epochIdentity.target) !== runtimeTargetKey(target)) {
                    throw new Error('projection: block epoch identity targets a different task');
                }
                if (current?.attemptId) {
                    if (!epochIdentity || current.roundId !== epochIdentity.roundId || current.attemptId !== epochIdentity.attemptId
                        || !state.runtime.attempts.has(runtimeAttemptKey(epochIdentity))) {
                        throw new Error('projection: block epoch must bind the current runtime owner');
                    }
                }
                else if (epochIdentity) {
                    throw new Error('projection: block epoch identity has no current runtime owner');
                }
            }
            const updated = { ...t, status: transitionTask(t.status, ev.kind) };
            if (ev.kind === 'task/blocked') {
                const epoch = isRecord(ev.payload['blockEpoch']) ? ev.payload['blockEpoch'] : null;
                updated.blockedEpochId = typeof epoch?.['id'] === 'string' ? epoch['id'] : null;
            }
            if (ev.kind === 'task/heartbeat')
                updated.heartbeats = [...t.heartbeats, ev.at];
            // infra 失败不计入 attempts（瞬时基础设施错误不烧重试预算）；任务质量失败正常 +1
            if (ev.kind === 'task/failed' && !ev.payload['infra'])
                updated.attempts = t.attempts + 1;
            if (ev.kind === 'task/unblocked') {
                const currentBlock = [...state.events].reverse().find(prior => prior.taskId === ev.taskId && prior.kind === 'task/blocked');
                if (currentBlock && isRecord(currentBlock.payload) && isRecord(currentBlock.payload['blockEpoch'])) {
                    const receipt = validateBlockedDispositionReceipt(state, ev, t, currentBlock);
                    if (receipt.condition?.kind === 'runtime-review-conclusion-void' && state.contracts) {
                        const prior = state.contracts.reviews.get(t.id);
                        const terminal = state.events.some(event => event.chainId === t.chainId && event.taskId === t.id
                            && (event.kind === 'task/completed' || isTerminalReviewKind(event.kind)));
                        const priorEvent = state.events.findLast(event => event.chainId === t.chainId && event.taskId === t.id
                            && event.kind === 'contract/review-recorded');
                        if (prior && (prior.reasonKind !== 'method-revision' || terminal || !priorEvent
                            || state.events.indexOf(priorEvent) >= state.events.indexOf(currentBlock)
                            || canonicalDigest(priorEvent.payload['review']) !== canonicalDigest(prior))) {
                            throw new Error('projection: void review condition conflicts with a terminal review');
                        }
                        if (prior) {
                            const reviews = new Map(state.contracts.reviews);
                            reviews.delete(t.id);
                            next.contracts = { ...state.contracts, reviews };
                        }
                    }
                    updated.blockedEpochId = null;
                    // New V2 recovery opens a fresh runtime round, but does not reset the task's quality budget.
                    updated.attempts = t.attempts;
                }
                else {
                    updated.blockedEpochId = null;
                    updated.attempts = 0; // Historical unblock retains its legacy budget behavior.
                }
            }
            if (ev.kind === 'task/archived' && typeof ev.payload['replacedByTaskId'] === 'string') {
                updated.replacedByTaskId = ev.payload['replacedByTaskId'];
            }
            if (ev.kind === 'task/completed') {
                const p = ev.payload;
                next.handoffs = new Map(state.handoffs).set(ev.taskId, p);
            }
            next.tasks = new Map(state.tasks).set(ev.taskId, updated);
            break;
        }
        case 'task/completion-rejected': {
            if (!ev.taskId || !state.tasks.has(ev.taskId))
                throw new Error('projection: completion rejection references unknown task');
            break;
        }
        case 'task/tdd-order-unproven': {
            // A recorded fact for the DT to verify: the TDD order of the listed
            // plan items is not proven by a persisted RED run. It never changes the
            // task's lifecycle.
            if (!ev.taskId || !state.tasks.has(ev.taskId))
                throw new Error('projection: tdd order fact references unknown task');
            break;
        }
        case 'task/tdd-order-assessed': {
            // Current V2 RED-order assessment; the event is prompt evidence only
            // and does not change the D task's lifecycle.
            if (!ev.taskId || !state.tasks.has(ev.taskId))
                throw new Error('projection: tdd order assessment references unknown task');
            break;
        }
        // 评审事件（交付质量链）：非状态转换——按 payload.targetTaskId 更新被评审任务 reviewStatus
        case 'review/passed':
        case 'review/failed':
        case 'review/gave-up':
        case 'review/waived': {
            const targetId = String(ev.payload['targetTaskId'] ?? '');
            const t = state.tasks.get(targetId);
            if (!t)
                throw new Error('projection: unknown review target ' + targetId);
            const status = ev.kind === 'review/passed' ? 'passed'
                : ev.kind === 'review/failed' ? 'failed'
                    : ev.kind === 'review/waived' ? 'waived'
                        : 'gave-up';
            next.tasks = new Map(state.tasks).set(targetId, { ...t, reviewStatus: status });
            break;
        }
        case 'spec-card/created':
        case 'spec-card/edited': {
            const p = ev.payload;
            // targetBranch/tddPlan 归一化：旧事件 payload 无该字段（或空/非串）→ null，存量事件日志可回放不炸
            const card = {
                ...p,
                targetBranch: typeof p.targetBranch === 'string' && p.targetBranch ? p.targetBranch : null,
                tddPlan: p.tddPlan ?? null,
                tddPlanRevision: Number.isSafeInteger(p.tddPlanRevision) && p.tddPlanRevision >= 0 ? p.tddPlanRevision : 0,
                baselineRef: typeof p.baselineRef === 'string' && p.baselineRef ? p.baselineRef : null,
                baselineSha: typeof p.baselineSha === 'string' && p.baselineSha ? p.baselineSha : null,
                // 旧事件无 greenfield 字段 → 既有仓库（不凭空声明绿地）。
                greenfield: p.greenfield === true,
            };
            next.specCards = new Map(state.specCards).set(p.id, card);
            // 规格卡创建时把链路的 specCardId 一并接线（事件溯源派生，无需额外事件）
            if (ev.kind === 'spec-card/created') {
                const c = state.chains.get(p.chainId);
                if (c && !c.specCardId) {
                    next.chains = new Map(state.chains).set(p.chainId, { ...c, specCardId: p.id });
                }
            }
            break;
        }
        case 'spec-card/tdd-plan-amended': {
            const id = String(ev.payload['id'] ?? '');
            const card = state.specCards.get(id);
            if (!card)
                throw new Error('projection: unknown spec card ' + id);
            if (ev.author !== 'human')
                throw new Error('projection: only human may amend an approved TDD plan');
            const status = transitionSpecCard(card.status, ev.kind);
            const currentRevision = card.tddPlanRevision ?? 0;
            const previousRevision = ev.payload['previousRevision'];
            const revision = ev.payload['revision'];
            if (previousRevision !== currentRevision || revision !== currentRevision + 1) {
                throw new Error(`projection: stale TDD plan revision for ${id} (current ${currentRevision}, previous ${String(previousRevision)}, next ${String(revision)})`);
            }
            const currentHash = tddPlanSha256(card.tddPlan ?? null);
            if (ev.payload['previousPlanSha256'] !== currentHash)
                throw new Error('projection: previous TDD plan fingerprint mismatch for ' + id);
            const amendedPlan = ev.payload['tddPlan'];
            if (!isTddPlanEnvelope(amendedPlan))
                throw new Error('projection: invalid amended TDD plan envelope for ' + id);
            const nextHash = tddPlanSha256(amendedPlan);
            if (ev.payload['tddPlanSha256'] !== nextHash || nextHash === currentHash)
                throw new Error('projection: amended TDD plan fingerprint mismatch for ' + id);
            if (Object.hasOwn(ev.payload, 'approval')) {
                const approval = ev.payload['approval'];
                if (!approval || typeof approval !== 'object' || Array.isArray(approval) || approval['source'] !== 'userQuestions'
                    || approval['chainId'] !== card.chainId || ev.chainId !== card.chainId || approval['specCardId'] !== id
                    || approval['revision'] !== currentRevision || approval['planSha256'] !== nextHash) {
                    throw new Error('projection: TDD amendment approval mismatch for ' + id);
                }
            }
            if (typeof ev.payload['reason'] !== 'string' || !ev.payload['reason'].trim())
                throw new Error('projection: TDD plan amendment reason required');
            next.specCards = new Map(state.specCards).set(id, {
                ...card,
                status,
                tddPlan: amendedPlan,
                tddPlanRevision: currentRevision + 1,
            });
            break;
        }
        case 'spec-card/approved': {
            const id = String(ev.payload['id'] ?? '');
            const s = state.specCards.get(id);
            if (!s)
                throw new Error('projection: unknown spec card ' + id);
            next.specCards = new Map(state.specCards).set(id, { ...s, status: transitionSpecCard(s.status, ev.kind), approvedAt: ev.at, approvedBy: ev.author });
            break;
        }
    }
    return next;
}
export function project(events) {
    const state = events.reduce(applyTo, empty());
    assertAcceptancePolicyApproved(state);
    return state;
}
/**
 * 验收链必须有原子策略批准（V2 硬闸）。全量投影校验全部链；
 * 增量投影只校验本轮触及的链——没被触及的链此前已经过同一校验。
 */
export function assertAcceptancePolicyApproved(state, chainIds = state.chains.keys()) {
    const scope = new Set(chainIds);
    for (const chain of state.chains.values()) {
        if (!scope.has(chain.id))
            continue;
        if (!chain.v2Acceptance)
            continue;
        const policyApproval = state.events.find(event => event.chainId === chain.id
            && (event.kind === 'contract/policy-approved' || event.kind === 'contract/policy-delta-approved'));
        if (!policyApproval)
            throw new Error('projection: acceptance chain is missing its atomic policy approval');
    }
}
