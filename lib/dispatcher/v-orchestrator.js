import { randomUUID } from 'node:crypto';
import { readBoardSnapshotAsync } from '../domain/kanban-service.js';
import { resolveContract } from '../domain/contract-policy.js';
import { renderCardFacts } from './contract-context.js';
import { handleReviewCompletion } from './review-convergence.js';
import { isReplacedTask, resolveTaskParents } from '../domain/task-parents.js';
import { w3ParentsWithFinalD } from '../domain/w3-parent-selection.js';
import { missingParentDelivery, versionedPublicationPagePath } from '../domain/delivery-contract.js';
import { chainRepoSlug } from '../domain/memory.js';
import { classifyCreateFailure, replayModel, toolCallOutcome, turnEndOf } from './session-events.js';
import { classifyTurnError, describeConfigError } from './agent-runner.js';
import { blockReviewState, getVAgent, runVBlockedReview, sessionEventsOf } from './v-session.js';
import { R20_PHASE_EXPECT, R20_PHASE_ORDER, buildPhaseInstruction, extractPtPassSuggestions, extractPtReason, formatIssues, isVoidReview, nextContractAction, } from './phase-model.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { projectVContext } from './v-context-projection.js';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
import { acceptanceAppliesTo } from '../domain/human-acceptance.js';
import { humanAcceptanceScenariosOf } from '../domain/human-acceptance.js';
function acceptedDeliveryReviewCount(state, chainId, taskId) {
    return [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted'
        && review.target.kind === 'delivery'
        && review.target.taskId === taskId
        && review.target.policyRef.id === state.contracts?.active.get(chainId)?.policyRef.id
        && review.target.policyRef.revision === state.contracts?.active.get(chainId)?.policyRef.revision
        && review.target.policyRef.digest === state.contracts?.active.get(chainId)?.policyRef.digest
        && review.target.planRef.id === state.contracts?.active.get(chainId)?.planRef?.id
        && review.target.planRef.revision === state.contracts?.active.get(chainId)?.planRef?.revision
        && review.target.planRef.digest === state.contracts?.active.get(chainId)?.planRef?.digest).length;
}
function acceptedDeliveryReviewTarget(state, chainId, taskId) {
    const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reviewTaskId === taskId
        && review.reasonKind === 'accepted'
        && review.target.kind === 'delivery');
    if (reviews.length !== 1)
        return null;
    const targetId = reviews[0].target.taskId;
    return acceptedDeliveryReviewCount(state, chainId, targetId) === 1 ? targetId : null;
}
function acceptedDeliveryCodeDigest(state, chainId, reviewTaskId, taskId) {
    const active = state.contracts?.active.get(chainId);
    if (!active?.planRef)
        return null;
    const reviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reviewTaskId === reviewTaskId && review.reasonKind === 'accepted'
        && review.target.kind === 'delivery' && review.target.taskId === taskId
        && canonicalDigest(review.target.policyRef) === canonicalDigest(active.policyRef)
        && canonicalDigest(review.target.planRef) === canonicalDigest(active.planRef));
    if (reviews.length !== 1)
        return null;
    return reviews[0].target.kind === 'delivery' ? reviews[0].target.codeDigest : null;
}
/** 会话最近一轮 turn/end 的错误（非 error 收场返回 null）；配置类判定统一走 classifyTurnError。 */
function lastTurnErrorOf(agent) {
    const events = sessionEventsOf(agent);
    for (let i = events.length - 1; i >= 0; i--) {
        const info = turnEndOf(events[i]);
        if (!info)
            continue;
        return info.kind === 'error' ? { code: info.code, message: info.message ?? '' } : null;
    }
    return null;
}
const UPSTREAM_WAIT_REASONS = new Set([
    'p-delivery-required',
    'pt-approval-required',
    'w2-delivery-required',
    'd-delivery-required',
    'dt-approval-required',
]);
function sameParentIds(left, right) {
    if (left.length !== right.length)
        return false;
    const a = [...left].sort();
    const b = [...right].sort();
    return a.every((id, index) => id === b[index]);
}
function matchesPlannedCreate(action, phase, parents) {
    return action.kind === 'create' && action.phase === phase && sameParentIds(action.parentIds, parents);
}
function vEntry(id, text, sourceRefs, producer = 'system', status = 'current') {
    return { id, text, sourceRefs, producer, status };
}
function vParentEntries(state, taskId) {
    const task = state.tasks.get(taskId);
    if (!task)
        return [];
    const handoff = state.handoffs.get(task.id);
    const fields = ['artifacts_path', 'checklist_contract', 'page_path', 'kb_url', 'branch', 'worktree_dir', 'changed_files', 'commit_hash', 'push'];
    const delivery = handoff
        ? fields.filter(key => handoff.metadata[key] !== undefined).map(key => {
            const value = handoff.metadata[key];
            return `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`;
        }).join('; ')
        : 'handoff=unknown';
    return [
        vEntry(`parent:${task.id}`, `parent=${task.id} ${task.assignee}/${task.mode} status=${task.status}`, [`task:${task.id}`]),
        vEntry(`handoff:${task.id}`, `handoff-origin=agent-reported; V displays persisted fields without independently validating delivery content; ${handoff ? `summary=${JSON.stringify(handoff.summary)}; ${delivery || 'handoff metadata=unknown'}` : delivery}`, [`task:${task.id}`], 'agent', 'unknown'),
    ];
}
function v2IssueViews(state, tasks) {
    const issues = [];
    for (const task of tasks) {
        const reviewId = task.reworkReviewTaskId;
        const reviewTask = reviewId ? state.tasks.get(reviewId) : undefined;
        const reviewEvent = reviewTask
            ? state.events.filter(event => event.chainId === task.chainId && event.taskId === reviewTask.id
                && event.kind === 'review/failed' && event.author === 'system').at(-1)
            : undefined;
        const fallbackEvidence = reviewTask ? state.handoffs.get(reviewTask.id)?.metadata['review_evidence'] : undefined;
        const rawEvidence = reviewEvent?.payload['evidence'] ?? fallbackEvidence;
        const rawIssues = rawEvidence && typeof rawEvidence === 'object' && !Array.isArray(rawEvidence)
            ? rawEvidence['issues']
            : undefined;
        if (Array.isArray(rawIssues)) {
            rawIssues.forEach((raw, index) => {
                if (!raw || typeof raw !== 'object' || Array.isArray(raw))
                    return;
                const issue = raw;
                const refs = Array.isArray(issue['refs']) ? issue['refs'].filter((ref) => typeof ref === 'string') : [];
                const title = typeof issue['title'] === 'string' ? issue['title'] : 'untitled review issue';
                const detail = typeof issue['problem'] === 'string' ? issue['problem'] : typeof issue['detail'] === 'string' ? issue['detail'] : 'unknown';
                const eventConfirmed = Boolean(reviewEvent);
                const ref = (refs[0] ?? `review:${reviewId}:${index}`).replace(/\r/g, '\\r').replace(/\n/g, '\\n');
                const reportedText = issue['resolved'] === true
                    ? `agent-reported issue ref=${ref}; status=unknown; handoff metadata claims resolved=true, not system-confirmed; details are reference-only`
                    : `agent-reported issue status=unknown; not system-recorded: ${title}: ${detail}`;
                issues.push({
                    ref,
                    status: !eventConfirmed ? 'unknown' : issue['resolved'] === true ? 'resolved' : issue['resolved'] === false ? 'open' : 'unknown',
                    text: eventConfirmed ? `system-recorded review/failed event seq=${reviewEvent.seq}: PT-reported issue (not independently validated): ${title}: ${detail}` : reportedText,
                    criterion: typeof issue['basis'] === 'string' ? issue['basis'] : undefined,
                    suggestion: typeof issue['suggestion'] === 'string' ? issue['suggestion'] : typeof issue['fix'] === 'string' ? issue['fix'] : undefined,
                    sourceRefs: reviewEvent ? [`event:${reviewEvent.seq}`] : reviewTask ? [`task:${reviewTask.id}`] : [],
                });
            });
        }
        const block = state.events.filter(event => event.chainId === task.chainId && event.taskId === task.id && event.kind === 'task/blocked').at(-1);
        if (block) {
            issues.push({
                ref: `block:${task.id}:${block.seq}`,
                status: 'open',
                text: `blocked task ${task.id}: ${String(block.payload['reason'] ?? 'unknown')}`,
                criterion: `task status=${task.status}`,
                sourceRefs: [`event:${block.seq}`],
            });
        }
    }
    return issues;
}
function v2PublicationProjection(state, chainId, parents, blockedTasks, pagePrefix, workspaceDir) {
    const blockedW3 = blockedTasks.find(task => task.assignee === 'w' && task.mode === 'kb');
    const taskId = blockedW3?.id;
    const publication = taskId ? state.contracts?.publications.get(taskId) : undefined;
    const pendingCandidates = taskId
        ? [...(state.contracts?.pendingPublications.values() ?? [])].filter(value => value.taskId === taskId && value.phase === 'w3')
        : [];
    const checkpointEvents = taskId
        ? state.events.filter(event => event.chainId === chainId && event.taskId === taskId && event.kind === 'contract/publication-checkpoint')
        : [];
    const latestCheckpointEvent = checkpointEvents.at(-1);
    const latestCheckpoint = latestCheckpointEvent?.payload['publication'];
    const checkpointRequestId = latestCheckpoint && typeof latestCheckpoint === 'object' && !Array.isArray(latestCheckpoint)
        ? latestCheckpoint.requestId
        : undefined;
    const pending = (typeof checkpointRequestId === 'string'
        ? pendingCandidates.find(candidate => candidate.requestId === checkpointRequestId)
        : undefined) ?? pendingCandidates.at(-1);
    const recordedEvent = taskId
        ? state.events.filter(event => event.chainId === chainId && event.taskId === taskId && event.kind === 'contract/publication-recorded').at(-1)
        : undefined;
    const checkpointEventRef = latestCheckpointEvent
        ? 'event:' + latestCheckpointEvent.seq
        : recordedEvent ? 'event:' + recordedEvent.seq : null;
    const active = state.contracts?.active.get(chainId);
    const dParents = blockedW3?.parents.length ? blockedW3.parents : parents;
    const selectedFinalD = w3ParentsWithFinalD(state, chainId, dParents);
    const finalDId = selectedFinalD.ok
        ? selectedFinalD.parents.map(id => state.tasks.get(id)).find(task => task?.assignee === 'd' && task.mode === 'execute')?.id
        : undefined;
    const matchingReviews = finalDId && active?.planRef
        ? [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted'
            && review.target.kind === 'delivery' && review.target.taskId === finalDId
            && canonicalDigest(review.target.policyRef) === canonicalDigest(active.policyRef)
            && canonicalDigest(review.target.planRef) === canonicalDigest(active.planRef))
        : [];
    const review = matchingReviews.length === 1 ? matchingReviews[0] : undefined;
    const reviewEvents = review
        ? state.events.filter(event => {
            if (event.chainId !== chainId || event.taskId !== review.reviewTaskId || event.kind !== 'contract/review-recorded')
                return false;
            const recorded = event.payload['review'];
            return recorded !== undefined && canonicalDigest(recorded) === canonicalDigest(review);
        })
        : [];
    const reviewerTask = review ? state.tasks.get(review.reviewTaskId) : undefined;
    const acceptedReview = review && review.target.kind === 'delivery' && reviewEvents.length === 1
        && reviewerTask?.assignee === 'dt' && reviewerTask.mode === 'review-impl' && reviewerTask.status === 'done'
        ? {
            reviewTaskId: review.reviewTaskId,
            targetTaskId: review.target.taskId,
            eventRef: 'event:' + reviewEvents[0].seq,
            policyRef: review.target.policyRef,
            planRef: review.target.planRef,
            codeDigest: review.target.codeDigest,
        }
        : null;
    const formatterChainId = 'ch_v_context';
    const placeholderTaskId = 't_v_context';
    const placeholderDigest = 'a'.repeat(64);
    const pagePathTemplate = workspaceDir
        ? versionedPublicationPagePath(pagePrefix, chainRepoSlug(state, chainId, workspaceDir), formatterChainId, placeholderTaskId, placeholderDigest)
            .replace('/' + formatterChainId + '/', '/' + chainId + '/')
            .replace(placeholderTaskId + '_' + placeholderDigest, '{taskId}_{contentDigest}')
        : null;
    const step = pending?.step ?? (publication ? 'verified' : 'not-started');
    return {
        pagePathTemplate,
        pagePath: publication?.pagePath ?? pending?.pagePath ?? null,
        step,
        checkpoint: pending?.step ?? (publication ? 'verified' : 'missing'),
        checkpointEventRef,
        sourceRefs: publication?.sourceRefs ?? pending?.sourceRefs ?? [],
        receipt: publication?.result ?? pending?.result ?? null,
        acceptedReview,
    };
}
/** Render the V2 orchestrator contract from one persisted board snapshot. */
export function buildV2VContext(input) {
    const { state, chainId, phase, expect, parents, specCard, orch, configProvider, ptReason, ptSuggestions } = input;
    const blockedTasks = input.blockedTasks ?? [];
    const blockedReview = blockedTasks.length > 0;
    const chain = state.chains.get(chainId);
    if (!chain || chain.executionContractVersion !== 2)
        throw new Error(`v2 chain binding missing: ${chainId}`);
    if (!specCard || specCard.chainId !== chainId || specCard.status !== 'approved') {
        throw new Error(`v2 approved spec binding missing: ${chainId}`);
    }
    const contractResult = state.contracts ? resolveContract(state.contracts, chainId) : null;
    if (!contractResult || !contractResult.ok) {
        throw new Error(`v2 active policy binding missing: ${chainId} (${contractResult && !contractResult.ok ? contractResult.code : 'contract index unavailable'})`);
    }
    const resolved = contractResult.value;
    const requiresActivePlan = blockedReview ? blockedTasks.some(task => task.assignee !== 'p') : phase !== 'p';
    const policy = resolved.policy;
    let plan = resolved.plan;
    let planIsProposal = false;
    if (!plan && phase === 'pt' && !blockedReview) {
        const parentProducers = parents.map(id => state.tasks.get(id)).filter((task) => Boolean(task && task.chainId === chainId && task.assignee === 'p' && task.mode === 'openspec' && task.status === 'done'));
        const currentProducer = parentProducers.at(-1);
        const proposals = [...(state.contracts?.planProposals.values() ?? [])].filter(proposal => proposal.chainId === chainId && proposal.producerTaskId === currentProducer?.id);
        if (currentProducer && proposals.length === 1) {
            const proposal = proposals[0];
            const trustedPlan = state.contracts?.plans.get(`${proposal.plan.ref.id}:${proposal.plan.ref.revision}`);
            if (trustedPlan
                && canonicalDigest(trustedPlan.ref) === canonicalDigest(proposal.plan.ref)
                && canonicalDigest(trustedPlan.body) === canonicalDigest(proposal.plan.body)
                && canonicalDigest(proposal.plan.body.policyRef) === canonicalDigest(policy.ref)) {
                plan = proposal.plan;
                planIsProposal = true;
            }
        }
    }
    if (requiresActivePlan && !plan)
        throw new Error(`v2 active plan binding missing: ${chainId} phase=${phase}`);
    const policyRef = `${policy.ref.id}@${policy.ref.revision}:${policy.ref.digest}`;
    const planRef = plan ? `${plan.ref.id}@${plan.ref.revision}:${plan.ref.digest}` : null;
    const parentEntries = parents.flatMap(id => vParentEntries(state, id));
    const currentPhaseTasks = [...state.tasks.values()]
        .filter(task => task.chainId === chainId && task.assignee === expect.assignee && task.mode === expect.mode)
        .map(task => `${task.id} ${task.assignee}/${task.mode} status=${task.status}`);
    const actionText = blockedReview
        ? 'action=review blocked task(s); create=false; comment each listed task once with system-supported direction; do not change task status.'
        : `action=create exactly one task; NEXT_TASK_ASSIGNEE=${expect.assignee} MODE=${expect.mode}; PARENT_DEPS=${JSON.stringify(parents)}; V taskId=null; do not create or complete a V task`;
    const planTask = blockedReview
        ? 'Review the persisted block reason and current issue; leave a coordination comment only.'
        : phase === 'p'
            ? 'Prepare the first plan from the approved specification and active policy.'
            : phase === 'pt' && planIsProposal
                ? 'Create the system-selected pt/review-plan task for the current unadopted P proposal and accepted parent delivery.'
                : `Create the system-selected ${expect.assignee}/${expect.mode} task from the active plan and accepted parent delivery.`;
    const phaseInstruction = blockedReview
        ? 'For each listed blocked task, use kanban_comment once with [blocked-review], the recorded cause, required phase delivery, and a supported recovery direction. Do not create a task or change status.'
        : buildPhaseInstruction(phase).replace(/\s+/g, ' ').trim();
    const issues = v2IssueViews(state, blockedReview ? blockedTasks : parents.flatMap(id => {
        const task = state.tasks.get(id);
        return task?.reworkOfTaskId ? [task] : [];
    }));
    const reopenEvent = [...state.events].reverse().find(event => event.chainId === chainId && event.kind === 'chain/reopened');
    const resumedByReopen = !blockedReview && reopenEvent && orch.reopenConsumedSeq === reopenEvent.seq && orch.waitingOn === 'chain/reopened';
    const isRework = blockedReview
        ? blockedTasks.some(task => Boolean(task.reworkOfTaskId))
        : parents.some(id => Boolean(state.tasks.get(id)?.reworkOfTaskId));
    const scenario = isRework ? 'rework' : blockedReview || resumedByReopen ? 'resume' : 'initial';
    const blockedEntries = blockedTasks.map(task => {
        const block = state.events.filter(event => event.chainId === chainId && event.taskId === task.id && event.kind === 'task/blocked').at(-1);
        const comments = state.events.filter(event => event.chainId === chainId && event.taskId === task.id
            && event.kind === 'task/commented' && (event.author === 'human' || event.author === 'system'));
        const comment = comments.at(-1);
        return vEntry(`blocked:${task.id}`, `${task.id} ${task.assignee}/${task.mode} status=${task.status}; reworkOfTaskId=${task.reworkOfTaskId ?? 'null'}; reworkReviewTaskId=${task.reworkReviewTaskId ?? 'unknown'}; reason=${JSON.stringify(block?.payload['reason'] ?? 'unknown')}; latest coordinator comment=${JSON.stringify(comment?.payload['body'] ?? 'unknown')}`, [`task:${task.id}`, ...(block ? [`event:${block.seq}`] : []), ...(comment ? [`event:${comment.seq}`] : [])]);
    });
    const currentIssues = issues.filter(issue => issue.status === 'open' || issue.status === 'unknown').map(issue => issue.ref);
    const resumeEvent = blockedReview ? blockedTasks.flatMap(task => state.events.filter(event => event.chainId === chainId && event.taskId === task.id && event.kind === 'task/blocked')).at(-1) : resumedByReopen ? reopenEvent : undefined;
    const resumeComment = blockedReview
        ? blockedTasks.flatMap(task => state.events.filter(event => event.chainId === chainId && event.taskId === task.id
            && event.kind === 'task/commented' && (event.author === 'human' || event.author === 'system'))).at(-1)
        : undefined;
    const recovery = scenario === 'resume'
        ? {
            status: chain.status,
            checkpoint: blockedReview
                ? `phase=${phase}; waitingOn=${orch.waitingOn ?? 'unknown'}; task=${blockedTasks[0]?.id ?? 'unknown'}; taskStatus=${blockedTasks[0]?.status ?? 'unknown'}; eventSeq=${resumeEvent?.seq ?? 'unknown'}`
                : `phase=${phase}; waitingOn=${orch.waitingOn ?? 'unknown'}; sessionId=${orch.sessionId ?? 'unknown'}; eventSeq=${resumeEvent?.seq ?? 'unknown'}`,
            nextAction: planTask,
            userComment: String(resumeComment?.payload['body'] ?? (resumeEvent?.payload['reason'] ?? 'unknown')),
            sourceRefs: [
                ...(resumeEvent ? [`event:${resumeEvent.seq}`] : []),
                ...(resumeComment ? [`event:${resumeComment.seq}`] : []),
                `orchestration:${chainId}`,
            ],
            currentIssueRefs: currentIssues,
        }
        : null;
    const goal = specCard?.sections.problem;
    const increment = specCard?.sections.solution ?? planTask;
    const bindings = [
        ...(goal ? [{ name: 'goal', status: 'bound', value: goal }] : [{ name: 'goal', status: 'unknown' }]),
        { name: 'increment', status: 'bound', value: increment },
        { name: 'currentPhase', status: 'bound', value: phase },
        ...(!blockedReview ? [
            { name: 'nextAssignee', status: 'bound', value: expect.assignee },
            { name: 'nextMode', status: 'bound', value: expect.mode },
        ] : []),
        ...(policy ? [
            { name: 'repoDir', status: 'bound', value: policy.body.repo.repoDir },
            { name: 'targetBranch', status: 'bound', value: policy.body.repo.targetBranch },
            { name: 'activePolicy', status: 'bound', value: policyRef },
        ] : [
            { name: 'repoDir', status: 'unknown' },
            { name: 'targetBranch', status: 'unknown' },
            { name: 'activePolicy', status: 'unknown' },
        ]),
        ...(planRef ? [{ name: 'activePlan', status: 'bound', value: planRef }] : [{ name: 'activePlan', status: 'unknown' }]),
    ];
    const publication = phase === 'w3' || blockedTasks.some(task => task.assignee === 'w' && task.mode === 'kb')
        ? v2PublicationProjection(state, chainId, parents, blockedTasks, configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/', chain.workspaceDir ?? null)
        : undefined;
    const planProjection = plan
        ? { kind: planIsProposal ? 'proposal' : 'adopted', record: plan }
        : { kind: 'not-required', reason: blockedReview ? 'blocked-p-only' : 'p-first-plan' };
    const view = projectVContext({
        base: {
            role: 'v', scenario, chainId, taskId: null, contractVersion: 'v2',
            delivery: [
                vEntry('worker-body-contract', blockedReview
                    ? 'No worker task body is created in this turn; comment only on blocked tasks.'
                    : 'Worker task body is free-form text containing only task facts: objective, scope, task-specific constraints and acceptance references. Leave role voice, actions and permissions to the role contract. Do not copy V delivery keys, schemas, examples or delivery rules. Use current facts above and keep unknown values explicit.', [`phase:${phase}`]),
                vEntry('stage-delivery', phaseInstruction || 'stage-specific delivery instruction=unknown', [`phase:${phase}`]),
                ...(!blockedReview && ptSuggestions.length > 0
                    ? [vEntry('pt-nonblocking-advice', `## 评审遗留建议（PT 评审 pass 留档，非阻塞；原文完整复制进 D 卡 body 末尾「评审遗留建议」节，不得删改省略）\n${formatIssues(ptSuggestions)}`, ['review:pt-pass'], 'agent', 'unknown')]
                    : []),
                vEntry('create-recovery', blockedReview
                    ? 'Comment once per listed blocked task; do not create, unblock, or change task status.'
                    : 'After a real create receipt, wait for that task. If creation outcome is unknown, inspect persisted tasks before retrying; do not duplicate the request. Chain, spec and policy bindings are verified by the server before this prompt is rendered; never substitute a legacy prompt.', [`chain:${chainId}`]),
            ],
            upstream: parentEntries.length > 0 ? parentEntries : [vEntry('no-parent', 'No semantic parent delivery is required for this phase.', [`phase:${phase}`])],
            issues, bindings, errorRoutes: [], recovery, revisions: { active: [], pending: [] },
            deliveryContext: { phase: 'v', items: [], featurePushRequired: policy.body.featurePushRequired, roleBindings: bindings },
            // V's own view carries no bound card (taskId is null), so it has no
            // completion rejection of its own to read. Worker rejections reach V as
            // orchestration facts, not as this card's rejection history.
            recentRejections: [],
        },
        task: [
            vEntry('chain-state', `chain.status=${chain.status}; chainId=${chainId}`, [`chain:${chainId}`]),
            vEntry('orchestration-state', `orchestration.phase=${phase}; waitingOn=${orch.waitingOn ?? 'unknown'}; sessionId=${orch.sessionId ?? 'unknown'}`, [`orchestration:${chainId}`]),
            vEntry('current-task', `current stage=${phase}; current tasks=${currentPhaseTasks.join(' | ') || 'none'}; ${planTask}`, [`phase:${phase}`, ...currentPhaseTasks.map(task => `task:${task.split(' ')[0]}`)]),
            vEntry('allowed-action', actionText, [`phase:${phase}`]),
            ...blockedEntries,
            vEntry('pt-reason', ptReason ? `P pt_decision.reason=${JSON.stringify(ptReason)}` : 'P pt_decision.reason=not applicable to this phase', [`phase:${phase}`], ptReason ? 'agent' : 'system', ptReason ? 'unknown' : 'current'),
        ],
        references: [
            `chain:${chainId}`, `policy:${policyRef}`, ...(planRef ? [`plan:${planRef}`] : []),
            ...parents.map(id => `task:${id}`), ...issues.map(issue => issue.ref), ...(recovery?.sourceRefs ?? []),
        ],
        specCard, policy, plan: planProjection, ...(publication ? { publication } : {}),
    });
    // The current phase and prerequisites may differ from the previous wake,
    // or its prompt may have been compacted. Reload facts alongside recovery.
    return renderCardFacts(view);
}
export class VOrchestrator {
    ctx;
    kanban;
    agents;
    configProvider;
    orchestrations;
    wiki;
    defaultModel;
    constructor(ctx, kanban, agents, configProvider, orchestrations, wiki, defaultModel) { this.ctx = ctx; this.kanban = kanban; this.agents = agents; this.configProvider = configProvider; this.orchestrations = orchestrations; this.wiki = wiki; this.defaultModel = defaultModel; }
    currentPhase(chainId) {
        let o = this.orchestrations.get(chainId);
        if (!o) {
            o = { chainId, phase: 'p', sessionId: null, waitingOn: null };
            this.orchestrations.set(chainId, o);
        }
        return o;
    }
    /**
     * Open the chain-level human acceptance when the approved contract declares
     * mandatory human scenarios.
   *
     * The scenarios come from the approved policy targets, so the panel shows
     * approved expectations rather than a model-written list. A chain whose
     * contract has no mandatory human scenario is not gated: the approved
     * contract alone admits W3.
     */
    async requestHumanAcceptanceIfNeeded(state, chainId, dtReviewTaskId, finalDTaskId) {
        const chain = state.chains.get(chainId);
        if (!chain || chain.executionContractVersion !== 2)
            return false;
        const active = state.contracts?.active.get(chainId);
        if (!active || !active.planRef)
            return false;
        const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy)
            return false;
        const plan = state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
        if (!plan)
            return false;
        // The human scenarios are the approved targets that no automated check
        // covers. The rule lives in one place so the service gate, the phase model
        // and this orchestrator always agree.
        const scenarios = humanAcceptanceScenariosOf({ policy, plan })
            .map((target) => ({
            ref: target.ref,
            expected: target.expected,
            operation: `按批准预期验证 ${target.ref}`,
            mandatory: true,
        }));
        if (scenarios.length === 0)
            return false;
        const codeDigest = acceptedDeliveryCodeDigest(state, chainId, dtReviewTaskId, finalDTaskId);
        if (!codeDigest)
            return true;
        const existing = state.acceptances?.candidates.get(chainId);
        if (existing) {
            // The candidate is bound to one delivery. When the delivery changed —
            // a rework round produced a new final D or a new DT re-review — the old
            // candidate is stale and a new round is opened, so the acceptance is
            // never recorded against a delivery that is no longer current.
            const digest = canonicalDigest({
                finalDTaskId, dtReviewTaskId, codeDigest, policyRef: active.policyRef, planRef: active.planRef,
            });
            if (existing.candidateDigest !== digest) {
                const candidate = {
                    chainId,
                    round: existing.round + 1,
                    candidateDigest: digest,
                    finalDTaskId,
                    dtReviewTaskId,
                    codeDigest,
                    contractRefs: [`${active.policyRef.id}:${active.policyRef.revision}`,
                        `${active.planRef.id}:${active.planRef.revision}`],
                    scenarios,
                };
                await this.kanban.requestHumanAcceptance({ chainId, candidate }, 'system');
                return true;
            }
            // The candidate is already open and still current. The human acceptance
            // is still pending unless it applies to the current candidate.
            const acceptance = state.acceptances?.acceptances.get(chainId);
            return !acceptance || !acceptanceAppliesTo(acceptance, existing);
        }
        const candidate = {
            chainId,
            round: 1,
            candidateDigest: canonicalDigest({
                finalDTaskId, dtReviewTaskId, codeDigest, policyRef: active.policyRef, planRef: active.planRef,
            }),
            finalDTaskId,
            dtReviewTaskId,
            codeDigest,
            contractRefs: [`${active.policyRef.id}:${active.policyRef.revision}`,
                `${active.planRef.id}:${active.planRef.revision}`],
            scenarios,
        };
        await this.kanban.requestHumanAcceptance({ chainId, candidate }, 'system');
        return true;
    }
    /** stall 自动再唤醒上限（同一阶段连续零产出 → 自动重试 ≤3 次，间隔递增）后放弃并显形。 */
    static STALL_REWAKE_LIMIT = 3;
    /** stall 再唤醒基础延迟（按 stallCount 倍增：5s/10s/15s），给瞬时故障/采样波动恢复窗口。 */
    static STALL_REWAKE_DELAY_MS = 5_000;
    /** 建卡回执不可读时的有界查账次数；查账不计入模型零产出预算。 */
    static RECEIPT_RECONCILE_LIMIT = 1;
    static RECEIPT_RECONCILE_DELAY_MS = 2_000;
    rewakeTimers = new Map();
    /** 已写能力缺失留痕的链（同进程只写一次，防每轮唤醒重复事件）。 */
    /** Same-chain requests during a round share the next round's result. */
    waking = new Map();
    /** orchestration 变更回调（dispatcher 注入 saveOrchs）——stall re-wake 路径绕过
     *  EventWaker，其 stallCount/phase 变化需自行落盘，防重启丢重试进度。 */
    onOrchChange;
    wakeV(chainId) {
        const createRound = () => {
            let resolve;
            let reject;
            const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
            return { promise, resolve, reject };
        };
        const existing = this.waking.get(chainId);
        if (existing) {
            existing.pending ??= createRound();
            return existing.pending.promise;
        }
        const state = {};
        this.waking.set(chainId, state);
        const start = (round) => {
            const finish = () => {
                const next = state.pending;
                state.pending = undefined;
                if (next)
                    start(next);
                else
                    this.waking.delete(chainId);
            };
            void (async () => {
                try {
                    await this.wakeVInner(chainId);
                    finish();
                    round.resolve();
                }
                catch (error) {
                    finish();
                    round.reject(error);
                }
            })();
        };
        const first = createRound();
        start(first);
        return first.promise;
    }
    /** stall 自动再唤醒（≤3 次）。同链 pending 幂等；建卡成功（stallCount=0）后到期的
     *  re-wake 自动作废（回调内按 stallCount 判空跳过）。 */
    scheduleRewake(chainId, stallCount, recheck = false) {
        const pending = this.rewakeTimers.get(chainId);
        if (pending) {
            if (!recheck)
                return;
            clearTimeout(pending);
            this.rewakeTimers.delete(chainId);
        }
        const delay = VOrchestrator.STALL_REWAKE_DELAY_MS * stallCount;
        const timer = setTimeout(() => {
            this.rewakeTimers.delete(chainId);
            const orch = this.orchestrations.get(chainId);
            if (!orch || (!recheck && (orch.stallCount ?? 0) === 0))
                return; // 已建卡成功 → 作废
            this.wakeV(chainId).catch((err) => console.error('[dsh-swarm][debug] stall re-wake failed chain=' + chainId + ': ' + String(err)));
        }, delay);
        this.rewakeTimers.set(chainId, timer);
    }
    /** 建卡调用已发出但回执不可读：先做一次有界重读，不消耗模型零产出预算。 */
    scheduleReceiptReconcile(chainId) {
        if (this.rewakeTimers.has(chainId))
            return;
        const timer = setTimeout(() => {
            this.rewakeTimers.delete(chainId);
            const orch = this.orchestrations.get(chainId);
            if (!orch || (orch.receiptReconciles ?? 0) === 0)
                return;
            this.wakeV(chainId).catch((err) => console.error('[dsh-swarm][debug] receipt reconcile wake failed chain=' + chainId + ': ' + String(err)));
        }, VOrchestrator.RECEIPT_RECONCILE_DELAY_MS);
        this.rewakeTimers.set(chainId, timer);
    }
    /** 清理待触发的 re-wake 定时器（插件 dispose 时调用）。 */
    dispose() {
        for (const t of this.rewakeTimers.values())
            clearTimeout(t);
        this.rewakeTimers.clear();
    }
    /** 链级看门狗（Dispatcher，防线①）探针：编排 entry；无 entry 返回 null。 */
    orchestrationOf(chainId) {
        return this.orchestrations.get(chainId) ?? null;
    }
    /** 链级看门狗探针：该链是否有在途唤醒 / 待补跑唤醒 / 待触发再唤醒——任一为真视为「有人在管」。 */
    isWakeInFlight(chainId) {
        return this.waking.has(chainId) || this.rewakeTimers.has(chainId);
    }
    /** 链级看门狗重唤醒入口（Dispatcher 防线①）：复用 wakeV（同链并发合并/补跑幂等内建）。 */
    wake(chainId) {
        return this.wakeV(chainId);
    }
    async wakeVInner(chainId) {
        const orch = this.currentPhase(chainId);
        let state = await readBoardSnapshotAsync(this.kanban);
        const chain = state.chains.get(chainId);
        if (!chain && orch.phase === 'summary')
            return;
        if (!chain)
            throw new Error('unknown chain: ' + chainId);
        if (chain.executionContractVersion !== 2)
            return;
        const specCard = chain.specCardId ? state.specCards.get(chain.specCardId) : null;
        if (chain.status === 'completed' || chain.status === 'aborted' || chain.status === 'blocked')
            return;
        if (!chain.capabilities) {
            throw new Error('v2 chain has no capability snapshot: ' + chainId);
        }
        if (!state.runtime.adoptedChains.has(chainId)) {
            if (chain.status === 'executing' && specCard?.status === 'approved') {
                const reason = '[runtime-adoption-required] adopted V2 runtime state is missing; V cannot dispatch a phase card until the chain is initialized through the approved V2 entry.';
                await this.kanban.blockChain(chainId, reason);
                this.onOrchChange?.();
            }
            return;
        }
        {
            const cursorIndex = R20_PHASE_ORDER.indexOf(orch.phase);
            const missing = R20_PHASE_ORDER.slice(0, cursorIndex).find(phase => (phase === 'p' || phase === 'w2' || phase === 'd' || phase === 'w3')
                && ![...state.runtime.phaseCards.values()].some(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase));
            if (missing) {
                orch.phase = missing;
                orch.waitingOn = null;
                this.onOrchChange?.();
            }
        }
        if (orch.phase === 'summary')
            return; // 链收尾由领域完成规则与人工确认后的 merge gate 产生
        // 2026-09-15 恢复能力：人工恢复（chain/reopened）后重置 V 内建 stall 计数——每个恢复事件只消费一次
        //（不可每轮无条件清零，否则 stall 计数失效、[create-failed] 永不触发）。给足重试额度，避免因历史
        // stallCount 残留立即再撞上限（LRN-20260902-002：事件永不再来=永久停滞）。
        const lastReopen = [...state.events].reverse().find((e) => e.kind === 'chain/reopened' && e.chainId === chainId);
        if (lastReopen && lastReopen.seq > (orch.reopenConsumedSeq ?? -1)) {
            orch.stallCount = 0;
            orch.receiptReconciles = 0;
            orch.receiptReconcilePhase = undefined;
            orch.reopenConsumedSeq = lastReopen.seq;
        }
        // 阻塞复核 pass（全量阻塞恢复）：链上有 status=blocked 且尚无 [blocked-review] 复核评论的任务
        // → 向 V 发一轮阻塞复核（本轮 V 唯一动作），V 用 kanban_comment 以 [blocked-review] 开头逐一
        // 评论给方向后待命；无此类任务则正常推进。扩展为所有 blocked（含 kb-insufficient 等），
        // 每次阻塞最多一条复核评论，只有新的 task/blocked 事件才开启下次复核。
        // 置于阶段门控之前，阻塞复核无需等待规格卡批准。
        const blockedReview = [];
        const blockEpochs = new Map();
        for (const task of state.tasks.values()) {
            if (task.chainId !== chainId || task.status !== 'blocked')
                continue;
            const { blockSeq, reviewed, awaitingApproval } = blockReviewState(state, task.id);
            // The card already has an authoritative decision prompt. A generic
            // blocked-review turn can suggest an invalid ordinary unblock.
            if (reviewed || awaitingApproval)
                continue;
            blockedReview.push(task);
            blockEpochs.set(task.id, blockSeq);
        }
        if (blockedReview.length > 0) {
            const blockedExpect = R20_PHASE_EXPECT[orch.phase];
            const context = blockedExpect
                ? buildV2VContext({
                    state,
                    chainId,
                    phase: orch.phase,
                    expect: blockedExpect,
                    parents: [...new Set(blockedReview.flatMap(task => task.parents))],
                    specCard: specCard ?? null,
                    orch,
                    configProvider: this.configProvider,
                    ptReason: '',
                    ptSuggestions: [],
                    blockedTasks: blockedReview,
                })
                : (() => { throw new Error(`v2 blocked-review phase binding missing: ${orch.phase}`); })();
            const agent = await getVAgent({
                ctx: this.ctx, kanban: this.kanban, agents: this.agents, configProvider: this.configProvider,
                defaultModel: this.defaultModel, wiki: this.wiki,
                onSessionId: sessionId => { orch.sessionId = sessionId; this.onOrchChange?.(); },
            }, orch);
            await runVBlockedReview(agent, { role: 'user', id: randomUUID(), content: [{ type: 'text', text: context }], source: { kind: 'user' } }, blockEpochs);
            return; // 本轮 V 唯一动作是阻塞复核，不再推进阶段
        }
        // 阶段门控：V 仅规格卡 approved（链 executing）后才行动（从 p 起跑建执行链卡）；
        // draft/planning 时 V 待命，等 spec-card/approved 事件唤醒（event-waker 已订阅）。
        const approved = chain.status === 'executing' && specCard?.status === 'approved';
        if (!approved)
            return;
        // 阶段推进循环（举一反三）：跳过已完成（终态卡）阶段，
        // 停在需要建卡的阶段建卡并推进；避免「推进 phase 后不建下一卡」造成的流水线停滞。
        for (;;) {
            state = await readBoardSnapshotAsync(this.kanban);
            // 阶段门控（每轮按当前 phase 重查）：V 仅 approved 后行动（chain/executing 已确认）。
            const currentChain = state.chains.get(chainId);
            const approvedHere = currentChain?.status === 'executing' && specCard?.status === 'approved';
            if (!approvedHere)
                return;
            // pt 按需跳过：P 交付 pt_decision.needed=false → 不进 PT，直接推进 w2；needed=true/缺失 → 建 PT 卡。
            // 判定输入 = P(openspec) 卡的完成交接 metadata.pt_decision（V 只执行建卡、不自行判断）。
            // 仅当链上尚无 PT 卡（首次进入）时判定；已有 PT 卡（在途/终态，含复审卡）不再判定，
            // 由下方评审卡 completed 分流处理（pass→推进 / fail→返工），避免复审被误跳过。
            if (orch.phase === 'pt') {
                const fresh = await readBoardSnapshotAsync(this.kanban);
                const hasPtCard = [...fresh.tasks.values()].some((t) => t.chainId === chainId && t.assignee === 'pt' && t.mode === 'review-plan' && !isVoidReview(t, fresh.events));
                if (!hasPtCard) {
                    // 取「最新」P(openspec) 卡判定（at(-1)）：原 P(done) + 返工 P(blocked) 并存时，
                    // 首卡 find 会误取已 done 的原 P → 闸漏拦。最新卡为准，防 P blocked 时仍建 PT。
                    const pTask = [...fresh.tasks.values()]
                        .filter((t) => t.chainId === chainId && t.assignee === 'p' && t.mode === 'openspec')
                        .at(-1);
                    // 阻塞闸（修复 P blocked 时仍建 PT）：P(openspec) 未 done（blocked/running/failed/todo）时，
                    // 无计划产物可评审，盲目建 PT 只会空转浪费 token。此时把阻塞/未完成状态提给主 agent
                    // （system 评论，含 kb-insufficient 等 reason），等 P 恢复 done 后再建 PT。
                    if (pTask && pTask.status !== 'done' && pTask.status !== 'archived') {
                        if (pTask.status === 'blocked') {
                            const lastBlock = [...fresh.events].reverse().find((e) => e.taskId === pTask.id && e.kind === 'task/blocked');
                            const reason = lastBlock ? String(lastBlock.payload['reason'] ?? '') : '';
                            await this.kanban.comment(pTask.id, `[blocked-p] P 任务 ${pTask.id} 处于 blocked，暂不创建 PT 卡（避免无产物空转）。阻塞原因：${reason || '(未知)'}。请主 agent 处理后 unblock，P 恢复 done 后再评审。`, 'system');
                        }
                        orch.stallCount = 0;
                        this.onOrchChange?.();
                        return; // 等 P 终态（不建 PT、不推进 phase）
                    }
                    const pHandoff = pTask ? fresh.handoffs.get(pTask.id) : null;
                    const decision = pHandoff?.metadata?.['pt_decision'];
                    if (decision && decision.needed === false) {
                        orch.phase = this.advance(orch.phase);
                        orch.waitingOn = 'task/completed';
                        continue;
                    }
                }
            }
            const expect = R20_PHASE_EXPECT[orch.phase];
            if (expect === null)
                return; // summary：不再建卡
            // Abandoned cards remain archived for audit, but they are not completed
            // work for this phase. Only their replacement can advance the chain.
            const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId && !isReplacedTask(t));
            const terminal = ['done', 'archived'];
            // 评审阶段（pt/dt）：已完成评审卡按 verdict 分流——
            //   pass → recordReview(passed)+推进下一阶段；fail → recordReview(failed)+返工（新评审卡）或超限 gave-up。
            if (orch.phase === 'pt' || orch.phase === 'dt') {
                const reviewCards = chainTasks.filter((t) => t.assignee === expect.assignee && t.mode === expect.mode && !isVoidReview(t, state.events));
                const latest = reviewCards.at(-1);
                if (orch.phase === 'pt' && latest && terminal.includes(latest.status)) {
                    const hasContractRecord = state.events.some(event => event.chainId === chainId
                        && event.taskId === latest.id
                        && event.kind === 'contract/review-recorded');
                    if (!hasContractRecord) {
                        const outcome = await handleReviewCompletion({ kanban: this.kanban, configProvider: this.configProvider }, chainId, orch, latest, state);
                        if (outcome === 'advanced') {
                            orch.phase = this.advance(orch.phase);
                            orch.waitingOn = 'task/completed';
                            continue;
                        }
                        return;
                    }
                }
                if (latest && !terminal.includes(latest.status)) {
                    // 等待在途评审卡是上游事实等待，不消耗 V 零产出预算。
                    orch.stallCount = 0;
                    this.onOrchChange?.();
                    return;
                }
                if (latest && terminal.includes(latest.status)) {
                    {
                        const action = nextContractAction({ board: state, cursor: orch }, chainId);
                        if (action.kind === 'coordinate'
                            && action.reason === 'current-review-open'
                            && latest.status === 'done') {
                            const outcome = await handleReviewCompletion({ kanban: this.kanban, configProvider: this.configProvider }, chainId, orch, latest, state);
                            if (outcome === 'advanced') {
                                orch.phase = this.advance(orch.phase);
                                orch.waitingOn = 'task/completed';
                                continue;
                            }
                            return;
                        }
                        if (action.kind !== 'coordinate' || action.reason !== 'review-accepted') {
                            const recorded = state.events.find(event => event.chainId === chainId
                                && event.taskId === latest.id
                                && event.kind === 'contract/review-recorded'
                                && typeof event.payload['review'] === 'object'
                                && event.payload['review'] !== null);
                            const reasonKind = recorded
                                ? recorded.payload['review'].reasonKind
                                : undefined;
                            const expectedFailures = orch.phase === 'pt'
                                ? ['plan-failure'] : ['implementation-failure', 'method-revision'];
                            if (recorded && typeof reasonKind === 'string' && expectedFailures.includes(reasonKind)) {
                                const outcome = await handleReviewCompletion({ kanban: this.kanban, configProvider: this.configProvider }, chainId, orch, latest, state);
                                if (outcome === 'advanced') {
                                    orch.phase = this.advance(orch.phase);
                                    orch.waitingOn = 'task/completed';
                                    continue;
                                }
                            }
                            return;
                        }
                        if (orch.phase === 'dt') {
                            const finalDTaskId = acceptedDeliveryReviewTarget(state, chainId, latest.id);
                            if (!finalDTaskId)
                                return;
                            // Task 8A: a chain with mandatory human acceptance scenarios waits
                            // for the human after the DT acceptance instead of creating W3.
                            const requested = await this.requestHumanAcceptanceIfNeeded(state, chainId, latest.id, finalDTaskId);
                            if (requested) {
                                orch.phase = 'dt';
                                orch.waitingOn = 'acceptance/requested';
                                orch.stallCount = 0;
                                this.onOrchChange?.();
                                return;
                            }
                        }
                        orch.phase = this.advance(orch.phase);
                        orch.waitingOn = 'task/completed';
                        continue;
                    }
                }
                // 无评审卡 → 建卡（走下方通用建卡路径，但建卡后不推进 phase）
            }
            // 幂等：当前 phase 期望卡（R20_PHASE_EXPECT 匹配 assignee+mode）已存在且未终态 → 不重复建卡直接待命
            // （防插件重启后重复建卡、V 一轮连发多卡）。
            const receipt = [...state.runtime.phaseCards.values()]
                .filter(value => value.target.chainId === chainId && value.target.phase === orch.phase)
                .sort((a, b) => a.phaseRevision - b.phaseRevision)
                .at(-1);
            const existing = chainTasks.find(t => t.id === receipt?.taskId && !isVoidReview(t, state.events));
            if (existing && orch.phase !== 'pt' && orch.phase !== 'dt') {
                if (!terminal.includes(existing.status)) {
                    // V2 phase must not leave an admitted card before it has a terminal
                    // delivery. Advancing here made downstream phases open rounds with
                    // no parent delivery and produced DT/W3 create-failed loops.
                    orch.waitingOn = 'task/completed';
                    orch.stallCount = 0;
                    orch.receiptReconciles = 0;
                    orch.receiptReconcilePhase = undefined;
                    this.onOrchChange?.();
                    return;
                }
                orch.phase = this.advance(orch.phase);
                orch.waitingOn = 'task/completed';
                orch.stallCount = 0;
                orch.receiptReconciles = 0;
                orch.receiptReconcilePhase = undefined;
                this.onOrchChange?.();
                continue;
            }
            if (existing && !terminal.includes(existing.status)) {
                orch.stallCount = 0;
                orch.receiptReconciles = 0;
                orch.receiptReconcilePhase = undefined;
                this.onOrchChange?.();
                return;
            }
            // 语义父任务：从链上已终态任务推断当前阶段的输入来源（如 pt→p、w2→p、d→w2、dt→d），
            // 使 V 建卡显式携带 parents；即便 V 漏填，createTask 兜底也会自动补上（双保险）。
            const action = nextContractAction({ board: state, cursor: orch }, chainId);
            if (action) {
                if (action.kind === 'wait') {
                    orch.waitingOn = 'task/completed';
                    orch.stallCount = 0;
                    this.onOrchChange?.();
                    return;
                }
                if (action.kind === 'coordinate') {
                    if (action.nextPhase && (action.reason === 'phase-complete'
                        || action.reason === 'pt-not-required' || action.reason === 'review-accepted')) {
                        orch.phase = action.nextPhase;
                        orch.waitingOn = 'task/completed';
                        orch.stallCount = 0;
                        this.onOrchChange?.();
                        continue;
                    }
                    // A coordinate action means the server is waiting on a fact it
                    // already owns (human acceptance, plan adoption, review
                    // materialization). Re-asking the model cannot change that fact.
                    orch.waitingOn = action.reason;
                    orch.stallCount = 0;
                    this.onOrchChange?.();
                    return;
                }
            }
            let parents = action?.kind === 'create' && action.phase === orch.phase
                ? [...action.parentIds]
                : resolveTaskParents(state.tasks.values(), chainId, expect.assignee, expect.mode);
            if (orch.phase === 'w3' && chain.executionContractVersion === 2) {
                // W3 after a D rework: the plain resolver returns every terminal D, and the
                // publication gate requires exactly one final D. The final D is the one
                // with an accepted delivery review; without that proof the W3 stays unbuilt.
                const selected = w3ParentsWithFinalD(state, chainId, parents);
                if (selected.ok) {
                    parents = selected.parents;
                }
                else {
                    // No unique final D: refuse to build a W3 that the publication gate
                    // would reject, and leave the reason visible on the chain.
                    if (parents[0] && parents.some(parentId => state.tasks.get(parentId)?.assignee === 'd')) {
                        await this.kanban.comment(parents[0], `[w3-final-d-unresolved] 无法确定唯一最终 D 父卡（${selected.reason}）；未创建 W3。请先完成或澄清 D 返工的接受评审。`, 'system');
                    }
                    orch.stallCount = 0;
                    this.onOrchChange?.();
                    return;
                }
            }
            // 前置校验（上游对下游负责，举一反三）：建下游卡前确认各语义父卡已交付其阶段关键交付物
            // （如 D 依赖 W2 的 kb_url+page_path）。父卡能到此步必然终态（done/archived）——completeTask
            // 交付契约闸已对所有 actor（含 human 强制收尾）在完成时拦截（缺交付物会先被标 blocked，
            // 不会被 resolve 成父卡），故此处仅剩 legacy（改闸前已落盘的 done-but-missing）。done 不可变、
            // 不能重标 blocked，发 system 评论记录断裂并停住：不建下游卡、不推进 phase，避免拖到下游执行时才报错。
            // 透传当前 baseUrl（local 模式为 '' → strict local 分支认可 kb_url="" 交付）；
            // wikiVault?. 防护测试 stub（getEffective() 返回 {} 时回退 undefined=宽松，行为同旧）。
            const missingParents = missingParentDelivery(state, parents, this.configProvider.getEffective().wikiVault?.baseUrl);
            if (missingParents.length > 0) {
                for (const mp of missingParents) {
                    await this.kanban.comment(mp.taskId, `[delivery-required] 上游 ${mp.assignee}/${mp.mode} 缺关键交付物：${mp.missing.join(', ')}，下游 ${expect.assignee}/${expect.mode} 卡未创建，请补交交付物或人工处理。`, 'system');
                }
                orch.stallCount = 0;
                this.onOrchChange?.();
                return;
            }
            // PT 阶段注入 P 判定需要计划评审的理由（供 V 写入 PT 卡 body 引用评审上下文）
            const ptReason = orch.phase === 'pt' ? extractPtReason(state, chainId) : '';
            // Task 4 / R13: an adopted V2 chain only accepts a stage card under a
            // server-issued phase admission, and the admission needs a live
            // orchestration round with an active attempt. Opening a round does not
            // establish a host execution identity; admission remains unavailable
            // until the host activates an attempt with its actual execution facts.
            if (chain.executionContractVersion === 2 && state.runtime.adoptedChains.has(chain.id)) {
                await this.openOrchestrationRound(chainId, orch.phase);
                state = await readBoardSnapshotAsync(this.kanban);
                if (state.runtime.currentByTarget.get(runtimeTargetKey({ kind: 'orchestration', chainId, phase: orch.phase }))?.interruptionId) {
                    orch.stallCount = 0;
                    this.onOrchChange?.();
                    return;
                }
            }
            // The board can change while the orchestration round is being opened.
            // Never ask V to create a card from a stale parent set or stale phase
            // expectation; re-evaluate the fresh facts instead of consuming stall.
            const refreshedAction = nextContractAction({ board: state, cursor: orch }, chainId);
            const refreshedMissing = refreshedAction.kind === 'create'
                ? missingParentDelivery(state, [...refreshedAction.parentIds], this.configProvider.getEffective().wikiVault?.baseUrl)
                : [];
            if (!matchesPlannedCreate(refreshedAction, orch.phase, parents) || refreshedMissing.length > 0) {
                orch.stallCount = 0;
                this.onOrchChange?.();
                continue;
            }
            // 2026-09-03 P/PT 定位决议：D 卡创建上下文注入 PT pass 留档的非阻塞建议（评审遗留建议随卡传递）。
            const ptSuggestions = orch.phase === 'd' ? extractPtPassSuggestions(state, chainId) : [];
            const context = buildV2VContext({
                state,
                chainId,
                phase: orch.phase,
                expect,
                parents,
                specCard,
                orch,
                configProvider: this.configProvider,
                ptReason,
                ptSuggestions,
            });
            let agent = null;
            let turnError = null;
            let sessionProducedOutput = false;
            try {
                const resumedSession = Boolean(orch.sessionId);
                agent = await getVAgent({
                    ctx: this.ctx, kanban: this.kanban, agents: this.agents, configProvider: this.configProvider,
                    defaultModel: this.defaultModel, wiki: this.wiki,
                    onSessionId: sessionId => { orch.sessionId = sessionId; this.onOrchChange?.(); },
                }, orch);
                const canInspectSession = agent.session?.events !== undefined || typeof agent.session?.snapshotEvents === 'function';
                const priorEvents = sessionEventsOf(agent);
                const beforeEvents = priorEvents.length;
                const persistedTurnEnded = priorEvents.some(event => String(event['type'] ?? '') === 'session/end-seed');
                agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: context }], source: { kind: 'user' } });
                await agent.whenIdle();
                const afterEvents = sessionEventsOf(agent).slice(beforeEvents);
                sessionProducedOutput = afterEvents.some(event => {
                    const type = String(event['type'] ?? '');
                    return type === 'assistant/message' || type === 'tool/call';
                });
                if (resumedSession && canInspectSession && persistedTurnEnded && !sessionProducedOutput) {
                    // A resumed V session can be returned by Host after its persisted
                    // turn stream has ended. Treating that as an ordinary zero-output
                    // stall retries the same dead session forever. Clear the incarnation
                    // so the next bounded wake creates a fresh V session from board state.
                    console.error('[dsh-swarm][debug] V followup produced no assistant/tool output; abandoning stale session=' + String(orch.sessionId));
                    orch.sessionId = null;
                    this.onOrchChange?.();
                }
            }
            catch (err) {
                // 防线④：异常收场 = 本轮零产出的一种形态（2026-09-04 mtmgp81q：异常逃出本函数
                // 被 dispatcher 吞掉，stall 计数整段被跳过 → 链静默死锁）。在此并入 stall 计数。
                // getVAgent 也纳入——preset mount fail-fast / resume live 冲突等「获取会话失败」
                // 与 turn 执行异常同收场（计 stall → scheduleRewake → 超限 [create-failed] + blockChain）。
                turnError = err;
                console.error('[dsh-swarm][debug] V turn error (treated as zero-output) chain=' + chainId + ' phase=' + orch.phase + ': ' + String(err));
            }
            // A tool result can be lost after the atomic card/receipt commit.
            // Re-read the authority even when the V turn ended with an error.
            const committedState = await readBoardSnapshotAsync(this.kanban);
            const committedReceipt = committedState && [...committedState.runtime.phaseCards.values()]
                .some(value => {
                const task = committedState.tasks.get(value.taskId);
                return value.target.chainId === chainId && value.target.phase === orch.phase
                    && task !== undefined && !isReplacedTask(task) && !isVoidReview(task, committedState.events);
            });
            // 配置错 fail-fast（P0-4）：模型/effort/模板变量错误重派必撞同一错误——本轮直接链级 block，
            // 不重试、不 rewake；transient 中断 attempt 等待人工继续；unknown 仍走下方既有 stall 路径。
            const turnAbort = turnError
                ? { code: turnError.code ?? null, message: String(turnError) }
                : agent ? lastTurnErrorOf(agent) : null;
            const configError = turnAbort && classifyTurnError(turnAbort.code, turnAbort.message) === 'config' ? turnAbort : null;
            if (configError && !committedReceipt) {
                const detail = (configError.code ?? 'UNKNOWN') + ': ' + (configError.message || 'unknown turn error');
                console.error('[dsh-swarm][debug] V config error (fail-fast) chain=' + chainId + ' phase=' + orch.phase + ': ' + detail);
                const pending = this.rewakeTimers.get(chainId);
                if (pending) {
                    clearTimeout(pending);
                    this.rewakeTimers.delete(chainId);
                }
                try {
                    const blocked = await this.kanban.blockStalledPhase(chainId, committedState, `[config-error] 阶段 ${orch.phase} 编排会话 turn 中止（配置类，已停止重试）: ${detail}。`
                        + describeConfigError(configError.code, configError.message));
                    if (!blocked)
                        this.scheduleRewake(chainId, 1, true);
                }
                catch (err) {
                    console.error('[dsh-swarm][debug] blockChain failed chain=' + chainId + ': ' + String(err));
                }
                return;
            }
            if (committedState && !committedReceipt && turnAbort && classifyTurnError(turnAbort.code, turnAbort.message) === 'transient') {
                const target = { kind: 'orchestration', chainId, phase: orch.phase };
                const current = committedState.runtime.currentByTarget.get(runtimeTargetKey(target));
                const identity = [...committedState.runtime.attempts.values()].find(attempt => attempt.identity.roundId === current?.roundId && attempt.identity.attemptId === current?.attemptId
                    && runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target))?.identity ?? null;
                if (!current?.interruptionId)
                    await this.kanban.interruptRuntime(identity, {
                        id: randomUUID(), identity, target, code: 'model-unavailable', category: 'environment-unavailable',
                        source: 'host', confidence: 'verified', detail: turnAbort.message.slice(0, 2000), evidenceRefs: [],
                    });
                return;
            }
            // 宿主形态防御：session.events 缺失（undefined/非数组）时留痕，随零产出语义计 stall。
            if (!turnError && agent !== null && !Array.isArray(agent.session?.events) && typeof agent.session?.snapshotEvents !== 'function') {
                console.error('[dsh-swarm][debug] 宿主会话事件缺失（形态异常），按零产出处理 chain=' + chainId + ' phase=' + orch.phase + ' sessionId=' + String(orch.sessionId));
            }
            // 建卡失败防护：V 本轮未产生期望卡（assignee+mode 不匹配）→ 记 stall 轮次并自动再唤醒
            // 重试（≤3 次，间隔 5s/10s/15s 递增——覆盖采样波动/瞬时故障，2026-09-02 倒计时链实测：V 首轮
            // 只出文本不调工具、第二轮重放即正常建卡）；超过上限 → 放弃：在链上锚点卡（最近终态卡，无则
            // 最新卡）发 [create-failed] system 评论显形（幂等：已有该评论则不再发）+ blockChain 链级终态
            // blocked（防线A：零任务链也有数据侧终态，人工恢复=kanban_reopen_chain）。零任务无锚点可评论 →
            // 落 console.error（无任务卡载体，auditWarning 语义不符不用），orchestration.json 已留 stallCount。
            const created = committedReceipt;
            if (!created) {
                // 2026-09-22：标记集扩展 from-security-guard（安全护栏合成拒答与语义缓存同族——
                // guard 拒答被语义缓存收录后，语义相近的新任务 prompt 全部命中回放）。
                const guardReplay = !turnError && agent !== null && sessionEventsOf(agent).some((e) => replayModel(e) === 'from-cache' || replayModel(e) === 'from-security-guard');
                if (guardReplay) {
                    console.error('[dsh-swarm][debug] V turn synthesized by gateway (from-cache/from-security-guard, usage=0) chain=' + chainId + ' phase=' + orch.phase + ' — 缓存/护栏污染嫌疑，按零产出计 stall');
                }
                const outcome = agent
                    ? toolCallOutcome(sessionEventsOf(agent), new Set(['kanban_create']))
                    : { kind: 'unknown' };
                const cause = classifyCreateFailure({ hasSession: agent !== null, outcome, turnError: turnAbort });
                // 建卡调用已发出但回执不可读：卡可能已原子落库。先查账，不把它
                // 当作模型零产出消耗 stall；有界重读后仍无回执才进入普通失败预算。
                if (cause.kind === 'receipt-unknown') {
                    const prior = orch.receiptReconcilePhase === orch.phase ? (orch.receiptReconciles ?? 0) : 0;
                    const reconciled = prior + 1;
                    if (reconciled <= VOrchestrator.RECEIPT_RECONCILE_LIMIT) {
                        orch.receiptReconciles = reconciled;
                        orch.receiptReconcilePhase = orch.phase;
                        this.scheduleReceiptReconcile(chainId);
                        this.onOrchChange?.();
                        return;
                    }
                }
                const committedAction = nextContractAction({ board: committedState, cursor: orch }, chainId);
                const freshParents = resolveTaskParents(committedState.tasks.values(), chainId, expect.assignee, expect.mode);
                let committedParentUnresolved = false;
                if (orch.phase === 'w3' && chain.executionContractVersion === 2) {
                    committedParentUnresolved = !w3ParentsWithFinalD(committedState, chainId, freshParents).ok;
                }
                const committedMissing = missingParentDelivery(committedState, parents, this.configProvider.getEffective().wikiVault?.baseUrl);
                const upstreamWait = committedAction.kind === 'wait' && UPSTREAM_WAIT_REASONS.has(committedAction.reason);
                const parentFactChanged = committedParentUnresolved
                    || upstreamWait
                    || (committedAction.kind === 'create' && committedAction.phase === orch.phase
                        && !sameParentIds(committedAction.parentIds, parents))
                    || committedMissing.length > 0;
                if (parentFactChanged) {
                    // A parent completion or other phase fact won the race while V was
                    // running. The turn did not fail against the current expectation.
                    orch.stallCount = 0;
                    orch.receiptReconciles = 0;
                    orch.receiptReconcilePhase = undefined;
                    this.onOrchChange?.();
                    continue;
                }
                orch.stallCount = (orch.stallCount ?? 0) + 1;
                if (orch.stallCount > VOrchestrator.STALL_REWAKE_LIMIT) {
                    const freshChainTasks = [...committedState.tasks.values()]
                        .filter((t) => t.chainId === chainId && !isReplacedTask(t));
                    const anchor = freshChainTasks.filter((t) => terminal.includes(t.status)).at(-1) ?? freshChainTasks.at(-1);
                    try {
                        const blocked = await this.kanban.blockStalledPhase(chainId, committedState, `[create-failed] 阶段 ${orch.phase} 连续 ${orch.stallCount} 轮建卡未产生期望卡（assignee=${expect.assignee}, mode=${expect.mode}），已自动重试 ${VOrchestrator.STALL_REWAKE_LIMIT} 次；原因：${cause.detail}`, anchor?.id);
                        if (blocked && !anchor) {
                            console.error(`[dsh-swarm][debug] V create-failed (zero tasks, no anchor card to comment): chain=${chainId} phase=${orch.phase} stallCount=${orch.stallCount} — 已置链级 blocked（防线A）`);
                        }
                        if (!blocked) {
                            orch.stallCount = 0;
                            this.scheduleRewake(chainId, 1, true);
                        }
                    }
                    catch (err) {
                        console.error('[dsh-swarm][debug] blockChain failed chain=' + chainId + ': ' + String(err));
                    }
                    this.onOrchChange?.();
                    return;
                }
                this.scheduleRewake(chainId, orch.stallCount);
                this.onOrchChange?.();
                return;
            }
            orch.stallCount = 0;
            orch.receiptReconciles = 0;
            orch.receiptReconcilePhase = undefined;
            if (created) {
                // 评审阶段（pt/dt）：建卡后不推进 phase（等评审 verdict 分流，pass 才推进）；
                // 普通阶段：建卡后推进 phase（生产上由 task/completed 事件串行唤醒下一阶段）。
                if (orch.phase !== 'pt' && orch.phase !== 'dt') {
                    orch.phase = this.advance(orch.phase);
                }
                orch.waitingOn = 'task/completed';
            }
            this.onOrchChange?.();
            // 建卡后停止本轮，等本阶段完成事件推进下一阶段（不跨阶段并行建卡）
            return;
        }
    }
    advance(phase) {
        const i = R20_PHASE_ORDER.indexOf(phase);
        return R20_PHASE_ORDER[Math.min(i + 1, R20_PHASE_ORDER.length - 1)];
    }
    /**
     * Open the orchestration round of the current phase.
     *
     * A stage card on an adopted V2 chain is only created under a server-issued
     * phase admission, and that admission requires a live orchestration round
     * with an active attempt. The orchestration layer owns that round, so it
     * opens it here — before V is asked to create the card — instead of
     * leaving the create without an admission.
     *
     * A round that already exists is reused, and a round whose attempt already
     * ended is not revived: the interrupted round keeps its own state and the
     * user decides how to continue it.
     */
    async openOrchestrationRound(chainId, phase) {
        const target = { kind: 'orchestration', chainId, phase };
        const key = runtimeTargetKey(target);
        let state = await readBoardSnapshotAsync(this.kanban);
        // The previous phase's orchestration attempt is settled when the chain
        // moves on. Otherwise it stays active for the rest of the chain and the
        // stage-card admission could be issued for the wrong phase.
        await this.settlePreviousOrchestrationPhase(chainId, phase, state);
        state = await readBoardSnapshotAsync(this.kanban);
        const current = state.runtime.currentByTarget.get(key);
        if (current?.interruptionId)
            return;
        if (!current) {
            await this.kanban.openRuntimeRound(target);
        }
        // An active attempt must come from the host execution boundary. Creating
        // one here would fabricate turn, step and sequence and authorize cards
        // before the host has supplied an execution identity.
    }
    /**
     * Settle the orchestration attempts of the phases this chain already left.
     *
     * Only a phase the chain has actually moved past is settled: the attempt of
     * the current phase and of any phase that comes after it stays untouched.
     */
    async settlePreviousOrchestrationPhase(chainId, phase, state) {
        const order = R20_PHASE_ORDER;
        const currentIndex = order.indexOf(phase);
        if (currentIndex < 0)
            return;
        for (const [key, current] of state.runtime.currentByTarget) {
            if (current.interruptionId || !current.attemptId)
                continue;
            let parsed;
            try {
                parsed = JSON.parse(key);
            }
            catch {
                continue;
            }
            if (!Array.isArray(parsed) || parsed[0] !== 'orchestration' || parsed[1] !== chainId)
                continue;
            const otherPhase = String(parsed[2] ?? '');
            const otherIndex = order.indexOf(otherPhase);
            if (otherIndex < 0 || otherIndex >= currentIndex)
                continue;
            const attempt = [...state.runtime.attempts.values()].find(value => value.identity.target.kind === 'orchestration'
                && value.identity.target.chainId === chainId
                && value.identity.target.phase === otherPhase
                && value.identity.roundId === current.roundId
                && value.identity.attemptId === current.attemptId);
            if (!attempt || attempt.status === 'settled')
                continue;
            await this.kanban.settleRuntimeAttempt(attempt.identity, 'success', []);
        }
    }
}
