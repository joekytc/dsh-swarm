import { publicationAction } from '../domain/kanban-recovery.js';
import { pendingGreenRecords } from '../domain/contract-budget.js';
import { approvedRepoBindings, greenSelectionIssue, resolveContract, scopeNotice } from '../domain/contract-policy.js';
import { canonicalizeAuthorizationPath } from './target-repo.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { emptyContractIndex } from '../domain/contract-projection.js';
import { wPublicationPhase } from '../domain/review-target.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { currentReviewDeliveryCommit, latestGreenEvidence, redExecutionHistory, redExecutionSummary, reviewDeliveryTarget, reviewOutputRestricted, selectCurrentReviewEvidence, } from '../domain/current-review-evidence.js';
import { recentRejections, } from '../domain/role-contract.js';
function fail(code, paths, message) {
    return { ok: false, code, paths, message };
}
/** Incomplete legacy projections are absence of evidence, never fabricated successful fields. */
function persistedContractIndex(state) {
    const candidate = state.contracts;
    if (!candidate)
        return emptyContractIndex();
    const base = emptyContractIndex();
    return {
        ...base,
        ...candidate,
        revisionRequests: candidate.revisionRequests instanceof Map ? candidate.revisionRequests : base.revisionRequests,
        planProposals: candidate.planProposals instanceof Map ? candidate.planProposals : base.planProposals,
        planAdoptions: candidate.planAdoptions instanceof Map ? candidate.planAdoptions : base.planAdoptions,
        revisionApprovals: candidate.revisionApprovals instanceof Map ? candidate.revisionApprovals : base.revisionApprovals,
        policies: candidate.policies instanceof Map ? candidate.policies : base.policies,
        plans: candidate.plans instanceof Map ? candidate.plans : base.plans,
        approvals: candidate.approvals instanceof Map ? candidate.approvals : base.approvals,
        active: candidate.active instanceof Map ? candidate.active : base.active,
        runs: candidate.runs instanceof Map ? candidate.runs : base.runs,
        assessments: candidate.assessments instanceof Map ? candidate.assessments : base.assessments,
        consumedApprovals: candidate.consumedApprovals instanceof Map ? candidate.consumedApprovals : base.consumedApprovals,
        failureLedger: candidate.failureLedger instanceof Map ? candidate.failureLedger : base.failureLedger,
        budgetLimits: candidate.budgetLimits instanceof Map ? candidate.budgetLimits : base.budgetLimits,
        obligationBindings: candidate.obligationBindings instanceof Map ? candidate.obligationBindings : base.obligationBindings,
        revisionCandidates: candidate.revisionCandidates instanceof Map ? candidate.revisionCandidates : base.revisionCandidates,
        recoveries: candidate.recoveries instanceof Map ? candidate.recoveries : base.recoveries,
        reviews: candidate.reviews instanceof Map ? candidate.reviews : base.reviews,
        publications: candidate.publications instanceof Map ? candidate.publications : base.publications,
        pendingRuns: candidate.pendingRuns instanceof Map ? candidate.pendingRuns : base.pendingRuns,
        pendingPublications: candidate.pendingPublications instanceof Map ? candidate.pendingPublications : base.pendingPublications,
        technicalRecoveries: candidate.technicalRecoveries instanceof Map ? candidate.technicalRecoveries : base.technicalRecoveries,
    };
}
function multiRepoContextFields(policy, state, task) {
    const additionalRepos = approvedRepoBindings(policy).slice(1).map(binding => ({
        ...binding,
        repoDir: canonicalizeAuthorizationPath(binding.repoDir),
        ...(binding.executionDir ? { executionDir: canonicalizeAuthorizationPath(binding.executionDir) } : {}),
    }));
    if (!additionalRepos.length)
        return {};
    const fields = { additionalRepos, canonicalizeRepoDir: canonicalizeAuthorizationPath };
    if (task.assignee !== 'd')
        return fields;
    const worktreeFor = (repoDir) => {
        if (!state.runtime?.deliveryAnchors)
            return null;
        const anchor = deliveryAnchorForRepo(state.runtime, task.id, repoDir, (left, right) => canonicalizeAuthorizationPath(left) === right);
        if (!anchor?.repoDir || anchor.taskId !== task.id || anchor.chainId !== task.chainId || !anchor.worktreeDir)
            return null;
        return canonicalizeAuthorizationPath(anchor.worktreeDir);
    };
    return {
        ...fields,
        deliveryWorktrees: {
            primary: worktreeFor(canonicalizeAuthorizationPath(policy.repo.repoDir)),
            additional: additionalRepos.map(repo => worktreeFor(repo.repoDir)),
        },
    };
}
function currentDeliveryFields(state, target, policy) {
    if (target.kind !== 'delivery' || !policy.additionalRepos?.length)
        return {};
    const entries = state.handoffs.get(target.taskId)?.metadata?.['additional_deliveries'];
    if (!Array.isArray(entries))
        return {};
    return {
        currentAdditionalDeliveries: entries.map(entry => isRecord(entry) ? {
            repo: entry['repo'], commit_hash: entry['commit_hash'], branch: entry['branch'], worktree_dir: entry['worktree_dir'],
        } : null),
    };
}
/** Read a trusted review context without mutating projected task state. */
export function resolveReviewDeliveryContext(state, task, role) {
    const contracts = persistedContractIndex(state);
    const current = resolveCurrentReviewTarget(state, task, role);
    if (!('target' in current)) {
        return null;
    }
    if (role === 'pt' && current.target.kind !== 'plan')
        return null;
    if (role === 'dt' && current.target.kind !== 'delivery')
        return null;
    const planKey = `${current.target.planRef.id}:${current.target.planRef.revision}`;
    const plan = contracts.plans.get(planKey);
    const policyKey = `${current.target.policyRef.id}:${current.target.policyRef.revision}`;
    const policy = contracts.policies.get(policyKey);
    if (!plan || !policy)
        return null;
    return {
        phase: role,
        items: plan.body.items,
        featurePushRequired: policy.body.featurePushRequired,
        ...multiRepoContextFields(policy.body, state, task),
        ...currentDeliveryFields(state, current.target, policy.body),
        currentTarget: {
            taskId: current.target.taskId,
            policyRef: current.target.policyRef,
            planRef: current.target.planRef,
            codeDigest: current.target.kind === 'delivery' ? current.target.codeDigest : null,
        },
    };
}
/**
 * The D delivery context for the shared role contract.
 *
 * The D receiver must validate its delivery against the same descriptor the
 * prompt was rendered from, so the items, the push requirement and the
 * fallback-evidence requirement all come from the persisted active contract —
 * never from the delivery itself.
 */
export function resolveDeliveryContractContext(state, task) {
    const contracts = persistedContractIndex(state);
    const resolved = resolveContract(contracts, task.chainId);
    if (!resolved.ok)
        return null;
    const fallbackRequired = contracts?.technicalRecoveries.has(task.chainId) ? true : undefined;
    return {
        phase: 'd',
        items: resolved.value.plan?.body.items ?? [],
        selectionIssue: greenSelectionIssue(resolved.value.plan?.body.items ?? [], resolved.value.policy.body),
        featurePushRequired: resolved.value.policy.body.featurePushRequired,
        ...(fallbackRequired ? { fallbackEvidenceRequired: true } : {}),
        ...multiRepoContextFields(resolved.value.policy.body, state, task),
    };
}
export function roleForTask(state, task) {
    if (task.assignee === 'w')
        return wPublicationPhase(state, task) === 'w3' ? 'w3' : 'w2';
    return task.assignee;
}
function scenarioFor(task, state, resumeOverride) {
    const reworkParent = task.parents
        .map(parentId => state.tasks.get(parentId))
        .find(parent => parent?.reworkOfTaskId || parent?.reworkReviewTaskId);
    const rework = Boolean(task.reworkOfTaskId || task.reworkReviewTaskId || reworkParent);
    const recoveryHistory = Boolean(task.replacementOfTaskId) || state.events.some(event => event.taskId === task.id
        && (event.kind === 'task/blocked' || event.kind === 'task/failed' || event.kind === 'runtime/continue-requested'));
    if (resumeOverride !== undefined) {
        // A claim alone starts the first prompt; an earlier stop remains a recovery
        // scenario even when the durable model session must be created afresh.
        return resumeOverride || recoveryHistory ? 'resume' : rework ? 'rework' : 'initial';
    }
    const priorClaim = state.events.some(event => event.taskId === task.id
        && (event.kind === 'task/claimed' || event.kind === 'task/blocked' || event.kind === 'task/failed'));
    if (priorClaim)
        return 'resume';
    return rework ? 'rework' : 'initial';
}
function text(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function entry(id, value, sourceRefs, producer, status = 'current') {
    return { id, text: value, sourceRefs, producer, status };
}
function developerExecutionEntries(contracts, task, policyRef, planRef, items) {
    const unresolved = pendingGreenRecords(contracts, task);
    const latest = latestGreenEvidence(contracts, task, policyRef, planRef);
    const policyDigest = canonicalDigest(policyRef);
    const planDigest = canonicalDigest(planRef);
    const docs = [...contracts.docsVerifications.values()].filter(record => record.chainId === task.chainId && record.taskId === task.id
        && canonicalDigest(record.policyRef) === policyDigest && canonicalDigest(record.planRef) === planDigest);
    const pendingItems = new Set();
    let verificationHint = 'kanban_verify 验证，完成自动绑定 greenRunRef。';
    const entries = unresolved.map(pending => {
        const { requestId, itemId } = pending.request.request;
        pendingItems.add(itemId);
        const reference = `request:${requestId}`;
        return entry(reference, `GREEN item=${itemId} requestId=${requestId} checkpoint=${pending.state}；等待原请求结果或由系统对账，不得重复启动或提交。`, [reference], 'system');
    });
    for (const item of items) {
        if (item.method === 'docs-only') {
            const record = docs.filter(value => value.itemId === item.id).at(-1);
            entries.push(record
                ? entry(`docs:${item.id}`, `DOCS item=${item.id} recordId=${record.id} category=${record.category}；记录不代表当前版本可交付。`, [`docs:${record.id}`], 'system')
                : entry(`docs:${item.id}`, `DOCS item=${item.id} status=missing；按采纳计划完成文档验证记录。`, [`plan:${planRef.id}`], 'system'));
            continue;
        }
        if (item.method !== 'automated' || pendingItems.has(item.id))
            continue;
        const evidence = latest.get(item.id);
        const label = `GREEN item=${item.id}`;
        if (!evidence) {
            entries.push(entry(`green:${item.id}`, `${label} status=missing ${verificationHint}`.trim(), [`plan:${planRef.id}`], 'system'));
            verificationHint = '';
            continue;
        }
        const { run, assessment, stale } = evidence;
        const category = stale ? 'stale' : assessment?.producer === 'system-adapter' && assessment.authorSessionId === run.sessionId
            ? assessment.category : 'unconfirmed';
        entries.push(entry(`green:${item.id}`, `${label} runId=${run.id} assessment=${category}；核对版本和证据，记录不代表当前版本可交付。`, [`run:${run.id}`], 'system'));
    }
    return entries;
}
function runnerConstraintSummary(policy) {
    if (policy.runnerConstraints.length === 0)
        return 'none declared';
    return policy.runnerConstraints.map((value, index) => {
        const kind = policy.runnerConstraintKinds?.[index] ?? 'user-requirement';
        return `${index + 1}. ${kind}: ${value}`;
    }).join('\n');
}
/**
 * The approved acceptance targets and their verification requirements.
 *
 * A role used to receive only the policy label, so a delivery that had to name
 * the target it satisfied had no id to name and was refused for it. The digest
 * already proves which body this is, so the payload only has to carry the ids,
 * the acceptance text and the layer each target must be verified at.
 */
function policyTargetSummary(policy) {
    const targets = policy.targets.length === 0
        ? 'none declared'
        : policy.targets
            .map(target => `- ${target.id}=${target.text}${target.mandatory ? ' (mandatory)' : ''}`)
            .join('\n');
    const verification = policy.verificationRequirements.length === 0
        ? 'none declared'
        : policy.verificationRequirements
            .map(requirement => `- targetId=${requirement.targetId}; layer=${requirement.layer}`
            + (requirement.scope ? `; scope=${JSON.stringify(requirement.scope)}` : ''))
            .join('\n');
    return `approved targets:\n${targets}\nverification requirements:\n${verification}`;
}
/**
 * The adopted/proposed plan as one semantic line.
 *
 * The plan body reached the model as `body={"policyRef":…}` — 722–734 characters
 * of JSON whose only actionable content (target, method, layer, command) is four
 * short tokens. The digest in the same line already proves which body this is,
 * so the payload only has to name what must be executed.
 */
function planSummary(plan, withAssertions = false) {
    if (plan.items.length === 0)
        return 'items=none declared';
    const described = plan.items.map(item => {
        const command = [item.runner ?? '', ...item.argv].filter(part => part.length > 0).join(' ');
        const targets = item.targetIds.length > 0 ? item.targetIds.join('+') : 'no-target';
        // The plan review needs the assertions it is reviewing; a delivery role only
        // needs what to execute, so the assertion text stays on the PT line alone.
        const assertions = withAssertions && item.expectedAssertions.length > 0
            ? ` / assertions: ${item.expectedAssertions.join(' | ')}` : '';
        return `${item.id}: ${targets} / ${item.method} / ${item.layer}`
            + (command.length > 0 ? ` / ${command}` : '') + assertions;
    });
    return `items=${plan.items.length} (` + described.join('; ') + ')';
}
/**
 * The payload of an approved revision, as semantics instead of JSON.
 *
 * This line used to carry five `JSON.stringify` dumps (targets,
 * verificationRequirements, dependencyGrants, environmentEffects, plan.body) —
 * the same anti-pattern the plan/policy lines dropped: the digests in the same
 * line already prove *which* body this is, so the payload only has to say what
 * the role must now execute. Serialized bodies also made the line unbounded,
 * which is how a single prompt line reached four figures.
 *
 * Dependency grants and environment effects have no compact projection yet, so
 * they are reported as a count plus their ids — never as a serialized body.
 */
function revisionPayloadSummary(policy, plan) {
    const grants = policy.dependencyGrants.length === 0
        ? '依赖授权 none declared'
        : `依赖授权 ${policy.dependencyGrants.length} 项：`
            + policy.dependencyGrants.map(grant => `${grant.name}@${grant.requestedRange} (${grant.scope})`).join(', ');
    const effects = policy.environmentEffects.length === 0
        ? '环境影响 none declared'
        : `环境影响 ${policy.environmentEffects.length} 项：${policy.environmentEffects.join(', ')}`;
    return [policyTargetSummary(policy), `生效计划：${planSummary(plan)}`, grants, effects].join('; ');
}
function sameRef(left, right) {
    if (!left || typeof left !== 'object' || Array.isArray(left)
        || !right || typeof right !== 'object' || Array.isArray(right))
        return false;
    const a = left;
    const b = right;
    return a['id'] === b['id'] && a['revision'] === b['revision'] && a['digest'] === b['digest'];
}
export function resolveCurrentReviewTarget(state, task, role) {
    const contracts = persistedContractIndex(state);
    if (!contracts)
        return fail('contract-index-missing', ['contracts'], 'Persisted contract index is unavailable');
    const active = contracts.active.get(task.chainId);
    if (!active) {
        return fail('active-contract-unavailable', ['active'], 'The approved active policy is unavailable');
    }
    if (role === 'pt' && !active.planRef) {
        const source = task.reworkOfTaskId
            ? state.tasks.get(task.reworkOfTaskId)
            : task.parents.length === 1
                ? state.tasks.get(task.parents[0])
                : undefined;
        const proposals = [...contracts.planProposals.values()].filter(value => value.chainId === task.chainId && value.producerTaskId === source?.id);
        if (proposals.length === 1 && source?.status === 'done'
            && source.assignee === 'p' && source.mode === 'openspec') {
            const proposed = proposals[0];
            return {
                target: {
                    kind: 'plan',
                    taskId: proposed.producerTaskId,
                    policyRef: proposed.plan.body.policyRef,
                    planRef: proposed.plan.ref,
                },
                refs: [proposed.plan.body.policyRef.id, proposed.plan.ref.id],
            };
        }
        return fail('active-plan-adoption-required', ['planRef'], 'PT/DT requires an adopted plan');
    }
    if (!active.planRef) {
        return fail('active-plan-adoption-required', ['planRef'], 'PT/DT requires an adopted plan');
    }
    const resolved = resolveContract(contracts, task.chainId);
    if (!resolved.ok && role === 'dt') {
        return fail('active-contract-unavailable', resolved.paths, 'The approved active policy and adopted plan are unavailable');
    }
    if (role === 'pt') {
        const source = task.reworkOfTaskId
            ? state.tasks.get(task.reworkOfTaskId)
            : task.parents.length === 1
                ? state.tasks.get(task.parents[0])
                : undefined;
        const producer = source?.id;
        const proposed = [...contracts.planProposals.values()].find(value => value.chainId === task.chainId && sameRef(value.plan.ref, active.planRef));
        if (!proposed || proposed.producerTaskId !== producer) {
            return fail('plan-producer-mismatch', ['planRef'], 'The current plan is not bound to this PT task');
        }
        const planRef = proposed.plan.ref;
        const policyRef = proposed.plan.body.policyRef;
        return {
            target: { kind: 'plan', taskId: proposed.producerTaskId, policyRef, planRef },
            refs: [policyRef.id, planRef.id],
        };
    }
    if (!resolved.ok) {
        return fail('active-contract-unavailable', resolved.paths, 'The approved active policy and adopted plan are unavailable');
    }
    const policyRef = resolved.value.policy.ref;
    const planRef = resolved.value.plan.ref;
    const sourceD = task.reworkOfTaskId
        ? state.tasks.get(task.reworkOfTaskId)
        : task.parents.length === 1
            ? state.tasks.get(task.parents[0])
            : undefined;
    if (!sourceD || sourceD.chainId !== task.chainId || sourceD.assignee !== 'd'
        || sourceD.mode !== 'execute' || sourceD.status !== 'done') {
        return fail('delivery-target-unavailable', ['taskId'], 'DT requires one completed same-chain D parent');
    }
    const deliveryCommit = state.handoffs.get(sourceD.id)?.metadata?.['commit_hash'];
    if (typeof deliveryCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(deliveryCommit)) {
        return fail('delivery-code-digest-unavailable', ['codeDigest'], 'DT requires the completed D delivery commit');
    }
    if (currentReviewDeliveryCommit(state, task.chainId, sourceD.id, policyRef, planRef) !== deliveryCommit) {
        return fail('delivery-code-digest-unavailable', ['codeDigest'], 'DT requires current, complete run evidence bound to the delivery commit');
    }
    return {
        target: { kind: 'delivery', taskId: sourceD.id, policyRef, planRef, codeDigest: deliveryCommit },
        refs: [sourceD.id, policyRef.id, planRef.id],
    };
}
function planProposalForReviewTarget(contracts, chainId, target) {
    const proposals = [...contracts.planProposals.values()].filter(proposal => proposal.chainId === chainId
        && proposal.producerTaskId === target.taskId
        && sameRef(proposal.plan.ref, target.planRef)
        && sameRef(proposal.plan.body.policyRef, target.policyRef));
    return proposals.length === 1 ? proposals[0] : null;
}
function deliveryContext(state, task, role, reviewTargetOverride, proposedPlan) {
    const contracts = persistedContractIndex(state);
    const resolved = resolveContract(contracts, task.chainId);
    if (!resolved.ok)
        return fail('active-contract-unavailable', resolved.paths, 'Current approved contract is unavailable');
    const fallbackRequired = contracts?.technicalRecoveries.has(task.chainId) ? true : undefined;
    const base = {
        phase: role,
        items: resolved.value.plan?.body.items ?? [],
        ...(role === 'p' ? { runnerConstraints: resolved.value.policy.body.runnerConstraints } : {}),
        featurePushRequired: resolved.value.policy.body.featurePushRequired,
        ...(fallbackRequired ? { fallbackEvidenceRequired: true } : {}),
        ...multiRepoContextFields(resolved.value.policy.body, state, task),
    };
    if (role === 'pt' || role === 'dt') {
        const current = reviewTargetOverride ?? resolveCurrentReviewTarget(state, task, role);
        if (!('target' in current))
            return current;
        if (role === 'pt' && current.target.kind !== 'plan') {
            return fail('review-target-kind-mismatch', ['taskId'], 'PT requires a plan review target');
        }
        if (role === 'pt' && !proposedPlan) {
            return fail('review-plan-proposal-unavailable', ['planRef'], 'PT requires the exact persisted plan proposal');
        }
        if (role === 'dt' && current.target.kind !== 'delivery') {
            return fail('review-target-kind-mismatch', ['taskId'], 'DT requires a delivery review target');
        }
        const deliveryContext = {
            ...base,
            ...currentDeliveryFields(state, current.target, resolved.value.policy.body),
            ...(role === 'pt' && proposedPlan ? { items: proposedPlan.plan.body.items } : {}),
            currentTarget: {
                taskId: current.target.taskId,
                policyRef: current.target.policyRef,
                planRef: current.target.planRef,
                codeDigest: current.target.kind === 'delivery' ? current.target.codeDigest : null,
            },
            ...(role === 'dt' && current.target.kind === 'delivery' ? {
                packageAssessmentCheck: (() => {
                    const sourceTask = current.target.taskId;
                    const handoff = state.handoffs.get(sourceTask);
                    const raw = handoff?.metadata['package_assessment'];
                    const valid = isRecord(raw) && Number.isInteger(raw['package_count'])
                        && raw['package_count'] >= 0 && text(raw['basis']) !== null;
                    const completionEvent = state.events.find(event => event.kind === 'task/completed' && event.taskId === sourceTask);
                    return {
                        count: valid ? raw['package_count'] : null,
                        basis: valid ? text(raw['basis']) : null,
                        sourceRefs: [
                            `task:${sourceTask}`,
                            ...(completionEvent ? [`event:${completionEvent.seq}`] : []),
                            `plan:${current.target.planRef.id}@${current.target.planRef.revision}:${current.target.planRef.digest}`,
                        ],
                    };
                })(),
            } : {}),
        };
        return deliveryContext;
    }
    return base;
}
function latestBlocked(state, taskId) {
    return state.events.filter(event => event.taskId === taskId && event.kind === 'task/blocked').at(-1);
}
function latestUnblocked(state, taskId) {
    return state.events.filter(event => event.taskId === taskId && event.kind === 'task/unblocked').at(-1);
}
/**
 * The recovery facts of one card.
 *
 * The recovery section of the role contract reads this one projection, so
 * the prompt, the board and the conversation cannot disagree about what the
 * recovery carried.
 */
export function resolveRecoveryFacts(state, task, currentIssueRefs = []) {
    const contracts = persistedContractIndex(state);
    if (!contracts)
        return [];
    const checkpoint = contracts.recoveries.get(task.id)
        ?? [...contracts.recoveries.values()].find(value => value.taskId === task.id);
    // The latest continuation request of this card carries the optional human
    // note. It is a note, not an authorization: it stays separate from the
    // system stop reason, the recovery checkpoint and the approved contract.
    const stop = state.events.findLast(event => event.kind === 'runtime/interrupted'
        && event.taskId === task.id && event.chainId === task.chainId);
    const resume = stop && state.events.findLast(event => event.kind === 'runtime/continue-requested'
        && event.taskId === task.id && event.chainId === task.chainId && event.seq > stop.seq
        && event.payload['expectedInterruptionId'] === stop.payload['id']);
    const continuation = resume && [...state.runtime.continueReceipts.values()].find(receipt => receipt.target.kind === 'task' && receipt.target.chainId === task.chainId && receipt.target.taskId === task.id
        && receipt.requestId === resume.payload['requestId'] && receipt.expectedInterruptionId === stop?.payload['id']);
    const notes = stop && resume ? state.events.filter(event => event.taskId === task.id
        && event.chainId === task.chainId && event.kind === 'task/commented' && event.author === 'human'
        && event.seq > stop.seq && event.seq < resume.seq).map(event => text(event.payload['body'])).filter(Boolean) : [];
    if (continuation?.continuationNote?.trim())
        notes.push(continuation.continuationNote);
    const continuationNote = notes.join('\n') || null;
    const stopId = stop?.payload['id'];
    const interrupted = typeof stopId === 'string' ? state.runtime.interruptions.get(stopId) : undefined;
    const runtimeInterruption = interrupted
        && interrupted.target.kind === 'task'
        && interrupted.target.chainId === task.chainId
        && interrupted.target.taskId === task.id
        ? {
            id: interrupted.id,
            code: interrupted.code,
            category: interrupted.category,
            detail: interrupted.detail,
        }
        : null;
    const block = latestBlocked(state, task.id);
    const unblock = latestUnblocked(state, task.id);
    const recoveryStatusEvent = state.events
        .filter(event => event.chainId === task.chainId && event.taskId === task.id
        && (event.kind === 'task/blocked' || event.kind === 'task/failed' || event.kind === 'task/unblocked'))
        .at(-1);
    const replacementSource = task.replacementOfTaskId ? state.tasks.get(task.replacementOfTaskId) ?? null : null;
    const replacementArchive = replacementSource
        ? state.events.filter(event => event.taskId === replacementSource.id && event.kind === 'task/archived'
            && event.payload['replacedByTaskId'] === task.id).at(-1) ?? null
        : null;
    const replacementSourceBlock = replacementSource
        ? state.events.filter(event => event.taskId === replacementSource.id && event.kind === 'task/blocked').at(-1) ?? null
        : null;
    const blockEvents = state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked');
    const unblockEvents = state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked');
    const userComments = state.events.filter(event => event.taskId === task.id && event.kind === 'task/commented'
        && block && event.seq > block.seq && (event.author === 'human' || event.author === 'system'));
    const userText = userComments.map(event => text(event.payload['body'])).filter((value) => Boolean(value));
    const rawDisposition = unblock?.payload['disposition'] ?? replacementArchive?.payload['disposition'];
    const disposition = rawDisposition === 'continue' || rawDisposition === 'external-fixed' || rawDisposition === 'redirect' || rawDisposition === 'abandon'
        ? rawDisposition : null;
    const diagnosis = block?.payload['diagnosis'];
    const failedChecks = diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)
        && Array.isArray(diagnosis['failedChecks'])
        ? diagnosis['failedChecks'].map(String) : [];
    const category = typeof block?.payload['category'] === 'string' ? String(block.payload['category']) : 'unknown';
    const owner = typeof block?.payload['owner'] === 'string' ? String(block.payload['owner']) : 'unknown';
    return [{
            status: recoveryStatusEvent?.kind === 'task/blocked' ? 'blocked'
                : recoveryStatusEvent?.kind === 'task/failed' ? 'failed'
                    : recoveryStatusEvent?.kind === 'task/unblocked' ? 'unblocked' : 'unknown',
            checkpoint: checkpoint?.step ?? null,
            nextAction: checkpoint
                ? 'Continue from the persisted recovery checkpoint.'
                : userText.length > 0
                    ? 'Apply the latest user recovery direction and recheck the current contract binding.'
                    : 'Inspect the current task state before repeating any action.',
            userComment: userText.length > 0 ? userText.join('\n') : block ? text(block.payload['reason'])
                : replacementArchive ? text(replacementArchive.payload['reason']) : null,
            // The human continuation note is reported as its own field. It never
            // replaces the user comment, the block reason or the approved contract.
            continuationNote,
            ...(runtimeInterruption ? { runtimeInterruption } : {}),
            ...(resume ? { submissionAfterResume: state.events.some(event => event.taskId === task.id
                    && event.seq > resume.seq && event.kind === 'runtime/tool-used'
                    && event.payload['tool'] === 'kanban_complete' && event.payload['dryRun'] !== true)
                    ? 'observed' : 'not-observed' } : {}),
            blockReason: block ? text(block.payload['reason'])
                : replacementArchive ? text(replacementArchive.payload['blockReason']) : null,
            unblockReason: unblock ? text(unblock.payload['reason']) : null,
            disposition,
            blockDiagnosis: block ? {
                category, owner, blockCount: blockEvents.length, unblockCount: unblockEvents.length, failedChecks,
            } : replacementArchive ? {
                category: 'abandoned-and-rebuilt', owner: 'human-decision', blockCount: blockEvents.length,
                unblockCount: unblockEvents.length, failedChecks: [],
            } : null,
            sourceRefs: [
                ...(block ? [`event:${block.seq}`] : []),
                ...userComments.map(event => `event:${event.seq}`),
                ...(unblock ? [`event:${unblock.seq}`] : []),
                ...(replacementArchive ? [`event:${replacementArchive.seq}`] : []),
                ...(replacementSourceBlock ? [`event:${replacementSourceBlock.seq}`] : []),
                ...(continuation ? state.events
                    .filter(event => event.chainId === task.chainId
                    && event.taskId === task.id
                    && ((event.kind === 'runtime/interrupted' && event.payload['id'] === continuation.expectedInterruptionId)
                        || (event.kind === 'runtime/continue-requested' && event.payload['requestId'] === continuation.requestId)))
                    .map(event => `event:${event.seq}`) : []),
                ...(checkpoint ? [`recovery:${checkpoint.requestId}`] : []),
            ],
            currentIssueRefs,
        }];
}
function currentIssues(state, task) {
    // A rework review card points at the rework task, and the rework task points
    // at the failed review. The open issues of that review are the rework duty,
    // so the chain has to be followed instead of read off the review card only.
    const reworkParent = task.parents
        .map(parentId => state.tasks.get(parentId))
        .find(parent => parent?.reworkOfTaskId || parent?.reworkReviewTaskId);
    const reviewTaskId = task.reworkReviewTaskId ?? reworkParent?.reworkReviewTaskId;
    const review = reviewTaskId ? state.tasks.get(reviewTaskId) : undefined;
    const handoff = review ? state.handoffs.get(review.id) : undefined;
    const reviewEvidence = handoff?.metadata['review_evidence'];
    const rawIssues = reviewEvidence && typeof reviewEvidence === 'object' && !Array.isArray(reviewEvidence)
        ? reviewEvidence['issues']
        : undefined;
    const issues = Array.isArray(rawIssues) ? rawIssues.flatMap((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            return [];
        const value = raw;
        const reference = Array.isArray(value['refs']) && typeof value['refs'][0] === 'string'
            ? value['refs'][0]
            : `review-${review.id}-${index}`;
        return [{
                ref: reference,
                status: value['resolved'] === true ? 'resolved' : value['resolved'] === false ? 'open' : 'unknown',
                ...(text(value['title']) ? { title: text(value['title']) } : {}),
                ...(text(value['location']) ? { location: text(value['location']) } : {}),
                text: text(value['problem']) ?? text(value['detail']) ?? undefined,
                criterion: text(value['basis']) ?? undefined,
                suggestion: text(value['suggestion']) ?? text(value['fix']) ?? undefined,
                sourceRefs: review ? [`task:${review.id}`] : [],
            }];
    }) : [];
    const revisions = task.reworkOfTaskId || reworkParent
        ? {
            active: review?.id
                ? [entry(`revision:${review.id}`, 'Current review guidance is bound to this rework.', [`task:${review.id}`], 'system')]
                : [],
            pending: [],
        }
        : { active: [], pending: [] };
    return { issues, revisions };
}
function pathBinding(value) {
    const resolved = text(value);
    return resolved
        ? { name: 'pagePath', status: 'bound', value: resolved }
        : { name: 'pagePath', status: 'missing' };
}
function artifactReviewEntry(record) {
    return entry(`review:${record.reviewTaskId}`, `accepted review ${record.reviewTaskId}`, [record.reviewTaskId, record.result.path], 'system');
}
function resolveW3AcceptedDelivery(state, task, contracts, policyRef, planRef) {
    const dParents = task.parents
        .map(parentId => state.tasks.get(parentId))
        .filter((parent) => parent?.assignee === 'd');
    if (dParents.length === 0) {
        return fail('w3-final-delivery-required', ['parents'], 'W3 requires a final D parent');
    }
    if (dParents.length > 1) {
        return fail('w3-final-delivery-ambiguous', ['parents'], 'W3 requires exactly one final D parent');
    }
    const finalD = dParents[0];
    if (finalD.chainId !== task.chainId) {
        return fail('w3-final-delivery-cross-chain', ['parents'], 'W3 final D belongs to a different chain');
    }
    if (finalD.mode !== 'execute' || finalD.status !== 'done') {
        return fail('w3-final-delivery-incomplete', ['parents'], 'W3 final D must be a completed execute task');
    }
    const codeDigest = currentReviewDeliveryCommit(state, task.chainId, finalD.id, policyRef, planRef);
    if (!codeDigest)
        return null;
    const matching = [];
    for (const record of contracts.reviews.values()) {
        if (record.reasonKind !== 'accepted' || record.target.kind !== 'delivery')
            continue;
        if (record.target.taskId !== finalD.id
            || !sameRef(record.target.policyRef, policyRef)
            || !sameRef(record.target.planRef, planRef)
            || record.target.codeDigest !== codeDigest)
            continue;
        const reviewer = state.tasks.get(record.reviewTaskId);
        if (!reviewer || reviewer.chainId !== task.chainId
            || reviewer.assignee !== 'dt' || reviewer.mode !== 'review-impl') {
            return fail('w3-review-invalid', ['reviews'], 'W3 current accepted review is not a readable DT review');
        }
        if (reviewer.status !== 'done') {
            return fail('w3-review-incomplete', ['reviews'], 'W3 current accepted DT review task is not complete');
        }
        const reviewerTarget = reviewer.reworkOfTaskId
            ? state.tasks.get(reviewer.reworkOfTaskId)
            : reviewer.parents.length === 1
                ? state.tasks.get(reviewer.parents[0])
                : undefined;
        if (reviewerTarget?.id !== finalD.id) {
            return fail('w3-review-target-mismatch', ['reviews'], 'W3 accepted DT review is not bound to the final D');
        }
        matching.push(record);
    }
    if (matching.length > 1) {
        return fail('w3-review-ambiguous', ['reviews'], 'Multiple accepted DT reviews match the current final D');
    }
    const review = matching[0];
    if (!review)
        return null;
    const eventRefs = state.events
        .filter(event => event.chainId === task.chainId
        && event.kind === 'contract/review-recorded'
        && isRecord(event.payload)
        && isRecord(event.payload['review'])
        && event.payload['review']['reviewTaskId'] === review.reviewTaskId
        && event.payload['review']['reasonKind'] === 'accepted')
        .map(event => `event:${event.seq}`);
    return { review, refs: [`task:${review.reviewTaskId}`, ...eventRefs] };
}
/** Resolve a role view from persisted state. All accepted facts are read from ContractIndex. */
export function resolveRoleContractView(state, task, resumeOverride) {
    const taskChain = state.chains.get(task.chainId);
    if (!taskChain)
        return fail('missing-chain', ['chainId'], 'Task chain binding is missing');
    if (taskChain.executionContractVersion !== 2) {
        return fail('execution-contract-v2-required', ['executionContractVersion'], 'Role contract v2 view requires a v2 chain');
    }
    if (task.chainId !== taskChain.id)
        return fail('cross-chain-task', ['chainId'], 'Task belongs to a different chain');
    const contracts = persistedContractIndex(state);
    const resolved = resolveContract(contracts, task.chainId);
    if (!resolved.ok) {
        return fail('active-contract-unavailable', resolved.paths, 'The approved active contract is unavailable');
    }
    const role = roleForTask(state, task);
    if (role === 'w2' && !resolved.value.plan) {
        return fail('active-plan-adoption-required', ['planRef'], 'W2 requires the exact adopted active plan');
    }
    const reviewTarget = role === 'pt' || role === 'dt' ? resolveCurrentReviewTarget(state, task, role) : null;
    if (reviewTarget && 'ok' in reviewTarget)
        return reviewTarget;
    const proposedPlan = role === 'pt' && reviewTarget && 'target' in reviewTarget
        && reviewTarget.target.kind === 'plan'
        ? planProposalForReviewTarget(contracts, task.chainId, reviewTarget.target)
        : null;
    if (role === 'pt' && !proposedPlan) {
        return fail('review-plan-proposal-unavailable', ['planRef'], 'PT requires the exact persisted plan proposal');
    }
    const dtTarget = role === 'dt' && reviewTarget && 'target' in reviewTarget
        && reviewTarget.target.kind === 'delivery' ? reviewTarget.target : null;
    const dtSelectedEvidence = dtTarget && resolved.value.plan
        ? selectCurrentReviewEvidence(state, task.chainId, dtTarget.taskId, resolved.value.policy.ref, resolved.value.plan.ref)
        : null;
    const dtExecutionEntries = dtTarget && dtSelectedEvidence
        ? dtSelectedEvidence.runs.map((run, index) => {
            const pending = contracts?.pendingRuns.get(run.requestId)?.request;
            const item = resolved.value.plan?.body.items.find(value => value.id === run.itemId);
            const assessment = dtSelectedEvidence.assessments.find(value => value.runId === run.id);
            const methodSourceRef = pending?.request.methodSourceRef ?? null;
            const runner = pending?.runner ?? item?.runner ?? 'unrecorded';
            const runnerBasis = pending?.runner ? 'project method' : item?.runner ? 'approved plan' : 'unrecorded';
            const refs = [
                `task:${dtTarget.taskId}`,
                `plan:${run.planRef.id}@${run.planRef.revision}:${run.planRef.digest}`,
                `policy:${run.policyRef.id}@${run.policyRef.revision}:${run.policyRef.digest}`,
                `run:${run.id}`,
                ...(assessment ? [`assessment:${assessment.id}`, ...assessment.evidenceRefs.map(value => value.id)] : []),
                ...(methodSourceRef ? [methodSourceRef] : []),
            ];
            // Project methods retain exact argument boundaries for independent audit.
            const command = methodSourceRef ? 'argv=' + JSON.stringify(run.argv)
                : run.argv.map(arg => /^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
            const logs = reviewOutputRestricted(item)
                ? 'test 日志受限，仅核验记录，勿读文件'
                : '仅用 kanban_get_execution_contract(runId,stream=上列之一)';
            const review = assessment?.category === 'command-completed'
                ? '；命令跑通不等于范围与断言成立：DT 必须独立复核 expectedAssertions='
                    + JSON.stringify(item?.expectedAssertions ?? []) + ' 与 evidenceRequirements=' + JSON.stringify(item?.evidenceRequirements ?? [])
                : '';
            const facts = `runId=${run.id} item=${run.itemId} exitCode=${run.process.exitCode} signal=${run.process.signal ?? 'none'} timedOut=${run.process.timedOut}`
                + ` assessment=${assessment?.category ?? 'missing'} cases=${assessment?.caseCount ?? 'unknown'} actualRunner=${runner} (${runnerBasis})`
                + (methodSourceRef ? ` methodSourceRef=${methodSourceRef}` : '') + ' ' + command;
            const details = `cwd=${run.cwd} observedFiles=${JSON.stringify(assessment?.observedFiles ?? [])}`
                + ` stdout@${run.stdout.sha256.slice(0, 12)} stderr@${run.stderr.sha256.slice(0, 12)} ${logs}${review}`;
            const text = [facts, details].map(line => line.replaceAll('\r', '\\r').replaceAll('\n', '\\n')).join('\n');
            return entry(`execution:${index + 1}`, text, refs, 'system');
        })
        : [];
    const context = deliveryContext(state, task, role, reviewTarget ?? undefined, proposedPlan);
    if ('ok' in context)
        return context;
    const issuesAndRevisions = currentIssues(state, task);
    const currentIssueRefs = issuesAndRevisions.issues
        .filter(issue => issue.status === 'open' || issue.status === 'unknown')
        .map(issue => issue.ref);
    const acceptedDelivery = role === 'w3' && resolved.value.plan
        ? resolveW3AcceptedDelivery(state, task, contracts, resolved.value.policy.ref, resolved.value.plan.ref)
        : null;
    if (acceptedDelivery && 'ok' in acceptedDelivery)
        return acceptedDelivery;
    const acceptedReviews = acceptedDelivery ? [artifactReviewEntry(acceptedDelivery.review)] : [];
    const acceptedTarget = acceptedDelivery?.review.target;
    if (acceptedTarget?.kind === 'delivery') {
        const evidence = selectCurrentReviewEvidence(state, task.chainId, acceptedTarget.taskId, acceptedTarget.policyRef, acceptedTarget.planRef);
        for (const assessment of evidence?.assessments ?? []) {
            const notice = scopeNotice(assessment);
            if (notice)
                acceptedReviews.push(entry(`assessment:${assessment.id}`, `最终总结提醒，验收范围外的断言失败：${notice}`, [`run:${assessment.runId}`], 'system'));
        }
    }
    const sourceDelivery = dtTarget ?? (acceptedTarget?.kind === 'delivery' ? acceptedTarget : null);
    if (sourceDelivery) {
        const red = redExecutionHistory(contracts, task.chainId, sourceDelivery.taskId, sourceDelivery.policyRef, sourceDelivery.planRef);
        if (red.length) {
            const history = entry('red-history:' + sourceDelivery.taskId, redExecutionSummary(red) + '全仓无新增失败须有逐例基线对照。', red.map(row => 'run:' + row.runId), 'system');
            (dtTarget ? dtExecutionEntries : acceptedReviews).push(history);
        }
    }
    const tddOrderAssessment = (() => {
        if (role !== 'dt' || !reviewTarget || !('target' in reviewTarget)
            || reviewTarget.target.kind !== 'delivery')
            return null;
        const sourceTaskId = reviewTarget.target.taskId;
        const handoff = state.handoffs.get(sourceTaskId);
        const metadata = handoff?.metadata ?? {};
        const commitHash = text(metadata['commit_hash']);
        const branch = text(metadata['branch']);
        const worktreeDir = text(metadata['worktree_dir']);
        if (!commitHash || !branch || !worktreeDir)
            return null;
        const assessment = state.events.filter(event => event.taskId === sourceTaskId
            && event.kind === 'task/tdd-order-assessed').at(-1);
        if (!assessment)
            return null;
        const payload = assessment.payload;
        const unprovenItemIds = payload['unprovenItemIds'];
        if (!Array.isArray(unprovenItemIds) || !unprovenItemIds.every(value => typeof value === 'string')
            || unprovenItemIds.length === 0
            || payload['commitHash'] !== commitHash || payload['branch'] !== branch
            || payload['worktreeDir'] !== worktreeDir
            || !sameRef(payload['policyRef'], reviewTarget.target.policyRef)
            || !sameRef(payload['planRef'], reviewTarget.target.planRef))
            return null;
        return entry(`tdd-order-unproven:${sourceTaskId}:${commitHash}`, `TDD顺序未证实：条目 ${JSON.stringify(unprovenItemIds)} 缺少早于首次实现改动的证明。核对执行历史，勿将顺序未知写成未留存，禁止补造证据。`, [`event:${assessment.seq}`, `task:${sourceTaskId}`, `plan:${reviewTarget.target.planRef.id}`], 'system');
    })();
    const bindings = [
        { name: 'activePolicy', status: 'bound', value: `${resolved.value.policy.ref.id}@${resolved.value.policy.ref.revision}:${resolved.value.policy.ref.digest}` },
        { name: 'activePlan', status: resolved.value.plan ? 'bound' : 'missing', ...(resolved.value.plan ? { value: `${resolved.value.plan.ref.id}@${resolved.value.plan.ref.revision}:${resolved.value.plan.ref.digest}` } : {}) },
    ];
    const approvedRevisionBasis = (role === 'd' || role === 'dt') && resolved.value.plan
        ? (() => {
            const contracts = state.contracts;
            const binding = [...(contracts?.revisionApprovals.values() ?? [])].find(value => value.chainId === task.chainId
                && canonicalDigest(value.newPolicyRef) === canonicalDigest(resolved.value.policy.ref)
                && canonicalDigest(value.newPlanRef) === canonicalDigest(resolved.value.plan.ref));
            if (!binding || !contracts)
                return null;
            const request = contracts.revisionRequests.get(binding.candidateRef.id);
            const approval = contracts.approvals.get(binding.approvalId);
            const approvalEvent = state.events.findLast(event => event.kind === 'contract/revision-approved'
                && event.chainId === task.chainId
                && canonicalDigest(event.payload['candidateRef']) === canonicalDigest(binding.candidateRef));
            const unblockEvent = request ? state.events.findLast(event => event.kind === 'task/unblocked'
                && event.taskId === request.taskId
                && isRecord(event.payload['runtimeDisposition'])
                && isRecord(event.payload['runtimeDisposition']['revisionApproval'])
                && event.payload['runtimeDisposition']['revisionApproval']['candidateId'] === request.candidate.id) : undefined;
            const disposition = unblockEvent && isRecord(unblockEvent.payload['runtimeDisposition'])
                ? unblockEvent.payload['runtimeDisposition'] : undefined;
            const proof = disposition && isRecord(disposition['revisionApproval']) ? disposition['revisionApproval'] : undefined;
            if (!request || !approval || approval.source !== 'userQuestions' || approval.context.kind !== 'amendment'
                || !approvalEvent || !unblockEvent || !disposition || !proof
                || request.candidate.id !== binding.candidateRef.id
                || canonicalDigest(request.candidate.ref) !== canonicalDigest(binding.candidateRef)
                || proof['approvalId'] !== approval.id || proof['approvalDigest'] !== canonicalDigest(approval))
                return null;
            const oldPlanRef = request.oldRefs.planRef;
            const oldPolicyRef = request.oldRefs.policyRef;
            const candidateArtifact = request.candidate.artifact;
            const quiescence = disposition['quiescence'];
            const quiescenceLabel = isRecord(quiescence) && quiescence['kind'] === 'host-agent'
                && isRecord(quiescence['evidence'])
                ? `stoppedSession=${String(quiescence['evidence']['sessionId'])}`
                : isRecord(quiescence) && quiescence['kind'] === 'never-launched' ? 'hostSession=never-launched' : 'hostStop=unknown';
            const refLabel = (ref) => `${ref.id}@${ref.revision}:${ref.digest}`;
            return entry(`approved-plan-revision:${request.candidate.id}`, `原 D 卡计划修订已获 Ask Me 明确批准并应用；same task=${request.taskId}; approval=${approval.id} (userQuestions); old policy/plan=${refLabel(oldPolicyRef)} / ${refLabel(oldPlanRef)}; active policy/plan=${refLabel(resolved.value.policy.ref)} / ${refLabel(resolved.value.plan.ref)}; candidate=${request.candidate.ref.digest}; codeDigest=${request.codeDigest}; ${quiescenceLabel}; new runtime round=${String(disposition['roundId'])}; archived evidence=${candidateArtifact.path} sha256=${candidateArtifact.sha256}. ${revisionPayloadSummary(resolved.value.policy.body, resolved.value.plan.body)}。以当前生效计划继续，不创建新 D 卡。`, [
                `task:${request.taskId}`, `policy:${oldPolicyRef.id}@${oldPolicyRef.revision}`,
                `plan:${oldPlanRef.id}@${oldPlanRef.revision}`, `approval:${approval.id}`,
                `candidate:${candidateArtifact.path}#${candidateArtifact.sha256}`,
                `event:${approvalEvent.seq}`, `event:${unblockEvent.seq}`,
            ], 'system');
        })()
        : null;
    if (role === 'd') {
        bindings.push({ name: 'targetBranch', status: 'bound', value: resolved.value.policy.body.repo.targetBranch }, { name: 'repoDir', status: 'bound', value: resolved.value.policy.body.repo.repoDir });
        // greenfield 是已批准规格卡上的仓库事实：系统据此注入 D 卡 GREENFIELD=1，
        // merge-gate 据此建立首合入基线；模型不自行声明。
        const approvedCard = taskChain.specCardId ? state.specCards.get(taskChain.specCardId) : undefined;
        bindings.push({
            name: 'greenfield',
            status: 'bound',
            value: approvedCard?.greenfield === true ? 'true' : 'false',
        });
    }
    if (role === 'dt') {
        // The review target was verified against the complete handoff. Its primary
        // checkout need not own the first (or any) automated item.
        const code = dtTarget && reviewDeliveryTarget(state.handoffs.get(dtTarget.taskId)?.metadata, 0);
        bindings.push({ name: 'repoDir', status: 'bound', value: resolved.value.policy.body.repo.repoDir }, { name: 'targetBranch', status: 'bound', value: resolved.value.policy.body.repo.targetBranch }, { name: 'worktreeDir', status: code ? 'bound' : 'missing', ...(code ? { value: code.worktree } : {}) }, { name: 'branch', status: code ? 'bound' : 'missing', ...(code ? { value: code.branch } : {}) }, { name: 'commitHash', status: code?.commit ? 'bound' : 'missing', ...(code?.commit ? { value: code.commit } : {}) });
    }
    if (role === 'd' || role === 'dt') {
        // 交付工作区纯净度（2026-12-10 真实卡死根因）：pnpm 默认在 `pnpm run <script>` 前自动安装依赖，
        // 当仓库里的 pnpm-lock.yaml 格式与当前 pnpm 不兼容时，它会就地升级 lockfile 格式并改写
        // 受版本控制的 pnpm-lock.yaml —— 交付工作区因此变脏，交付 diff 与输入绑定随之失效。
        // 插件自己跑验证时已注入 pnpm_config_verify_deps_before_run=false；角色手动跑 pnpm 时必须自带，
        // 且工作区若已被污染，只能如实报告请人工还原，不得自行改写仓库文件（评审者写仓库即越权）。
        bindings.push({
            name: 'deliveryWorktreePurity',
            status: 'bound',
            value: 'pnpm 脚本前加 pnpm_config_verify_deps_before_run=false；工作区已污染则如实报告请人工还原，不自行改写仓库。',
        });
    }
    // greenfield 的角色义务归权威侧：批准事实为真时，系统把建仓前置写进合同视图，
    // 角色照此执行；marker 由工具按同一事实注入，角色不自行书写。
    const greenfieldBasis = role === 'd' && state.specCards.get(taskChain.specCardId ?? '')?.greenfield === true
        ? [entry('binding:greenfield', 'greenfield 目标（已批准事实）：目标目录可能尚不存在，先 mkdir -p 目标目录 → git init -b main → 写 .gitignore/README → '
                + 'git add + commit 初始提交（tdd 声明用 { skipped: { reason: "greenfield scaffold" } }）→ 再按既有 git worktree/branch → 改代码 → commit → push(feature) 流程；'
                + 'D 卡正文的 GREENFIELD=1 由系统按本绑定注入，不要自行书写或改写；目标目录已有 .git 时跳过建仓前置并在完成摘要注明声明与事实不符。', [`spec:${taskChain.specCardId}`], 'system')]
        : [];
    // The pending publication projection is keyed by requestId, not by taskId.
    // A resumed publication still knows its page path and step from it, so the
    // W3 does not have to re-derive them or publish blind.
    const pendingPublication = role === 'w2' || role === 'w3'
        ? [...(state.contracts?.pendingPublications.values() ?? [])]
            .find(value => value.taskId === task.id)
        : undefined;
    if (role === 'w2' || role === 'w3') {
        // A parent's page never identifies this publication. Its path is an output of the bound writer.
        const receipt = state.contracts?.publications.get(task.id);
        if (receipt || pendingPublication)
            bindings.push(pathBinding(receipt?.pagePath ?? pendingPublication?.pagePath));
        bindings.push({ name: 'publicationAction', status: 'bound', value: role === 'w3' && !acceptedDelivery
                ? '等待有效 DT 评审，不发布' : publicationAction(state, task) });
    }
    if (role === 'w3') {
        // The W3 fail-closed rule needs both facts to be visible as bindings:
        // the accepted delivery review that authorizes publication and the
        // durable publication checkpoint that proves the write was verified.
        // Absence stays "missing" — it is not a failure, it is the block reason.
        // A resolved accepted delivery is `{ review, refs }`; the failure shape is
        // the fail-closed `{ ok: false, ... }` result handled above.
        const accepted = acceptedDelivery && 'review' in acceptedDelivery ? acceptedDelivery.review : null;
        bindings.push({
            name: 'acceptedReview',
            status: accepted ? 'bound' : 'missing',
            ...(accepted ? { value: `review:${accepted.reviewTaskId}` } : {}),
        });
        const publication = state.contracts?.publications.get(task.id);
        const checkpoint = publication
            ? { status: 'bound', value: `verified:${publication.contentDigest}` }
            : pendingPublication
                ? { status: 'bound', value: `${pendingPublication.step}:${pendingPublication.contentDigest}` }
                : { status: 'missing', value: undefined };
        bindings.push({
            name: 'publicationCheckpoint',
            status: checkpoint.status,
            ...(checkpoint.value ? { value: checkpoint.value } : {}),
        });
    }
    if (reviewTarget && 'target' in reviewTarget) {
        // The label names the review kind and target task. The exact versioned refs
        // stay in `deliveryContext.currentTarget`, which is what the PT/DT receiver
        // validates against; the binding is a prompt label, not the authority.
        bindings.push({
            name: 'reviewTarget',
            status: 'bound',
            value: `${reviewTarget.target.kind}:${reviewTarget.target.taskId}`,
        });
    }
    const recovery = scenarioFor(task, state, resumeOverride) === 'resume' || task.replacementOfTaskId
        ? resolveRecoveryFacts(state, task, currentIssueRefs)[0] ?? null : null;
    if (role === 'w3' && recovery?.runtimeInterruption?.code === 'closeout-missing'
        && bindings.some(binding => binding.name === 'acceptedReview' && binding.status === 'bound')) {
        recovery.nextAction = state.contracts?.publications.has(task.id)
            ? 'Use the persisted W3 publication receipt and submit kanban_complete.'
            : pendingPublication
                ? 'Resume the existing W3 publication using its persisted checkpoint and the bound publication tool.'
                : 'W3 has an accepted review and no publication checkpoint yet. Use the bound publication tool once with the prepared archive and use the current result. Missing pagePath and publicationCheckpoint are expected before the first successful publication. After the tool succeeds, submit kanban_complete using the durable receipt.';
    }
    // The versioned ref already appears in `绑定：activePolicy=`/`activePlan=`; the
    // basis lines carry only the label form so the digest is not printed twice
    // per section.
    const basisPolicyRef = resolved.value.policy.ref;
    const view = {
        role,
        scenario: scenarioFor(task, state, resumeOverride),
        chainId: task.chainId,
        taskId: task.id,
        contractVersion: 'v2',
        task: [entry(`task:${task.id}:title`, task.title, [`task:${task.id}`], 'system')],
        basis: [
            entry(`policy:${resolved.value.policy.ref.id}`, role === 'pt'
                ? `Approved active policy ${basisPolicyRef.id}@${basisPolicyRef.revision}; ${policyTargetSummary(resolved.value.policy.body)}`
                : role === 'p' || role === 'd' || role === 'dt'
                    ? `Approved active policy ${basisPolicyRef.id}@${basisPolicyRef.revision}; runner constraints:\n${runnerConstraintSummary(resolved.value.policy.body)}\n${policyTargetSummary(resolved.value.policy.body)}`
                    : `Approved active policy ${basisPolicyRef.id}@${basisPolicyRef.revision}; ${policyTargetSummary(resolved.value.policy.body)}`, resolved.value.policy.sourceRefs, 'user'),
            ...(role === 'pt' && proposedPlan
                ? [entry(`plan:${proposedPlan.plan.ref.id}`, `Proposed plan (not yet adopted) ref=${proposedPlan.plan.ref.id}@${proposedPlan.plan.ref.revision}; ${planSummary(proposedPlan.plan.body, true)}`, [`task:${proposedPlan.producerTaskId}`, `policy:${proposedPlan.plan.body.policyRef.id}`, `plan:${proposedPlan.plan.ref.id}`], 'agent')]
                : resolved.value.plan
                    ? [entry(`plan:${resolved.value.plan.ref.id}`, role === 'w2' || role === 'd'
                            ? `Adopted active plan ref=${resolved.value.plan.ref.id}@${resolved.value.plan.ref.revision}; ${planSummary(resolved.value.plan.body)}`
                            : 'Adopted active plan', resolved.value.plan.sourceRefs, 'agent')]
                    : []),
            ...greenfieldBasis,
            ...(tddOrderAssessment ? [tddOrderAssessment] : []),
        ],
        delivery: role === 'd' && resolved.value.plan
            ? developerExecutionEntries(contracts, task, basisPolicyRef, resolved.value.plan.ref, resolved.value.plan.body.items)
            : role === 'dt' ? dtExecutionEntries : role === 'w3' ? acceptedReviews : [],
        upstream: task.parents.flatMap(parentId => {
            const parent = state.tasks.get(parentId);
            return parent ? [entry(`task:${parent.id}`, `${parent.assignee}/${parent.mode}: ${parent.title}`, [`task:${parent.id}`], 'system')] : [];
        }),
        references: [
            resolved.value.policy.ref.id,
            ...(resolved.value.plan ? [resolved.value.plan.ref.id] : []),
            ...(reviewTarget && 'refs' in reviewTarget ? reviewTarget.refs : []),
            ...(acceptedDelivery?.refs ?? []),
            `task:${task.id}`,
        ],
        issues: issuesAndRevisions.issues,
        bindings,
        errorRoutes: [
            { condition: 'missing-binding', reasonCode: 'contract-context-unavailable', owner: 'system', machineCheck: 'bindings.noneMissing', nextAction: '如实报告当前缺失的绑定事实' },
            { condition: 'stale-target', reasonCode: 'review-target-stale', owner: 'system', machineCheck: 'reviewTarget.current', nextAction: '重读当前计划与交付绑定并如实报告当前事实' },
            // 执行事实只由系统闸记录证明：合同里的 runs/assessments 是唯一执行证据来源，
            // 角色自报的退出码、测试数或 handoff 摘要都不是命令已运行的证明。
            ...((role === 'd' || role === 'dt')
                ? [{
                        condition: 'execution-evidence-unavailable',
                        reasonCode: 'execution-evidence-unavailable',
                        owner: 'system',
                        machineCheck: 'contractRunsOrAssessments.recorded',
                        nextAction: '只有系统闸记录（contract runs/assessments）能证明命令已运行；如实报告当前事实，不以自报退出码、测试数或 handoff 摘要充当执行证明',
                    }]
                : []),
            ...(role === 'dt'
                ? [{
                        condition: 'target-branch-unresolved',
                        reasonCode: 'target-branch-unresolved',
                        owner: 'human-decision',
                        machineCheck: 'approvedTargetBranch.bound',
                        nextAction: '当前目标未解析出已批准分支；如实报告并请求人工补充分支，不要猜测',
                    }]
                : []),
            ...(role === 'w3'
                ? [{ condition: 'publication-blocked', reasonCode: 'publication-blocked', owner: 'system', machineCheck: 'acceptedReviewAndPublicationCheckpoint.durable', nextAction: '缺 accepted contract D/DT review 时由系统核对来源。已获得 accepted review 且尚无发布记录时，调用绑定的发布工具获取回执，完成闸门核对持久化回执。' }]
                : []),
        ],
        recovery,
        revisions: {
            ...issuesAndRevisions.revisions,
            active: [
                ...issuesAndRevisions.revisions.active,
                ...(approvedRevisionBasis ? [approvedRevisionBasis] : []),
            ],
        },
        deliveryContext: context,
        recentRejections: recentRejections(state.events, task.id),
    };
    return { ok: true, view };
}
/**
 * A W3 stop contract is still renderable when the approved ContractIndex is absent.
 * This path states that publication and accepted-review facts are unavailable; it
 * does not synthesize a plan, review, or successful publication.
 */
export function resolveW3StopContractView(state, task, resumeOverride) {
    const chain = state.chains.get(task.chainId);
    if (!chain || chain.executionContractVersion !== 2) {
        return fail('execution-contract-v2-required', ['executionContractVersion'], 'W3 stop contract requires a v2 chain');
    }
    const parentKinds = task.parents.map(id => state.tasks.get(id)?.assignee).filter(Boolean);
    const completedParentIsD = task.parents.some(id => {
        const parent = state.tasks.get(id);
        return parent?.assignee === 'd' && parent.mode === 'execute' && parent.status === 'done';
    });
    const terminalEvent = state.events.some(event => event.chainId === task.chainId && event.taskId === task.id
        && (event.kind === 'task/completed' || event.kind === 'task/blocked' || event.kind === 'task/failed'));
    if (task.assignee !== 'w' || task.mode !== 'kb'
        || (!completedParentIsD && !terminalEvent && parentKinds.length > 0
            && parentKinds.every(kind => kind !== 'd' && kind !== 'dt'))) {
        return fail('w3-task-required', ['taskId'], 'W3 stop contract requires a terminal publication task');
    }
    const context = { phase: 'w3', items: [], featurePushRequired: false };
    const taskEntry = entry(`task:${task.id}:title`, task.title, [`task:${task.id}`], 'system');
    const blockedText = 'W3 publication fail-closed';
    const blocked = entry('publication-stop', blockedText, [`task:${task.id}`], 'system');
    const legacyStop = entry('publication-stop-details', '旧 review/passed 不能替代 accepted contract D/DT review；缺少持久 checkpoint 时保留 blocked/uncertain，'
        + '并如实报告缺的是哪一条 review 记录，由人工补跑 accepted review 后再发布。', [`task:${task.id}`], 'system');
    return {
        ok: true,
        view: {
            role: 'w3',
            scenario: scenarioFor(task, state, resumeOverride),
            chainId: task.chainId,
            taskId: task.id,
            contractVersion: 'v2',
            task: [taskEntry],
            basis: [blocked, legacyStop],
            delivery: [blocked, legacyStop],
            upstream: [],
            references: [`task:${task.id}`],
            issues: [],
            bindings: [
                { name: 'activePolicy', status: 'missing' },
                { name: 'activePlan', status: 'missing' },
                { name: 'acceptedReview', status: 'missing' },
                { name: 'publicationCheckpoint', status: 'missing' },
            ],
            errorRoutes: [{ condition: 'publication-blocked', reasonCode: 'publication-blocked', owner: 'system', machineCheck: 'acceptedReviewAndPublicationCheckpoint.durable', nextAction: '保持当前事实，等待 accepted contract review 与 durable publication checkpoint；状态由服务端判定' }],
            recovery: scenarioFor(task, state, resumeOverride) === 'resume' || task.replacementOfTaskId
                ? resolveRecoveryFacts(state, task)[0] ?? null : null,
            revisions: { active: [], pending: [] },
            deliveryContext: context,
            recentRejections: recentRejections(state.events, task.id),
        },
    };
}
