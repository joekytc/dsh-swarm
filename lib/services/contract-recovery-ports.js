import { canonicalDigest } from '../domain/execution-contract.js';
import { resolveRevisionCandidateProposal } from '../domain/revision-candidate.js';
/** The current code digest for a task, read from the persisted runs. */
function currentCodeDigestOf(contracts, taskId) {
    const digests = new Set();
    for (const run of contracts.runs.values()) {
        if (run.taskId !== taskId)
            continue;
        digests.add(run.after.inputDigest);
    }
    if (digests.size !== 1) {
        throw new Error('contract recovery requires exactly one current code digest');
    }
    return [...digests][0];
}
/** Build the production ports over the real KanbanService and its event log. */
export function createContractRecoveryPorts(deps) {
    const snapshot = () => {
        const state = deps.kanban.snapshotSync();
        const contracts = state.contracts;
        const active = contracts?.active.get(deps.chainId);
        const task = state.tasks.get(deps.taskId);
        if (!contracts || !active) {
            throw new Error('contract recovery requires an active persisted contract');
        }
        const requests = new Map();
        for (const request of contracts.revisionRequests.values()) {
            if (request.chainId !== deps.chainId)
                continue;
            requests.set(request.candidate.id, {
                requestId: `revision:${request.candidate.id}`,
                chainId: request.chainId,
                taskId: request.taskId,
                candidate: structuredClone(request.candidate),
                oldRefs: structuredClone(request.oldRefs),
                codeDigest: request.codeDigest,
            });
        }
        const approvals = new Map();
        for (const [id, receipt] of contracts.approvals) {
            if (receipt.context.kind === 'amendment' && receipt.context.chainId === deps.chainId) {
                approvals.set(id, structuredClone(receipt));
            }
        }
        return {
            // The persisted event count is the only monotonic fact available for a
            // compare-and-swap over the event log.
            revision: state.events.length,
            chainId: deps.chainId,
            caller: { chainId: deps.chainId, taskId: deps.taskId, role: deps.role },
            taskStatus: task?.status === 'running' || task?.status === 'blocked' || task?.status === 'ready'
                ? task.status
                : 'done',
            active: { policyRef: structuredClone(active.policyRef), planRef: structuredClone(active.planRef) },
            codeDigest: currentCodeDigestOf(contracts, deps.taskId),
            candidates: new Map([...contracts.revisionCandidates].map(([id, value]) => [id, structuredClone(value)])),
            requests,
            amendments: new Map(),
            approvals,
            consumedApprovals: new Map(contracts.consumedApprovals),
            checkpoints: new Map([...contracts.recoveries].map(([id, value]) => [id, structuredClone(value)])),
            technicalRecoveries: new Map([...contracts.technicalRecoveries].map(([id, value]) => [id, structuredClone(value)])),
            budgetCount: contracts.failureLedger.size,
        };
    };
    return {
        async load() { return snapshot(); },
        async resolveAmendment(candidate) {
            const state = deps.kanban.snapshotSync();
            const contracts = state.contracts;
            const stored = contracts?.revisionCandidates.get(candidate.id);
            const request = contracts?.revisionRequests.get(candidate.id);
            const active = contracts?.active.get(deps.chainId);
            if (!contracts || !stored || !request || !active?.planRef
                || canonicalDigest(stored) !== canonicalDigest(candidate)
                || request.taskId !== deps.taskId || request.chainId !== deps.chainId)
                return null;
            const currentPolicy = contracts.policies.get(`${request.oldRefs.policyRef.id}:${request.oldRefs.policyRef.revision}`);
            const currentPlan = contracts.plans.get(`${request.oldRefs.planRef.id}:${request.oldRefs.planRef.revision}`);
            if (!currentPolicy || !currentPlan
                || canonicalDigest(currentPolicy.ref) !== canonicalDigest(request.oldRefs.policyRef)
                || canonicalDigest(currentPlan.ref) !== canonicalDigest(request.oldRefs.planRef))
                return null;
            const archived = await deps.kanban.readRevisionCandidateContent(stored);
            if (!archived || typeof archived !== 'object' || Array.isArray(archived))
                return null;
            const envelope = archived;
            if (Object.keys(envelope).length !== 4
                || !Object.hasOwn(envelope, 'failureEvidence') || !Object.hasOwn(envelope, 'candidate')
                || !Object.hasOwn(envelope, 'impact') || !Object.hasOwn(envelope, 'reason')
                || ['failureEvidence', 'impact', 'reason'].some(key => typeof envelope[key] !== 'string' || !envelope[key].trim()))
                return null;
            const resolved = resolveRevisionCandidateProposal(envelope['candidate'], currentPolicy, currentPlan, stored.artifact.sha256);
            if (!resolved.ok || resolved.value.candidateDigest !== stored.ref.digest)
                return null;
            const priorRefsActive = canonicalDigest(active) === canonicalDigest(request.oldRefs);
            const binding = contracts.revisionApprovals.get(candidate.id);
            if (!binding)
                return priorRefsActive ? resolved.value : null;
            // After process restart the approval batch has already advanced active.
            // Reconstruct the same amendment from the immutable candidate, then
            // require its receipt, persisted versions and active refs to agree.
            const receipt = contracts.approvals.get(binding.approvalId);
            if (priorRefsActive || binding.chainId !== request.chainId
                || canonicalDigest(binding.candidateRef) !== canonicalDigest(stored.ref)
                || !receipt || receipt.context.kind !== 'amendment'
                || receipt.context.chainId !== request.chainId || receipt.context.taskId !== request.taskId
                || receipt.candidateDigest !== stored.ref.digest
                || canonicalDigest(receipt.context.policyRef) !== canonicalDigest(request.oldRefs.policyRef)
                || canonicalDigest(receipt.context.planRef) !== canonicalDigest(request.oldRefs.planRef)
                || receipt.context.codeDigest !== request.codeDigest
                || contracts.consumedApprovals.get(receipt.id) !== canonicalDigest(receipt)
                || canonicalDigest(active.policyRef) !== canonicalDigest(binding.newPolicyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(binding.newPlanRef))
                return null;
            const approvedPolicy = contracts.policies.get(`${binding.newPolicyRef.id}:${binding.newPolicyRef.revision}`);
            const approvedPlan = contracts.plans.get(`${binding.newPlanRef.id}:${binding.newPlanRef.revision}`);
            if (!approvedPolicy || !approvedPlan
                || canonicalDigest(approvedPolicy.ref) !== canonicalDigest(binding.newPolicyRef)
                || canonicalDigest(approvedPlan.ref) !== canonicalDigest(binding.newPlanRef))
                return null;
            const expectedPolicy = resolved.value.policy.ref.digest === request.oldRefs.policyRef.digest
                ? resolved.value.policy
                : { ...resolved.value.policy, sourceRefs: [...new Set([...resolved.value.policy.sourceRefs, receipt.id])] };
            if (canonicalDigest(approvedPolicy) !== canonicalDigest(expectedPolicy)
                || canonicalDigest(approvedPlan) !== canonicalDigest(resolved.value.plan)
                || canonicalDigest(binding.newPolicyRef) !== canonicalDigest(expectedPolicy.ref)
                || canonicalDigest(binding.newPlanRef) !== canonicalDigest(resolved.value.plan.ref))
                return null;
            return { candidateDigest: resolved.value.candidateDigest, policy: approvedPolicy, plan: approvedPlan };
        },
        async compareAndSwap(expectedRevision, mutation) {
            const state = deps.kanban.snapshotSync();
            if (state.events.length !== expectedRevision)
                return false;
            if (mutation.kind === 'request') {
                const prior = state.contracts?.revisionRequests.get(mutation.request.candidate.id);
                if (prior) {
                    return canonicalDigest(prior.candidate) === canonicalDigest(mutation.request.candidate);
                }
                await deps.kanban.requestRevision({
                    taskId: mutation.request.taskId,
                    candidate: mutation.request.candidate,
                    reason: 'contract-v2 method revision requested',
                }, 'd');
                return true;
            }
            if (mutation.kind === 'approval') {
                // Re-read the archived candidate in the approval CAS and persist its
                // complete policy/plan objects. Refs alone cannot invent plan content.
                const current = deps.kanban.snapshotSync();
                const request = [...(current.contracts?.revisionRequests.values() ?? [])]
                    .find(value => `revision:${value.candidate.id}` === mutation.requestId);
                if (!request)
                    return false;
                const amendment = await this.resolveAmendment(request.candidate);
                if (!amendment || canonicalDigest(amendment) !== canonicalDigest(mutation.amendment))
                    return false;
                const policy = amendment.policy.ref.digest === request.oldRefs.policyRef.digest
                    ? amendment.policy
                    : { ...amendment.policy, sourceRefs: [...new Set([...amendment.policy.sourceRefs, mutation.approval.id])] };
                await deps.kanban.approveRevision({
                    candidateId: request.candidate.id,
                    approval: mutation.approval,
                    policy,
                    plan: amendment.plan,
                });
                return true;
            }
            // The remaining steps are checkpoint transitions; the service persists
            // them through the same durable checkpoint event.
            await deps.kanban.appendContractEvent({
                type: 'contract/recovery-checkpoint',
                chainId: deps.chainId,
                checkpoint: mutation.checkpoint,
            }, mutation.checkpoint.taskId);
            return true;
        },
        async recordTechnicalRecovery(expectedRevision, record) {
            const state = deps.kanban.snapshotSync();
            if (state.events.length !== expectedRevision)
                return false;
            await deps.kanban.appendContractEvent({
                type: 'contract/technical-recovery-recorded',
                chainId: deps.chainId,
                recovery: record,
            }, null);
            return true;
        },
        async readActivationStatus(request) {
            const state = deps.kanban.snapshotSync();
            const task = state.tasks.get(request.taskId);
            if (!task)
                return { kind: 'not-claimed' };
            const checkpoint = state.contracts?.recoveries.get(request.requestId);
            if (checkpoint?.step !== 'activated' && task.status !== 'running')
                return { kind: 'not-claimed' };
            const contractRequest = [...(state.contracts?.revisionRequests.values() ?? [])]
                .find(value => `revision:${value.candidate.id}` === request.requestId);
            const active = state.contracts?.active.get(request.chainId);
            const bindingMatches = contractRequest?.chainId === request.chainId
                && contractRequest.taskId === request.taskId
                && canonicalDigest(contractRequest.candidate.ref) === canonicalDigest(request.candidateRef)
                && checkpoint?.taskId === request.taskId
                && checkpoint.step === 'activated'
                && canonicalDigest(checkpoint.candidateRef) === canonicalDigest(request.candidateRef)
                && canonicalDigest(active?.policyRef) === canonicalDigest(request.policyRef)
                && canonicalDigest(active?.planRef) === canonicalDigest(request.planRef);
            if (!bindingMatches) {
                return { kind: 'unknown', evidenceRef: `task:${task.id}:running-without-matching-activation-checkpoint` };
            }
            const activationEvent = state.events.find(event => event.kind === 'contract/recovery-checkpoint'
                && event.chainId === request.chainId && event.taskId === request.taskId
                && event.payload.checkpoint?.requestId === request.requestId
                && event.payload.checkpoint?.step === 'activated');
            const readyEvents = state.events.filter(event => event.kind === 'contract/recovery-checkpoint'
                && event.chainId === request.chainId && event.taskId === request.taskId
                && event.payload.checkpoint?.requestId === request.requestId
                && event.payload.checkpoint?.step === 'ready');
            const readyEvent = readyEvents.at(-1);
            if (!activationEvent || !readyEvent || activationEvent.seq <= readyEvent.seq) {
                return { kind: 'unknown', evidenceRef: `task:${task.id}:activation-checkpoint-history-incomplete` };
            }
            const claimed = state.events.some(event => event.kind === 'task/claimed'
                && event.chainId === request.chainId && event.taskId === request.taskId
                && event.seq > readyEvent.seq && event.seq < activationEvent.seq);
            if (!claimed)
                return { kind: 'unknown', evidenceRef: `task:${task.id}:activation-checkpoint-without-ready-claim` };
            if (task.status !== 'running') {
                const terminalAfterActivation = state.events.some(event => event.chainId === request.chainId
                    && event.taskId === request.taskId && event.seq > activationEvent.seq
                    && ['task/completed', 'task/blocked', 'task/failed'].includes(event.kind));
                if (!terminalAfterActivation)
                    return { kind: 'unknown', evidenceRef: `task:${task.id}:activation-checkpoint-conflicts-with-status` };
            }
            return { kind: 'claimed', activation: request };
        },
        async activate(request, signal) {
            if (!deps.activate) {
                // No host activation is wired: preserve the ready checkpoint so the
                // dispatcher can claim the task and the host can resume idempotently.
                return { claimed: false, errorRef: 'activation-unavailable', pending: true };
            }
            return await deps.activate(request, signal);
        },
    };
}
