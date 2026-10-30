import { applyContractEvent, emptyContractIndex } from './contract-projection.js';
import { canonicalDigest } from './execution-contract.js';
import { transitionChain, transitionSpecCard, transitionTask } from './state-machine.js';
import { tddPlanSha256 } from './tdd-plan-fingerprint.js';
import { executionContractModeOf, isV2AcceptanceBinding } from './execution-contract-version.js';
function empty() {
    return { chains: new Map(), tasks: new Map(), specCards: new Map(), handoffs: new Map(), auditWarnings: new Map(), events: [] };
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
        if (contractEvent.type === 'contract/policy-approved' && chain.v2Acceptance) {
            if (canonicalDigest(contractEvent.policy.ref) !== canonicalDigest(chain.v2Acceptance.policyRef)
                || canonicalDigest(contractEvent.approval) !== chain.v2Acceptance.approvalDigest
                || contractEvent.approval.context.kind !== 'planning'
                || contractEvent.approval.context.sessionId !== chain.v2Acceptance.sessionId
                || contractEvent.approval.context.repoDir !== chain.v2Acceptance.repoDir) {
                throw new Error('projection: acceptance chain policy receipt binding mismatch');
            }
        }
        assertContractTaskBindings(state, ev, contractEvent);
        const contracts = applyContractEvent(state.contracts ?? emptyContractIndex(), contractEvent);
        assertPublicationEnvelope(state, ev, contractEvent);
        next.contracts = contracts;
        return next;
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
            const executionContractMode = executionContractModeOf(p.executionContractVersion);
            if (p.v2Acceptance !== undefined
                && (executionContractMode !== 'v2' || !isV2AcceptanceBinding(p.v2Acceptance))) {
                throw new Error('projection: malformed v2 acceptance binding');
            }
            next.chains = new Map(state.chains).set(p.id, {
                ...p,
                status: 'planning',
                workspaceDir: p.workspaceDir ?? null,
                checklistContractVersion: p.checklistContractVersion === 1 ? 1 : null,
                executionContractVersion: executionContractMode === 'v2' ? 2 : null,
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
        // Confirmation reason is an audit record; chain remains awaiting until merge success.
        case 'chain/merge-confirmed': {
            if (!state.chains.has(ev.chainId))
                throw new Error('projection: unknown chain ' + ev.chainId);
            break;
        }
        case 'chain/root-task-set': {
            const c = state.chains.get(ev.chainId);
            if (!c)
                throw new Error('projection: unknown chain ' + ev.chainId);
            next.chains = new Map(state.chains).set(ev.chainId, { ...c, rootTaskId: String(ev.payload['rootTaskId'] ?? '') });
            break;
        }
        // checklist legacy 事件只做兼容留痕，不改变链状态或投影字段
        case 'chain/checklist-legacy':
        case 'chain/capability-missing': {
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
                ...p,
                status: p.status ?? 'todo',
                parents: p.parents ?? [],
                children: p.children ?? [],
                attempts: p.attempts ?? 0,
                heartbeats: p.heartbeats ?? [],
                sessionId: p.sessionId ?? 'kbn-' + p.id,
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
            const updated = { ...t, status: transitionTask(t.status, ev.kind) };
            if (ev.kind === 'task/heartbeat')
                updated.heartbeats = [...t.heartbeats, ev.at];
            // infra 失败不计入 attempts（瞬时基础设施错误不烧重试预算）；任务质量失败正常 +1
            if (ev.kind === 'task/failed' && !ev.payload['infra'])
                updated.attempts = t.attempts + 1;
            if (ev.kind === 'task/unblocked')
                updated.attempts = 0; // 人工解除阻塞 → 重试预算重置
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
    for (const chain of state.chains.values()) {
        if (!chain.v2Acceptance)
            continue;
        const policyApproval = state.events.find(event => event.chainId === chain.id && event.kind === 'contract/policy-approved');
        if (!policyApproval)
            throw new Error('projection: acceptance chain is missing its atomic policy approval');
    }
    return state;
}
