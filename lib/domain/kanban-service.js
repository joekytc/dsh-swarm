// src/domain/kanban-service.ts
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { project, applyTo, assertAcceptancePolicyApproved } from './projection.js';
import { transitionTask } from './state-machine.js';
import { can } from './permissions.js';
import { hasDeliveryEvidence, noCodeChangeEvidence, verifiedNoCodeChangeEvidence, } from './delivery-evidence.js';
import { unchangedSourceTree } from '../services/source-tree.js';
import { CompletionRejected, completionAction, failureFingerprint } from './kanban-recovery.js';
import { dispositionOf, normalizeRoleReportedFact } from './failure-fact.js';
import { assertRealBlock, failureEventKind, interruptionCodeOf, interruptionSourceOf, signedFailureFact } from './failure-write.js';
import { deliveryFieldName, missingDeliveryKeys, missingChecklistContractKeys, publicationKbUrl } from './delivery-contract.js';
import { adviceTransferErrors, extractAdviceSection } from './advice-transfer.js';
import { validateReviewEvidence } from './review-evidence.js';
import { resolveChainChecklistContract, validateOpenSpecChecklistContractV1 } from './openspec-checklist.js';
import { resolveTaskParents, nonTerminalSemanticParents } from './task-parents.js';
import { nextRotatedSessionId } from './session-rotation.js';
import { hasDeliverySuccessor, selectFinalDParent } from './w3-parent-selection.js';
import { resolveDtDeliveryTask } from './dt-recheck.js';
import { resolveReviewTarget } from './review-target.js';
import { resolveDeliveryContractContext, resolveReviewDeliveryContext, resolveRoleContractView } from '../dispatcher/contract-view.js';
import { coerceTransportTypes } from './transport-coercion.js';
import { extractPtPassSuggestions, formatIssues, nextContractAction } from '../dispatcher/phase-model.js';
import { isSafeBranchName } from './branch-name.js';
import { validateTddPlan, tddPlanSha256 } from './tdd-plan.js';
import { canonicalDigest, certifiesAssessmentCategory, isDeliveryReviewResult } from './execution-contract.js';
import { availableReviewReferences, checkReviewReferenceIndex, prepareContractReviewCompletion, } from './review-completion.js';
import { countTrueGreenFailures, greenBudgetDecision, UnresolvedGreen, unresolvedGreenRequests } from './contract-budget.js';
import { acceptedVerificationExit, approvedRepoBindings, closeoutBinding, closeoutMode, matchesApprovedRepoBaseline, resolveApprovedRepoBindings, resolveApprovedRepoBranchSemantics, resolveChainTargetBranch, resolveContract, validateProposedPlan, validatePolicy } from './contract-policy.js';
import { evaluatePPlanProposal } from './plan-proposal.js';
import { wPublicationPhase } from './review-target.js';
import { decideV2Admission, isHistoricalChain, isV2AcceptanceBinding, isTrustedV2AdmissionContext, V2_ACCEPTANCE_TTL_MS, v2AcceptanceRequestId, } from './execution-contract-version.js';
import { planningScopeKey, projectPlanningJournal, projectPlanningFactsJournal, projectV2AcceptanceJournal } from './planning-journal.js';
import { readPlanningFactsArtifact } from './planning-facts.js';
import { isPathInside } from '../dispatcher/target-repo.js';
import { countToolUses, countUnchangedFailures, DEFAULT_RUNTIME_POLICY, isRuntimeAttemptAllowed, runtimeToolCounterClass } from './runtime-budget.js';
import { matchesPersistedOcrCondition } from './runtime-ocr-condition.js';
import { matchesPersistedStaleReclaimCondition } from './runtime-stale-condition.js';
import { matchesPersistedEnvironmentCondition } from './runtime-environment-condition.js';
import { matchesPersistedChecklistCondition } from './runtime-checklist-condition.js';
import { matchesPersistedReviewConclusionCondition } from './runtime-review-conclusion-condition.js';
import { classifyBlockDiagnosis, pendingRevision, recoveryAdapter } from './block-recovery.js';
import { matchesPersistedAuthorDispositionCondition, matchesPersistedBudgetWindowCondition, } from './runtime-author-release-condition.js';
import { activeRuntimeQualityContract, countRuntimeGreenWindowFailures, countRuntimeGreenWindowReservations, copyRuntimePolicy, currentRuntimeGreenQualityWindow, currentRuntimeReworkQualityWindow, deliveryAnchorsForTask, deliveryAnchorForRepo, deliveryAnchorSetIssue, resolveReworkSources, isPlainRecord, currentRuntimeRetry, nextAttemptOrdinal, runtimeAttemptKey, runtimeBlockedDispositionActionDigest, runtimeBlockedDispositionQuiescenceDigest, deliveryAnchorSourceIssue, hasTaskRuntimeHistory, runtimeContinuationQuiescenceIssue, runtimeExhaustedGreenWindows, runtimeGreenWindowForRun, runtimeLimitGateState, runtimeOrchestrationTargetIsCurrent, runtimeQualityScopeForInterruption as deriveRuntimeQualityScope, runtimeReworkWindowUsage, runtimeTargetKey, runtimeTerminalReviewGate, runtimeToolUseKey, runtimeWaiverReleaseGate, validateRuntimeIdentity, validateRuntimeTarget, } from './runtime-execution.js';
import { checklistIdentityOf, parseChecklistIdentityAttachment, validatePlanningChecklist } from './planning-checklist.js';
import { acceptanceAppliesTo, acceptanceBatchId, acceptanceIssuesActionDigest, acceptancePassActionDigest, decideAcceptanceOutcome, humanAcceptanceScenariosOf, isHumanAcceptanceActor, validAcceptanceHumanSource, validateIssueSubmission, } from './human-acceptance.js';
import { buildDeliverySkeleton, describeRoleDelivery, recentRejections, validatePDeliveryAgainstDescriptor, validatePublicationDeliveryAgainstDescriptor, validateV2RoleDelivery, } from './role-contract.js';
import { latestRecordedCodeDigest, reviewDeliveryTarget } from './current-review-evidence.js';
let seqCounter = 0;
const nid = (p) => `${p}_${(++seqCounter).toString(36)}_${Date.now().toString(36)}`;
function requiresNoCodeVerification(handoff) {
    return Object.prototype.hasOwnProperty.call(handoff?.metadata ?? {}, 'no_code_change')
        || !hasDeliveryEvidence(handoff);
}
function acceptanceResultsDigest(results) {
    return canonicalDigest(results.map(result => ({
        ref: result.ref, status: result.status, detail: result.detail,
        evidenceRefs: [...result.evidenceRefs].sort(),
    })).sort((left, right) => left.ref.localeCompare(right.ref)));
}
/** 首句：trim 后按首个换行或「。？！ 」截断；超长兜底 40 字（需求标题规范化）。 */
export function firstSentence(text) {
    const t = text.trim();
    const cut = t.search(/[\n。？！]/);
    const s = cut === -1 ? t : t.slice(0, cut);
    return s.trim().slice(0, 40);
}
function contractRefKey(ref) {
    return `${ref.id}@${ref.revision}:${ref.digest}`;
}
class CompletionGuardTimeout extends Error {
}
// Bound only the read-only check. Never race an event append or release a writer mid-commit.
// Leave headroom for cleanup before a competing FileEventStore writer times out at 30s.
async function boundedCompletionRead(read) {
    const controller = new AbortController();
    let timer;
    try {
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const error = new CompletionGuardTimeout('completion-guard-timeout');
                reject(error);
                controller.abort(error);
            }, 25_000);
        });
        return await Promise.race([read(controller.signal), deadline]);
    }
    finally {
        clearTimeout(timer);
    }
}
export function contractGateFailureCategory(outcome) {
    if (outcome.kind === 'needs-evidence') {
        switch (outcome.code) {
            case 'execution-capability-unavailable':
            case 'execution-timeout-unavailable':
            case 'green-verification-required':
            case 'worktree-unavailable':
            case 'green-infrastructure':
            case 'project-method-source-unreadable':
                return 'environment-unavailable';
        }
    }
    return 'runtime-assembly';
}
function currentGreenFailureBudget(state, chainId, obligationId) {
    const window = currentRuntimeGreenQualityWindow(state, chainId, obligationId);
    if (window)
        return {
            count: countRuntimeGreenWindowFailures(state, window),
            limit: window.limit,
            reservedCount: countRuntimeGreenWindowReservations(state, window),
        };
    if (state.runtime.adoptedChains.has(chainId))
        return null;
    const contracts = state.contracts;
    const limit = contracts?.budgetLimits.get(`${chainId}:${obligationId}`);
    if (!contracts || !Number.isSafeInteger(limit) || limit <= 0)
        return null;
    return { count: countTrueGreenFailures([...contracts.failureLedger.values()], chainId, obligationId), limit: limit, reservedCount: 0 };
}
/** 默认链标题：【需求】<一句话需求描述>。来源优先级 /plan: rest 首句 → checklist.problem 首句 → 未命名需求。 */
export function buildChainTitle(requirementName, _openspecRest, problem) {
    const src = (requirementName && requirementName.trim()) || problem.trim();
    return `【需求】${src ? firstSentence(src) : '未命名需求'}`;
}
/** The advice section reader lives in domain/advice-transfer so the rework transfer and the
 * delivery check cannot drift apart. */
function reviewAdviceSection(body) {
    return extractAdviceSection(body);
}
/** 返工卡「本轮修复清单」节（2026-09-15 P0-3）：系统确定性注入上一轮评审 issues 全文——
 *  旧实现 body 逐字拷贝源卡，返工方看不到要修什么 → 全文重写 → 判据面再生（ch_1_mu235xfz 根因 L1/L4）。 */
function appendIssueTextFields(lines, issue) {
    if (issue.problem)
        lines.push(`  - 违反: ${issue.problem}`);
    if (issue.detail && issue.detail !== issue.problem) {
        lines.push(`  - ${issue.problem ? 'detail' : '说明'}: ${issue.detail}`);
    }
    const suggestion = issue.suggestion || issue.fix;
    if (suggestion)
        lines.push(`  - 建议改法: ${suggestion}`);
    if (issue.suggestion && issue.fix && issue.suggestion !== issue.fix)
        lines.push(`  - fix: ${issue.fix}`);
}
function reworkChecklistSection(issues) {
    if (!issues || issues.length === 0)
        return '\n\n## 本轮修复清单\n未提供 issues；先核对上轮拒绝原因，不猜测修复范围。';
    const unresolved = issues.filter((i) => i.resolved !== true);
    const resolved = issues.filter((i) => i.resolved === true);
    const lines = [
        '',
        '',
        '## 本轮修复清单（系统确定性注入：上一轮评审未通过项）',
        `上一轮评审共 ${issues.length} 条：未修复 ${unresolved.length} 条、已修复 ${resolved.length} 条。`,
        '本卡为返工轮：只做定点修复，禁止无关联的全文重写与任务编号重排（2026-09-15 收敛决议）。',
    ];
    if (unresolved.length > 0) {
        lines.push('### 未修复（本轮必须处理）');
        for (const i of unresolved) {
            lines.push(`- [${i.severity}] ${i.title}`);
            if (i.refs?.length)
                lines.push(`  - 关联任务项: ${i.refs.join(', ')}`, `  - refs: ${JSON.stringify(i.refs)}`);
            if (i.legacy !== undefined)
                lines.push(`  - legacy: ${i.legacy}`);
            if (i.evidence)
                lines.push(`  - evidence: ${JSON.stringify(i.evidence)}`);
            if (i.location)
                lines.push(`  - 定位: ${i.location}`);
            if (i.basis)
                lines.push(`  - 依据: ${i.basis}`);
            appendIssueTextFields(lines, i);
        }
    }
    if (resolved.length > 0) {
        lines.push('### 已修复（不需再改，保持现状）');
        for (const i of resolved) {
            lines.push(`- [${i.severity}] ${i.title}`);
            if (i.refs?.length)
                lines.push(`  - 关联任务项: ${i.refs.join(', ')}`, `  - refs: ${JSON.stringify(i.refs)}`);
            if (i.legacy !== undefined)
                lines.push(`  - legacy: ${i.legacy}`);
            if (i.evidence)
                lines.push(`  - evidence: ${JSON.stringify(i.evidence)}`);
            if (i.location)
                lines.push(`  - 定位: ${i.location}`);
            if (i.basis)
                lines.push(`  - 依据: ${i.basis}`);
            appendIssueTextFields(lines, i);
        }
    }
    return lines.join('\n');
}
function storedContractEvent(event, taskId) {
    const { type, ...payload } = event;
    return { chainId: event.chainId, taskId, kind: type, payload, author: 'system', at: Date.now() };
}
function withInitialGreenWindows(state, events) {
    const expanded = [];
    const addedIds = new Set();
    for (const event of events) {
        expanded.push(event);
        if (event.kind !== 'contract/plan-adopted' || !state.runtime.adoptedChains.has(event.chainId))
            continue;
        const adoption = event.payload;
        const plan = [...events].reverse().filter(candidate => candidate.kind === 'contract/plan-proposed')
            .map(candidate => candidate.payload['plan'])
            .find(candidate => candidate && canonicalDigest(candidate.ref) === canonicalDigest(adoption.planRef))
            ?? state.contracts?.plans.get(`${adoption.planRef.id}:${adoption.planRef.revision}`);
        if (!plan || canonicalDigest(plan.ref) !== canonicalDigest(adoption.planRef)) {
            throw new Error('runtime quality window requires the adopted plan artifact');
        }
        const policyRef = contractRefKey(plan.body.policyRef);
        const planRef = contractRefKey(adoption.planRef);
        const obligations = new Set(plan.body.items.filter(item => item.method === 'automated')
            .flatMap(item => item.obligationIds));
        for (const obligationId of obligations) {
            const limit = adoption.budgetSnapshot[obligationId];
            if (!Number.isSafeInteger(limit) || limit <= 0) {
                throw new Error(`runtime quality window limit missing for ${obligationId}`);
            }
            const id = `quality-initial:${canonicalDigest([event.chainId, planRef, obligationId])}`;
            if (state.runtime.qualityWindows.has(id) || addedIds.has(id))
                continue;
            addedIds.add(id);
            const controlRef = `plan-adoption:${event.chainId}:${planRef}`;
            expanded.push({
                chainId: event.chainId, taskId: null, kind: 'runtime/quality-extension-granted',
                payload: { window: {
                        id, chainId: event.chainId, scope: { kind: 'green', obligationId },
                        grantRef: controlRef, policyRef, planRef, limit,
                        startingSeq: (state.events.at(-1)?.seq ?? -1) + expanded.length + 1,
                        createdByControlId: controlRef,
                    }, controlRef, expectedContractRefs: [policyRef, planRef] },
                author: 'system', at: Date.now(),
            });
        }
    }
    return expanded;
}
function sameStringList(left, right) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}
/**
 * Classify one block into a failure fact.
 *
 * A block that a role raised on its own card is that role's report: it keeps
 * the category but never claims machine-proven confidence.
 */
function blockFailureFact(reason, author) {
    const roleReported = author === 'p' || author === 'pt' || author === 'w'
        || author === 'd' || author === 'dt';
    const base = completionFailureFact(reason, 'task-blocked', []);
    const fact = {
        ...base,
        source: roleReported ? 'role-report' : 'system',
        confidence: roleReported ? 'reported' : 'verified',
    };
    return roleReported ? normalizeRoleReportedFact(fact) : fact;
}
/** Build a correction reason carrying field path, expectation, received value and fix for each missing delivery key. */
export function formatDeliveryRequiredReason(missing, metadata) {
    const details = missing.map(entry => {
        const key = deliveryFieldName(entry);
        const value = metadata[key];
        const received = value === undefined ? 'missing' : typeof value === 'string' && value.length === 0 ? 'empty string' : typeof value;
        const detail = entry === key ? '' : ' (' + entry.slice(key.length).trim() + ')';
        return 'metadata.' + key + ': expected required non-empty value; received ' + received + detail + '; fix: add metadata.' + key + ' as a handoff.metadata top-level key and call kanban_complete again';
    });
    return 'delivery required: ' + missing.join(', ') + ' | ' + details.join(' | ');
}
const reviewCitationPath = 'metadata.review_evidence.issues[].refs';
const reviewCitationFailure = /^checklist-review-refs-(?:invalid|out-of-scope):/;
const reviewRefGuide = 'Use checklist or planned requirement IDs in issues[].refs. Put current evidence IDs in evidenceRefs. See kanban_completion_descriptor.systemFacts.reviewReferenceIndex.';
function pendingReviewIssue(role, review) {
    if (!isPlainRecord(review) || (role !== 'dt' && role !== 'pt'))
        return null;
    const field = role === 'pt' ? 'verdict' : 'acceptance';
    if (review[field] !== 'needs-evidence')
        return null;
    return {
        layer: 'descriptor', path: 'metadata.review_evidence.' + field, owner: role,
        actual: 'needs-evidence', expected: 'a review decision supported by current evidence',
        fix: 'needs-evidence keeps this review open. Inspect the missing evidence and re-evaluate. If external input is required, use kanban_block with the exact gap. Never change a verdict just to complete the task.',
    };
}
export function formatCompletionPreflightReason(result) {
    if (result.ok)
        return 'completion preflight passed';
    const lines = result.errors.map((error, index) => `${index + 1}. [${error.layer}] ${error.path}: expected ${error.expected}; received ${error.actual}; fix: ${error.fix}`);
    return `completion preflight failed (${result.errors.length}):\n` + lines.join('\n');
}
/**
 * Some completion gates do not merely reject the payload: the formal receiver
 * seals the task into `blocked` (an invalid D delivery, and the checklist
 * lifecycle for D/DT/W3). A preflight-only short circuit would silently
 * downgrade that authority to "correctable rejection and keep running", so
 * those layers must still reach the formal completion path.
 *
 * W publication failures use a correctable fact and therefore only append a
 * completion rejection in both paths; they keep the richer preflight message.
 */
export function completionPreflightRequiresAuthoritativeGate(result) {
    if (result.ok)
        return false;
    return result.errors.some(error => (error.layer === 'descriptor' && result.role === 'd')
        || (error.layer === 'checklist-lifecycle' && result.role !== 'p' && error.path !== reviewCitationPath));
}
function valueAtMetadataPath(metadata, path) {
    let value = metadata;
    for (const segment of path.split('.').filter(Boolean)) {
        const key = segment.replace(/\[\d+\]$/, '');
        if (!key)
            continue;
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            return undefined;
        value = value[key];
        const index = /\[(\d+)\]$/.exec(segment);
        if (index)
            value = Array.isArray(value) ? value[Number(index[1])] : undefined;
    }
    return value;
}
/** Bound one preflight value before it reaches an error message or an event. */
function describePreflightValue(value, max = 400) {
    if (value === undefined)
        return 'missing';
    try {
        return JSON.stringify(value).slice(0, max);
    }
    catch {
        return '<unserializable>';
    }
}
function descriptorIssue(role, metadata, raw) {
    const cleaned = raw.replace(/^\[contract-v2\]\s*/, '');
    const match = /^(?:delivery\.)?([A-Za-z0-9_.[\]]+)/.exec(cleaned);
    const path = match?.[1]?.replace(/\.+$/, '') || 'delivery';
    const actual = path === 'delivery' ? '<invalid delivery>' : valueAtMetadataPath(metadata, path);
    return {
        layer: 'descriptor',
        path: path === 'delivery' ? 'metadata' : `metadata.${path}`,
        // The rule text is model-authored input only in the sense that it quotes metadata
        // paths; bound its length so one bad field cannot flood the preflight response.
        expected: (cleaned || 'a value matching the current role completion descriptor').slice(0, 400),
        actual: describePreflightValue(actual),
        fix: path === 'delivery'
            ? 'Read kanban_completion_descriptor and submit an object with its required keys.'
            : `Correct metadata.${path} using kanban_completion_descriptor.skeleton, then run kanban_complete dryRun.`,
        owner: role,
    };
}
/**
 * Classify one completion rejection into a failure fact.
 *
 * The fact records the source and the confidence next to the category: a
 * completion rejection is always a system check, so the confidence is
 * `verified`, and its disposition follows from the category.
 */
function completionFailureFact(reason, code, fields) {
    const category = /^(delivery required|completion preflight failed|D delivery invalid|delegation invalid|PT pass advice not transferred|checklist|checklist_contract|review evidence required|publication receipt invalid)/.test(reason)
        ? 'correctable-input'
        : /^contract-v2 (correctable|needs-evidence)/.test(reason)
            ? 'contract-evidence-missing'
            : /^(tdd-plan-review-required|contract-v2 method-revision-required)/.test(reason)
                ? 'contract-evidence-missing'
                : /^(model-unavailable|workspace-unknown|target-repo-|review-tool-unavailable|runner-interrupted)/.test(reason)
                    || /^kb-(unreachable|insufficient)/.test(reason)
                    ? 'environment-unavailable'
                    : /^(retry-exhausted|gave_up|infra-retry-exhausted):/.test(reason) || /gate bounced/.test(reason)
                        ? 'real-quality-failure'
                        : /permission denied/.test(reason)
                            ? 'permission-denied'
                            : 'unknown';
    const owner = category === 'permission-denied' || category === 'real-quality-failure'
        ? 'human-decision'
        : category === 'environment-unavailable' ? 'human-env'
            : category === 'correctable-input' || category === 'contract-evidence-missing' ? 'agent'
                : 'unknown';
    const fact = {
        category,
        source: 'system',
        confidence: 'verified',
        disposition: dispositionOf({ category, source: 'system', confidence: 'verified', disposition: 'correctable', code, detail: reason, owner, supplyAt: '', nextAction: '' }),
        code,
        detail: reason,
        owner,
        supplyAt: fields.length > 0 ? fields.join(', ') : 'the completion request',
        nextAction: fields.length > 0
            ? 'Correct metadata.' + fields.join(', metadata.') + ' and call kanban_complete again on this same task.'
            : 'Correct the listed fields and call kanban_complete again on this same task.',
    };
    return fact;
}
/**
 * The card a phase is allowed to create, derived from the server's own phase
 * model and the persisted delivery facts.
 *
 * The assignee and mode come from the R20 phase table. The canonical parents
 * are the semantic parents of that phase, and every one of them must already
 * carry the success fact that phase requires - a parent card that merely
 * exists does not prove the upstream delivery.
 */
function expectedPhaseCardOf(state, chainId, phase) {
    const chain = state.chains.get(chainId);
    const spec = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    if (!chain || chain.executionContractVersion !== 2 || chain.status !== 'executing'
        || !spec || spec.chainId !== chainId || spec.status !== 'approved')
        return null;
    const contracts = state.contracts;
    if (!contracts)
        return null;
    const active = resolveContract(contracts, chainId);
    if (!active.ok)
        return null;
    if (phase === 'p') {
        if (active.value.plan !== null)
            return null;
    }
    else if (phase === 'pt') {
        // The latest P card is the current plan producer. A blocked rework P must
        // not be masked by an earlier completed P.
        const p = [...state.tasks.values()].filter(task => task.chainId === chainId
            && task.assignee === 'p' && task.mode === 'openspec').at(-1);
        const proposal = p ? [...contracts.planProposals.values()].filter(value => value.chainId === chainId
            && value.producerTaskId === p.id).at(-1) : undefined;
        const decision = p ? state.handoffs.get(p.id)?.metadata['pt_decision'] : undefined;
        if (!p || p.status !== 'done' || !proposal || !decision
            || typeof decision !== 'object' || Array.isArray(decision)
            || decision['needed'] !== true
            || canonicalDigest(proposal.plan.body) !== proposal.plan.ref.digest
            || canonicalDigest(proposal.plan.body.policyRef) !== canonicalDigest(active.value.policy.ref)
            || !validateProposedPlan(proposal.plan.body, active.value.policy).ok)
            return null;
    }
    else if (!active.value.plan) {
        return null;
    }
    const action = nextContractAction({
        board: state,
        cursor: { chainId, phase, sessionId: null, waitingOn: null },
    }, chainId);
    if (action.kind !== 'create' || action.phase !== phase)
        return null;
    let target = {
        assignee: action.assignee,
        mode: action.mode,
        parents: [...action.parentIds],
    };
    if (phase === 'w3') {
        const selected = selectFinalDParent(state, chainId, target.parents);
        if (!selected.ok)
            return null;
        target = { ...target, parents: [selected.finalD.id] };
    }
    for (const parentId of target.parents) {
        const parent = state.tasks.get(parentId);
        if (!parent || parent.chainId !== chainId
            || (parent.status !== 'done' && parent.status !== 'archived'))
            return null;
    }
    return target;
}
function nextPhaseCardRevision(state, chainId, phase) {
    const revisions = [...state.runtime.phaseCards.values()]
        .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase)
        .map(receipt => receipt.phaseRevision);
    return Math.max(0, ...revisions) + 1;
}
function sameV2CompletionRequest(task, submitted, stored) {
    const { completedAt: _submittedAt, ...request } = submitted;
    const { completedAt: _storedAt, ...receipt } = stored;
    if (task.assignee === 'd' && task.mode === 'execute') {
        const tdd = request.metadata?.['tdd'];
        const saved = receipt.metadata?.['tdd'];
        if (tdd && typeof tdd === 'object' && !Array.isArray(tdd) && 'items' in tdd && Array.isArray(tdd.items)
            && saved && typeof saved === 'object' && 'items' in saved && Array.isArray(saved.items)) {
            const originals = saved.items;
            const items = tdd.items.map((item, index) => {
                const original = originals[index];
                if (!item || typeof item !== 'object' || Array.isArray(item) || 'greenRunRef' in item
                    || !original?.greenRunRef || original.itemId !== item.itemId)
                    return item;
                return { ...item, greenRunRef: original.greenRunRef };
            });
            request.metadata = { ...request.metadata, tdd: { ...tdd, items } };
        }
    }
    return canonicalDigest(request) === canonicalDigest(receipt);
}
/**
 * A terminal card can only replay its original delivery receipt.
 *
 * The check runs after the caller's permission and chain-writability checks,
 * so a stale or wrong-role session learns nothing about another task's
 * delivery. A conflicting request is refused instead of rewriting history.
 */
function replayTerminalCompletion(state, task, handoff) {
    if (task.status !== 'done' && task.status !== 'archived')
        return null;
    const stored = state.handoffs.get(task.id);
    if (stored && sameV2CompletionRequest(task, handoff, stored))
        return task;
    throw new Error('task already completed with a different delivery request: ' + task.id);
}
/**
 * Normalize the human's per-scenario results against the approved candidate.
 *
 * A ref the candidate does not contain is dropped — the human cannot invent a
 * scenario that the approved contract does not define. A scenario the human
 * did not judge keeps its pending status: 待验 and 暂缓 never become a pass.
 */
function normalizeAcceptanceResults(scenarios, submitted) {
    const byRef = new Map(submitted.map(result => [result.ref, result]));
    return scenarios.map(scenario => {
        const match = byRef.get(scenario.ref);
        if (!match) {
            return {
                ref: scenario.ref, status: 'pending', detail: '',
                evidenceRefs: [], updatedAt: Date.now(),
            };
        }
        return {
            ref: scenario.ref, status: match.status, detail: match.detail,
            evidenceRefs: [...match.evidenceRefs], updatedAt: match.updatedAt || Date.now(),
        };
    });
}
function sameReviewTarget(current, expected) {
    if (!current || canonicalDigest(current.policyRef) !== canonicalDigest(expected.policyRef)
        || canonicalDigest(current.planRef) !== canonicalDigest(expected.planRef)
        || current.taskId !== expected.taskId)
        return false;
    return expected.kind === 'plan' || current.codeDigest === expected.codeDigest;
}
function optionalReviewTarget(schema) {
    return {
        ...schema,
        ...(schema.required ? { required: schema.required.filter(key => key !== 'target') } : {}),
        ...(schema.anyOf ? { anyOf: schema.anyOf.map(optionalReviewTarget) } : {}),
        ...(schema.oneOf ? { oneOf: schema.oneOf.map(optionalReviewTarget) } : {}),
        ...(schema.allOf ? { allOf: schema.allOf.map(optionalReviewTarget) } : {}),
    };
}
/** DT 一致性输入通道（C7/M1，纯函数：只读 task parents / rework 溯源与 handoffs 映射，零 IO）：
 * 从 DT 卡 parents 对应任务的 handoff 取第一个 metadata.tdd.runner 非空字符串——
 * 首评卡父卡是 D 交卡；**复审卡父卡是 D 返工卡**，返工 D 未必重报 tdd.runner（未重报时 DT 侧
 * 正确写 go-unit 反而会被判不一致而误拦），故直接 parents 无 runner 时沿 `reworkOfTaskId`
 * 有界回溯原 D 卡（≤3 层、带去重防环），取第一个非空 runner。
 * 全部都没有 → null（validateReviewEvidence 回落 'vitest'，现网兼容）。 */
export const MAX_RUNNER_LOOKBACK_HOPS = 3;
export function resolveDeclaredRunner(parents, handoffs, tasks) {
    const runnerOf = (taskId) => {
        const tdd = (handoffs.get(taskId)?.metadata ?? {})['tdd'];
        if (!tdd || typeof tdd !== 'object' || Array.isArray(tdd))
            return null;
        const runner = tdd.runner;
        return typeof runner === 'string' && runner.trim() ? runner.trim() : null;
    };
    for (const parentId of parents) {
        const direct = runnerOf(parentId);
        if (direct)
            return direct;
        const seen = new Set(parents);
        let current = tasks.get(parentId)?.reworkOfTaskId ?? null;
        for (let hop = 0; hop < MAX_RUNNER_LOOKBACK_HOPS && current; hop++) {
            if (seen.has(current))
                break;
            seen.add(current);
            const inherited = runnerOf(current);
            if (inherited)
                return inherited;
            current = tasks.get(current)?.reworkOfTaskId ?? null;
        }
    }
    return null;
}
/** 看板领域门面：三界面（工具/CLI/UI）统一路由的唯一入口。 */
const reservationQueueKey = Symbol.for('dsh-swarm.runtime-reservation-queues');
const reservationGlobal = globalThis;
const reservationQueues = reservationGlobal[reservationQueueKey] ??= new Map();
/** 缺跨进程写锁的存储只报告一次，避免每个服务实例刷屏。 */
let missingWriteLockReported = false;
/** Watchdog stale-reclaim reason prefix; see `staleReclaimUnsound`. */
const STALE_RECLAIM_REASON = /^stale-reclaim:/u;
export class KanbanService {
    state;
    store;
    /** 已投影到的日志字节偏移；下一次快照只读这之后新增的事件。 */
    projectedOffset = 0;
    reviewContextResolver;
    contractArtifacts = null;
    // kb_url host 前缀硬校验基准（config.wikiVault.baseUrl）。null = 不校验前缀（兼容测试/旧调用）。
    // 配置面板热生效：改为 getter，每次校验时取最新值——改 baseUrl 无需重建服务。
    getKbUrlBase;
    runtimeControlVerifier = null;
    runtimeBlockedDispositionVerifier = null;
    emitQueue = Promise.resolve();
    completingTasks = new Set();
    phaseCardAdmissions = new WeakMap();
    listeners = new Set();
    // W3 收尾钩子（dispatcher 注入：先审计产物归属，再请求人工合入确认）。
    onChainExecutionDoneHook = null;
    // W2/W3 完成互链登记钩子（dispatcher 注入：拿 page_path → 机械写三方互链，失败不阻塞完成）
    onTaskCompletedHook = null;
    gateV2Hook = null;
    gateV2CompletionHook = null;
    reviewCompletionPreflight = null;
    // 评审证据核验钩子（PR2，非阻塞）：仅 DT 卡 complete 时调用，结果只发 review/evidence-check 事件留痕
    // （differs/could-not-replay 不阻塞 complete、不改 verdict——转人工信号走事件流）。
    evidenceCheckHook = null;
    // OpenSpec checklist 生命周期闸钩子（独立单槽，不覆盖 gateHook）：D/DT/W3 complete 前只读核对
    // 真实 tasks.md。ok=false 或 hook 异常 → task/blocked + 拒绝 complete；legacy → 兼容放行留痕；null=不适用。
    checklistLifecycleHook = null;
    planningStore;
    getV2AdmissionMode;
    /** Configured D true-failure budget per obligation; the service owns the limit. */
    greenFailureLimit;
    constructor(store, getKbUrlBase, planningStore, reviewContextResolver, getV2AdmissionMode = () => 'closed') {
        this.planningStore = planningStore;
        this.store = store;
        this.getKbUrlBase = getKbUrlBase ?? null;
        this.reviewContextResolver = reviewContextResolver;
        this.getV2AdmissionMode = getV2AdmissionMode;
        // 同步重投影，消除"构造后立即调用基于空状态"的竞态
        this.state = project(store.readAllSync());
        this.projectedOffset = store.consumedOffset?.() ?? 0;
        if (planningStore)
            projectPlanningJournal(planningStore.readAllSync());
        if (!store.withExclusive && !missingWriteLockReported) {
            missingWriteLockReported = true;
            console.warn('[dsh-swarm] event store has no cross-process write lock; concurrent writers can lose events');
        }
    }
    /** Whether this event log can coordinate writes across OS processes. */
    get crossProcessWriteLockEnabled() {
        return typeof this.store.withExclusive === 'function';
    }
    /** Bind the service-only control authority verifier once during plugin assembly. */
    setRuntimeControlVerifier(verifier) {
        if (this.runtimeControlVerifier && this.runtimeControlVerifier !== verifier) {
            throw new Error('runtime control verifier is already bound');
        }
        this.runtimeControlVerifier = verifier;
    }
    setRuntimeBlockedDispositionVerifier(verifier) {
        if (this.runtimeBlockedDispositionVerifier && this.runtimeBlockedDispositionVerifier !== verifier) {
            throw new Error('runtime blocked disposition verifier is already bound');
        }
        this.runtimeBlockedDispositionVerifier = verifier;
    }
    planningQueue = Promise.resolve();
    /** Session identity must be derived from the authenticated execution context by the caller. */
    async beginPlanningFacts(sessionId, repoDir) {
        const scope = { sessionId, repoDir, generation: randomUUID() };
        const operation = this.planningQueue.then(async () => {
            if (!this.planningStore)
                throw new Error('[planning-facts-unavailable] Trusted planning journal is unavailable');
            const event = { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/facts-begun', payload: { scope } };
            const current = this.planningStore.readAllSync();
            projectPlanningJournal([...current, { ...event, seq: current.length }]);
            await this.planningStore.append(event);
            return scope;
        });
        this.planningQueue = operation.then(() => { }, () => { });
        return operation;
    }
    /** Only a trusted prefetch producer may register its own result. */
    async recordPlanningFacts(scope, ref, sessionId) {
        const operation = this.planningQueue.then(async () => {
            if (!this.planningStore || !this.contractArtifacts)
                throw new Error('[planning-facts-unavailable] Journal or artifact store unavailable');
            if (scope.sessionId !== sessionId)
                throw new Error('[planning-facts-context] Session mismatch');
            await readPlanningFactsArtifact(this.contractArtifacts, scope, ref);
            const current = this.planningStore.readAllSync();
            const event = { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/facts-recorded', payload: { scope, ref } };
            projectPlanningJournal([...current, { ...event, seq: current.length }]);
            await this.planningStore.append(event);
        });
        this.planningQueue = operation.then(() => { }, () => { });
        return operation;
    }
    async readPlanningFacts(sessionId, repoDir) {
        const operation = this.planningQueue.then(async () => {
            if (!this.planningStore || !this.contractArtifacts)
                throw new Error('[planning-facts-unavailable] Journal or artifact store unavailable');
            const entry = projectPlanningFactsJournal(this.planningStore.readAllSync()).get(sessionId);
            if (!entry || entry.scope.repoDir !== repoDir)
                return null;
            const results = [];
            for (const ref of entry.refs)
                results.push(await readPlanningFactsArtifact(this.contractArtifacts, entry.scope, ref));
            return { scope: structuredClone(entry.scope), results };
        });
        this.planningQueue = operation.then(() => { }, () => { });
        return operation;
    }
    planningRecords(scope, sessionId) {
        planningScopeKey(scope);
        if (sessionId !== scope.sessionId)
            throw new Error('[runner-scan-pending-context] Session does not own the planning scope');
        if (!this.planningStore)
            throw new Error('[runner-scan-pending-unavailable] Trusted planning journal is unavailable');
        return projectPlanningJournal(this.planningStore.readAllSync());
    }
    async readPendingRunnerScan(scope, sessionId) {
        await this.planningQueue;
        return structuredClone(this.planningRecords(scope, sessionId).get(planningScopeKey(scope)) ?? null);
    }
    async readV2AcceptanceRequest(requestId) {
        await this.planningQueue;
        if (!this.planningStore)
            throw new Error('[v2-acceptance-journal-unavailable] Trusted planning journal is unavailable');
        const record = projectV2AcceptanceJournal(this.planningStore.readAllSync()).get(requestId) ?? null;
        return record ? structuredClone(record) : null;
    }
    async latestV2AcceptanceRequest(binding) {
        await this.planningQueue;
        if (!this.planningStore)
            throw new Error('[v2-acceptance-journal-unavailable] Trusted planning journal is unavailable');
        const matching = [...projectV2AcceptanceJournal(this.planningStore.readAllSync()).values()]
            .filter(value => canonicalDigest(value.binding) === canonicalDigest(binding));
        return matching.length ? structuredClone(matching.at(-1)) : null;
    }
    isV2AcceptanceConsumed(requestId) {
        return [...this.state.chains.values()].some(chain => chain.v2Acceptance?.requestId === requestId);
    }
    async registerV2AcceptanceRequest(requestId, binding) {
        return this.updateV2AcceptanceRequest(requestId, prior => {
            if (prior) {
                if (canonicalDigest(prior.binding) !== canonicalDigest(binding)) {
                    throw new Error('[v2-acceptance-journal-conflict] Request ID is already bound to a different target');
                }
                return null;
            }
            const all = projectV2AcceptanceJournal(this.planningStore.readAllSync());
            const latest = [...all.values()].filter(value => canonicalDigest(value.binding) === canonicalDigest(binding)).at(-1);
            if (requestId !== v2AcceptanceRequestId(binding, latest?.requestId)
                || (latest && (!latest.receipt
                    || latest.receipt.answeredAt + V2_ACCEPTANCE_TTL_MS > Date.now()
                    || this.isV2AcceptanceConsumed(latest.requestId)))) {
                throw new Error('[v2-acceptance-journal-invalid] Acceptance renewal is not available');
            }
            return {
                chainId: null, taskId: null, author: 'system', at: Date.now(),
                kind: 'planning/acceptance-requested', payload: { requestId, binding },
            };
        });
    }
    async recordV2AcceptanceDecision(requestId, receipt) {
        return this.updateV2AcceptanceRequest(requestId, prior => {
            if (!prior)
                throw new Error('[v2-acceptance-journal-invalid] Acceptance request was not registered');
            if (prior.receipt) {
                if (canonicalDigest(prior.receipt) !== canonicalDigest(receipt)) {
                    throw new Error('[v2-acceptance-journal-conflict] Acceptance request already has a different decision');
                }
                return null;
            }
            return {
                chainId: null, taskId: null, author: 'system', at: Date.now(),
                kind: 'planning/acceptance-decided', payload: { requestId, receipt },
            };
        });
    }
    async updateV2AcceptanceRequest(requestId, build) {
        let result;
        const operation = this.planningQueue.then(async () => {
            if (!this.planningStore)
                throw new Error('[v2-acceptance-journal-unavailable] Trusted planning journal is unavailable');
            const current = this.planningStore.readAllSync();
            const records = projectV2AcceptanceJournal(current);
            const event = build(records.get(requestId) ?? null);
            if (event) {
                projectPlanningJournal([...current, { ...event, seq: current.length }]);
                await this.planningStore.appendBatch([event]);
            }
            result = projectV2AcceptanceJournal(this.planningStore.readAllSync()).get(requestId);
        });
        this.planningQueue = operation.catch(() => { });
        await operation;
        if (!result)
            throw new Error('[v2-acceptance-journal-invalid] Acceptance request record is missing');
        return structuredClone(result);
    }
    async updatePlanningScan(scope, sessionId, build) {
        let result;
        const operation = this.planningQueue.then(async () => {
            const records = this.planningRecords(scope, sessionId);
            const key = planningScopeKey(scope);
            const event = build(records.get(key) ?? null);
            if (event) {
                const current = this.planningStore.readAllSync();
                projectPlanningJournal([...current, { ...event, seq: current.length }]);
                await this.planningStore.appendBatch([event]);
            }
            result = projectPlanningJournal(this.planningStore.readAllSync()).get(key);
        });
        this.planningQueue = operation.catch(() => { });
        await operation;
        if (!result)
            throw new Error('[runner-scan-pending-invalid] Pending record is missing');
        return structuredClone(result);
    }
    async recordPendingRunnerScan(scope, ref, sessionId) {
        return this.updatePlanningScan(scope, sessionId, prior => {
            if (prior && canonicalDigest(prior.ref) === canonicalDigest(ref))
                return null;
            return { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/scan-recorded', payload: { scope, ref } };
        });
    }
    async approvePendingRunnerScan(scope, ref, approval, sessionId) {
        return this.updatePlanningScan(scope, sessionId, prior => prior?.approval && canonicalDigest(prior.ref) === canonicalDigest(ref) && canonicalDigest(prior.approval) === canonicalDigest(approval)
            ? null : { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/scan-approved', payload: { scope, ref, approval } });
    }
    async intendPendingRunnerScanWrite(scope, ref, intent, sessionId) {
        return this.updatePlanningScan(scope, sessionId, prior => prior?.writeIntent && canonicalDigest(prior.ref) === canonicalDigest(ref) && canonicalDigest(prior.writeIntent) === canonicalDigest(intent)
            ? null : { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/write-intended', payload: { scope, ref, intent } });
    }
    async consumePendingRunnerScan(scope, ref, approvalRef, savedRef, sessionId, checklistArtifact) {
        return this.updatePlanningScan(scope, sessionId, prior => prior?.savedRef === savedRef && canonicalDigest(prior.ref) === canonicalDigest(ref) && prior.approval?.approvalRef === approvalRef
            && canonicalDigest(prior.approval.checklistArtifact) === canonicalDigest(checklistArtifact) && prior.writeIntent?.targetRef === savedRef
            ? null : { chainId: null, taskId: null, author: 'system', at: Date.now(), kind: 'planning/scan-consumed', payload: { scope, ref, approvalRef, savedRef, checklistArtifact } });
    }
    /** Historical chains are replayable but not writable. */
    assertWritableChain(chainId) {
        const chain = chainId ? this.state.chains.get(chainId) : null;
        if (isHistoricalChain(chain))
            throw new Error('legacy-chain-read-only: ' + chainId);
    }
    async emit(ev) {
        let emitted;
        const pending = this.emitQueue.then(async () => {
            emitted = await this.withExclusiveWrite(async () => {
                // Heartbeats only append a timestamp. Refresh under the same lock,
                // but avoid copying the entire event history for every tick.
                if (ev.kind === 'task/heartbeat')
                    this.refreshProjection();
                else
                    this.state = this.snapshotSync();
                this.assertWritableChain(ev.chainId);
                const candidate = applyTo(this.state, { ...ev, seq: -1 });
                const full = await this.store.append(ev);
                this.state = { ...candidate, events: [...candidate.events.slice(0, -1), full] };
                return full;
            });
            this.publish(emitted);
        });
        this.emitQueue = pending.catch(() => { });
        await pending;
        return emitted;
    }
    /**
     * Run one write under the event log's cross-process lock.
     *
     * The in-process emit queue already serialises writes of one service instance;
     * the store lock serialises instances that share one event log across OS
     * processes. Both apply — neither replaces the other.
     *
     */
    async withExclusiveWrite(operation) {
        const withExclusive = this.store.withExclusive;
        if (!withExclusive)
            return operation();
        return withExclusive.bind(this.store)(operation);
    }
    /** A correctable completion rejection is feedback on the same round. It must not
     *  terminalize the task: the role keeps ownership and can resubmit immediately. */
    async rejectCompletion(task, code, fields, reason, evidenceRefs = [], nextAction) {
        // fields 里可能混着「字段名 + 括号说明」；落事件与 nextAction 只保留真实字段名，
        // 否则会拼出不存在的字段（2026-11-26 P 卡）。
        // Gate paths include opaque plan IDs, not metadata key descriptions.
        const names = [...new Set(nextAction ? fields : fields.map(deliveryFieldName))];
        const priorRejections = this.state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected').length;
        const resolvedNextAction = nextAction ?? completionAction(code, names);
        const fact = { ...completionFailureFact(reason, code, names), nextAction: resolvedNextAction };
        await this.emit({
            chainId: task.chainId, taskId: task.id, kind: 'task/completion-rejected',
            payload: {
                code, fields: names, reason, attempt: priorRejections + 1,
                evidenceRefs: [...evidenceRefs],
                nextAction: resolvedNextAction,
                failureFact: fact,
            },
            author: 'system', at: Date.now(),
        });
        throw new CompletionRejected(reason, fact);
    }
    /**
     * Whether the delivery is a no-code-change delivery whose bundle holds up
     * against the persisted facts.
     *
     * The bundle is a model claim; the commit hash has to be the current head
     * of the bound worktree, the named scenarios have to be approved scenarios
     * of this chain and the named verifications have to be persisted runs of
     * this chain.
     */
    async verifiedNoCodeChangeDelivery(handoff, task, gateRunRefs, state = this.state) {
        const bundle = noCodeChangeEvidence(handoff);
        if (!bundle)
            return false;
        const worktreeDir = handoff.metadata?.['worktree_dir'];
        const commitHash = handoff.metadata?.['commit_hash'];
        const branch = handoff.metadata?.['branch'];
        const claimedChanges = handoff.metadata?.['changed_files'];
        const hasClaimedChanges = Array.isArray(claimedChanges)
            ? claimedChanges.length > 0
            : typeof claimedChanges === 'string' && claimedChanges.trim().length > 0;
        if (typeof worktreeDir !== 'string' || !isAbsolute(worktreeDir)
            || commitHash !== bundle.commitHash || typeof branch !== 'string' || !branch.trim()
            || hasClaimedChanges)
            return false;
        const contracts = state.contracts;
        const active = contracts?.active.get(task.chainId);
        const plan = active?.planRef ? contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`) : undefined;
        const policy = active ? contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
        if (!contracts || !active?.planRef || !plan || !policy
            || canonicalDigest(plan.ref) !== canonicalDigest(active.planRef)
            || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef)
            || canonicalDigest(plan.body.policyRef) !== canonicalDigest(active.policyRef))
            return false;
        const bindings = approvedRepoBindings(policy.body);
        const deliveries = bindings.map((_, index) => reviewDeliveryTarget(handoff.metadata, index));
        for (const [index, binding] of bindings.entries()) {
            const delivery = deliveries[index];
            if (!delivery || !binding.baselineSha || !isAbsolute(delivery.worktree))
                return false;
            if (bindings.length > 1) {
                const anchor = deliveryAnchorForRepo(state.runtime, task.id, binding.repoDir);
                if (!anchor || anchor.chainId !== task.chainId || anchor.taskId !== task.id
                    || anchor.worktreeDir !== delivery.worktree || anchor.branch !== delivery.branch)
                    return false;
            }
            if (!await unchangedSourceTree({
                worktreeDir: delivery.worktree,
                baselineSha: binding.baselineSha,
                commit: delivery.commit,
            }))
                return false;
        }
        const approvedScenarioRefs = policy.body.targets.map(target => target.id);
        const allowedRuns = new Set(gateRunRefs);
        const coveredScenarios = new Set();
        const verificationRunIds = [];
        for (const ref of bundle.verificationRefs) {
            const run = contracts.runs.get(ref);
            const item = plan.body.items.find(value => value.id === run?.itemId && value.method === 'automated');
            const assessment = [...contracts.assessments.values()].find(value => value.runId === ref
                && value.producer === 'system-adapter' && value.authorTaskId === null
                && value.authorSessionId === run?.sessionId
                && certifiesAssessmentCategory(item?.verificationType, value.category));
            const target = deliveries[item?.repoIndex ?? 0];
            if (!target || !run || !item || !assessment || !allowedRuns.has(ref)
                || run.chainId !== task.chainId || run.taskId !== task.id || run.sessionId !== task.sessionId
                || run.origin !== 'd-gate' || canonicalDigest(run.policyRef) !== canonicalDigest(active.policyRef)
                || canonicalDigest(run.planRef) !== canonicalDigest(active.planRef)
                || canonicalDigest(run.obligationIds) !== canonicalDigest(item.obligationIds)
                || run.before.worktreeDir !== target.worktree || run.after.worktreeDir !== target.worktree
                || run.before.branch !== target.branch || run.after.branch !== target.branch
                || run.before.headSha !== target.commit || run.after.headSha !== target.commit
                || run.before.inputCoverage !== 'complete' || run.after.inputCoverage !== 'complete'
                || canonicalDigest(run.before) !== canonicalDigest(run.after)
                || !acceptedVerificationExit(run, assessment, item, policy.body) || run.process.signal !== null || run.process.timedOut
                || run.process.aborted || run.process.infrastructureError !== null
                || !run.stdout.complete || !run.stderr.complete
                || assessment.evidenceRefs.length === 0
                || assessment.evidenceRefs.some(evidence => !evidence.artifact.complete
                    || ![run.stdout, run.stderr, ...run.before.inputs, ...run.after.inputs]
                        .some(artifact => canonicalDigest(artifact) === canonicalDigest(evidence.artifact))))
                return false;
            verificationRunIds.push(ref);
            for (const targetId of item.targetIds)
                coveredScenarios.add(targetId);
        }
        return bundle.scenarioRefs.every(ref => coveredScenarios.has(ref)) && verifiedNoCodeChangeEvidence(handoff, {
            headSha: deliveries[0].commit,
            approvedScenarioRefs,
            verificationRunIds,
        }) !== null;
    }
    /** Human-facing classification. Unknown reasons stay unknown instead of being guessed. */
    blockDiagnosis(taskId, reason) {
        const previousBlocks = this.state.events.filter(event => event.taskId === taskId && event.kind === 'task/blocked');
        const previousRejections = this.state.events.filter(event => event.taskId === taskId && event.kind === 'task/completion-rejected');
        const { category, owner } = classifyBlockDiagnosis(reason);
        return {
            category, owner,
            diagnosis: {
                failedChecks: [reason],
                firstSeenSeq: previousBlocks[0]?.seq ?? (this.state.events.at(-1)?.seq ?? 0) + 1,
                attempts: previousRejections.length,
            },
            blockCount: previousBlocks.length + 1,
            rejectionCount: previousRejections.length,
        };
    }
    /** All system-issued blockers share one persisted diagnosis shape. */
    /** True when host activity after the newest heartbeat proves the card is live. */
    staleReclaimUnsound(taskId, task) {
        const lastBeat = task.heartbeats.at(-1);
        if (lastBeat === undefined)
            return false;
        for (const event of this.state.events) {
            if (event.taskId !== taskId)
                continue;
            if (event.kind !== 'task/claimed' && event.kind !== 'runtime/attempt-started')
                continue;
            if (event.at > lastBeat)
                return true;
        }
        return false;
    }
    blockedEvent(task, reason, author = 'system', signedFact, extra) {
        // An explicitly signed fact must be allowed to write a real block. The
        // implicit legacy path keeps its historical classification until each
        // write site is migrated with its own signed fact.
        if (signedFact)
            assertRealBlock(signedFact);
        const inferred = signedFact ?? blockFailureFact(reason, author);
        // A legacy or manual blocked event is itself the effective block outcome.
        // Normalize only that fallback so persisted disposition cannot contradict
        // the event kind; signed V2 facts still must derive through dispositionOf.
        const fact = signedFact ?? (inferred.disposition === 'blocked'
            ? inferred
            : { ...inferred, disposition: 'blocked' });
        const policy = this.state.runtime.adoptedChains.get(task.chainId);
        let blockEpoch;
        if (policy?.blockedDispositionVersion === 1) {
            const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
            const current = this.state.runtime.currentByTarget.get(runtimeTargetKey(target));
            const attempt = current?.attemptId
                ? [...this.state.runtime.attempts.values()].find(value => value.identity.attemptId === current.attemptId
                    && value.identity.roundId === current.roundId
                    && runtimeTargetKey(value.identity.target) === runtimeTargetKey(target))
                : undefined;
            if (current?.attemptId && !attempt)
                throw new Error('block epoch cannot bind the current runtime attempt');
            blockEpoch = { id: randomUUID(), identity: attempt?.identity ?? null, reasonDigest: canonicalDigest(reason) };
        }
        return {
            chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
            payload: {
                reason,
                ...(blockEpoch ? { blockEpoch } : {}),
                ...(extra?.rejectedHandoff ? { rejectedHandoff: extra.rejectedHandoff } : {}),
                ...this.blockDiagnosis(task.id, reason),
                ...(fact.code === 'revision-approval-required' ? { category: 'plan-revision-required', owner: fact.owner } : {}),
                // The block records the failure fact with its source and confidence.
                // A role that blocked its own card never presents itself as a
                // machine-proven fact.
                failureFact: fact,
            },
            author, at: Date.now(),
        };
    }
    /** Abandonment keeps the old card as a historical record and returns a
     *  structured recovery entry for the replacement's first prompt. */
    abandonedArchiveEvent(task, replacementId, reason, block, actor) {
        return {
            chainId: task.chainId, taskId: task.id, kind: 'task/archived', author: actor, at: Date.now(),
            payload: {
                replacedByTaskId: replacementId, reason, disposition: 'abandon',
                blockedSeq: block.seq, blockReason: String(block.payload['reason'] ?? ''),
            },
        };
    }
    refreshProjection() {
        const projected = this.projectIncremental();
        this.state = projected.state;
        this.projectedOffset = projected.offset;
    }
    /** Execution guards require a synchronous read of persisted task state. */
    snapshotSync() {
        this.refreshProjection();
        return structuredClone(this.state);
    }
    /**
     * Read-only current projection without cloning the whole board.
     *
     * Callers must not mutate the returned state or assume it stays isolated
     * across later writes; use snapshotSync() when a mutable or frozen snapshot
     * is required. The projection is copy-on-write, so reading a current view is
     * safe for synchronous and short-lived read-only verification work.
     */
    snapshotRef() {
        this.refreshProjection();
        return this.state;
    }
    /**
     * 增量投影：只把日志尾部新增事件应用到缓存状态。
     * 全量重投影是 O(事件数)：4572 条事件实测 ≈2.5s，而调度器每 2 秒取一次快照——
     * 等于常驻占满一个 CPU 核，还和宿主启动抢资源。增量后快照只读新增字节。
     * 日志被裁剪或重写（purge、外部改写）时退回全量投影，不在旧状态上叠加。
     */
    projectIncremental() {
        const store = this.store;
        if (!store.readAppendedSince) {
            const state = project(store.readAllSync());
            return { state, offset: store.consumedOffset?.() ?? 0 };
        }
        const base = this.state;
        const tail = store.readAppendedSince(this.projectedOffset);
        if (tail.kind === 'full')
            return { state: project(tail.events), offset: tail.offset };
        if (tail.events.length === 0)
            return { state: base, offset: tail.offset };
        const lastApplied = base.events.length > 0 ? base.events[base.events.length - 1].seq : -1;
        if (lastApplied < 0) {
            // 状态里存在未落号的占位事件（理论上不应发生）：不猜，直接全量重投影。
            const state = project(store.readAllSync());
            return { state, offset: store.consumedOffset?.() ?? 0 };
        }
        let next = base;
        const touched = new Set();
        for (const event of tail.events) {
            // emit 先并状态后落盘：这些事件已在缓存状态里，不能再叠加一次。
            if (event.seq <= lastApplied)
                continue;
            next = applyTo(next, event);
            touched.add(event.chainId);
        }
        if (touched.size > 0)
            assertAcceptancePolicyApproved(next, touched);
        return { state: next, offset: tail.offset };
    }
    async emitBatch(build) {
        return this.emitBatchAfterPreflight(null, build);
    }
    async emitBatchAfterPreflight(preflight, build, _refreshState = false) {
        let emitted = null;
        const pending = this.emitQueue.then(async () => {
            emitted = await this.withExclusiveWrite(async () => {
                this.state = this.snapshotSync();
                if (preflight)
                    await preflight();
                const built = typeof build === 'function' ? build(this.state) : build;
                if (built === null)
                    return null;
                const events = withInitialGreenWindows(this.state, built);
                let candidate = this.state;
                for (const event of events) {
                    this.assertWritableChain(event.chainId);
                    candidate = applyTo(candidate, { ...event, seq: -1 });
                }
                const full = await this.store.appendBatch([...events]);
                const priorEvents = candidate.events.slice(0, candidate.events.length - events.length);
                this.state = { ...candidate, events: [...priorEvents, ...full] };
                return full;
            });
            if (emitted)
                for (const event of emitted)
                    this.publish(event);
        });
        this.emitQueue = pending.catch(() => { });
        await pending;
        return emitted;
    }
    /** 注入 W3 收尾钩子（由调度层设置；仅一个消费者）。 */
    setOnChainExecutionDone(hook) {
        this.onChainExecutionDoneHook = hook;
    }
    /** 注入任务完成互链登记钩子（由调度层设置；仅一个消费者）。 */
    setOnTaskCompleted(hook) {
        this.onTaskCompletedHook = hook;
    }
    /** Inject the execution-contract-v2 gate boundary. It cannot return a legacy skip verdict. */
    setGateV2Hook(hook) {
        this.gateV2Hook = hook;
    }
    /** Re-read current inputs at the final serialized completion boundary. */
    setGateV2CompletionHook(hook) {
        this.gateV2CompletionHook = hook;
    }
    /** Provider-owned check that current D code/input verification can still be replayed before DT completion. */
    setReviewCompletionPreflight(hook) {
        this.reviewCompletionPreflight = hook;
    }
    async verifyReviewInputs(task) {
        if (!this.reviewCompletionPreflight)
            return {
                ok: false, kind: 'needs-evidence', code: 'review-current-input-verification-unavailable',
                paths: ['verification'], evidenceRefs: [], nextAction: 'Restore the production review input verifier',
            };
        return this.reviewCompletionPreflight(task);
    }
    /** Inject the reviewed content-addressed store used to persist immutable DT ReviewResults. */
    setContractArtifactStore(store) {
        this.contractArtifacts = store;
    }
    /** Inject the configured D true-failure budget used by plan adoption snapshots. */
    setGreenFailureLimit(limit) {
        this.greenFailureLimit = limit;
    }
    /** Provider-internal read probe for the injected review artifact store. */
    hasContractArtifactStore() {
        return this.contractArtifacts !== null;
    }
    async readApprovedPlanningChecklist(card) {
        const attachments = card.attachments.filter(item => item.name === 'approved-planning-checklist' && item.kind === 'other');
        if (!attachments.length)
            return undefined;
        if (attachments.length !== 1 || card.status !== 'approved' || !this.contractArtifacts)
            throw new Error('approved planning snapshot unavailable');
        const startRef = JSON.parse(attachments[0].ref);
        const raw = await this.contractArtifacts.readJson(startRef);
        if (canonicalDigest(raw) !== startRef.sha256 || raw?.kind !== 'planning-start-approval'
            || raw.version !== 1 || typeof raw.checklistRef !== 'string' || !raw.checklist
            || validatePlanningChecklist(raw.checklist).length)
            throw new Error('approved planning snapshot invalid');
        const identity = parseChecklistIdentityAttachment(card.attachments);
        const snapshot = checklistIdentityOf(raw.checklistRef, { ...raw.checklist, startApprovalRef: startRef });
        if (!identity.ok || canonicalDigest(identity.value) !== canonicalDigest(snapshot))
            throw new Error('approved planning snapshot identity mismatch');
        const { executionContract: _approval, startApprovalRef: _start, ...checklist } = raw.checklist;
        return checklist;
    }
    /**
     * Archive a revision candidate content and return its immutable reference.
     *
     * The candidate must be stored before it can be referenced: the contract
     * requires the artifact to be a complete, content-addressed archive entry,
     * not a model-written claim about where the proposal lives.
     */
    async archiveRevisionCandidate(content) {
        if (!this.contractArtifacts) {
            throw new Error('contract-v2 revision request requires the contract artifact store');
        }
        return await this.contractArtifacts.putJson(content);
    }
    /** Persist the trusted completion-intent artifact and read it back before referencing it. */
    async archiveCompletionIntent(content) {
        if (!this.contractArtifacts) {
            throw new Error('contract-v2 completion intent requires the contract artifact store');
        }
        const ref = await this.contractArtifacts.putJson(content);
        const stored = await this.contractArtifacts.readJson(ref);
        if (canonicalDigest(stored) !== ref.sha256 || canonicalDigest(stored) !== canonicalDigest(content)) {
            throw new Error('contract-v2 completion intent readback failed');
        }
        return ref;
    }
    /** Persist and read back a trusted delivery-lint result before an event references it. */
    async archiveDeliveryLintEvidence(content) {
        if (!this.contractArtifacts) {
            throw new Error('contract-v2 delivery lint requires the contract artifact store');
        }
        const ref = await this.contractArtifacts.putJson(content);
        const stored = await this.contractArtifacts.readJson(ref);
        if (!ref.complete || canonicalDigest(stored) !== ref.sha256
            || canonicalDigest(stored) !== canonicalDigest(content)) {
            throw new Error('contract-v2 delivery lint artifact readback failed');
        }
        return `${ref.path}@${ref.sha256}`;
    }
    /**
     * Persist one system-side verification of a docs-only plan item.
     *
     * A docs-only item runs no command, so this record is the only delivery
     * evidence it can have. It is bound to the current adopted plan and the
     * task's own session, and it never claims that a command ran.
     */
    async recordDocsVerification(record) {
        const stored = storedContractEvent({ type: 'contract/docs-verified', chainId: record.chainId, verification: record }, null);
        await this.emitBatchAfterPreflight(null, (state) => {
            const task = state.tasks.get(record.taskId);
            const chain = task ? state.chains.get(task.chainId) : undefined;
            if (!task || !chain || task.chainId !== record.chainId || task.id !== record.taskId
                || task.status !== 'running' || task.sessionId !== record.sessionId) {
                throw new Error('contract-v2 docs verification is not bound to a running task session');
            }
            return [stored];
        });
    }
    /** Bind one trusted completion request to the current active attempt in the runtime index. */
    async recordCompletionIntent(input) {
        if (!input.requestId.trim())
            throw new Error('completion intent requestId required');
        const identity = validateRuntimeIdentity(input.identity);
        const stored = canonicalDigest(input.contentRef);
        if (stored !== input.digest) {
            throw new Error('completion intent digest does not match its content reference');
        }
        await this.emitBatch(state => {
            if (state.runtime.completionIntents.has(input.requestId)) {
                const prior = state.runtime.completionIntents.get(input.requestId);
                if (runtimeAttemptKey(prior.identity) === runtimeAttemptKey(identity)
                    && prior.actor === input.actor
                    && prior.digest === input.digest
                    && prior.contentRef === `${input.contentRef.path}@${input.contentRef.sha256}`
                    && canonicalDigest(prior.contractRefs) === canonicalDigest(input.contractRefs)) {
                    return null;
                }
                throw new Error('completion intent request replay does not match the persisted intent');
            }
            const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
            const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
            if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
                || !attempt || attempt.status !== 'active') {
                throw new Error('completion intent requires the current active runtime attempt');
            }
            if (identity.target.kind !== 'task')
                throw new Error('completion intent requires a task target');
            const task = state.tasks.get(identity.target.taskId);
            if (!task || task.status !== 'running')
                throw new Error('completion intent requires a running task');
            return [{
                    chainId: identity.target.chainId, taskId: identity.target.taskId,
                    kind: 'runtime/completion-intent',
                    payload: {
                        requestId: input.requestId, identity, actor: input.actor,
                        contentRef: `${input.contentRef.path}@${input.contentRef.sha256}`, digest: input.digest,
                        contractRefs: [...input.contractRefs],
                    },
                    author: 'system', at: Date.now(),
                }];
        });
    }
    /** Register one mechanical post-completion obligation in the same persisted intent boundary. */
    async recordFinalizationPending(input) {
        const state = this.snapshotSync();
        if (state.runtime.finalization.has(input.operationKey)) {
            const prior = state.runtime.finalization.get(input.operationKey);
            if (prior.completionRequestId === input.completionRequestId && prior.kind === input.kind
                && canonicalDigest(prior.target) === canonicalDigest(input.target)
                && canonicalDigest(prior.evidenceRefs) === canonicalDigest(input.evidenceRefs))
                return;
            throw new Error('finalization operation key replay does not match the persisted obligation');
        }
        await this.emitBatch(current => {
            if (!current.runtime.completionIntents.has(input.completionRequestId)) {
                throw new Error('finalization requires a persisted completion intent');
            }
            return [{
                    chainId: input.target.chainId,
                    taskId: input.target.kind === 'task' ? input.target.taskId : null,
                    kind: 'runtime/finalization-pending',
                    payload: {
                        completionRequestId: input.completionRequestId, operationKey: input.operationKey,
                        kind: input.kind, target: input.target, evidenceRefs: [...input.evidenceRefs],
                    },
                    author: 'system', at: Date.now(),
                }];
        });
    }
    /**
     * Close out one adopted-V2 task completion atomically.
     *
     * The completion fact, the runtime attempt settlement and the mechanical
     * post-completion obligations are written in one serialized batch, so a
     * process exit can never leave a done card with a live attempt or with a
     * lost obligation. A replay of the same completion request returns the
     * existing result without rerunning gates or side effects.
     */
    async closeOutRuntimeCompletion(input) {
        const stored = canonicalDigest(input.contentRef);
        if (stored !== input.digest) {
            throw new Error('completion closeout digest does not match its content reference');
        }
        let completed = false;
        let settled = false;
        await this.emitBatch(state => {
            const task = state.tasks.get(input.taskId);
            if (!task)
                throw new Error('completion closeout references an unknown task');
            const chain = state.chains.get(task.chainId);
            const adopted = !!chain && state.runtime.adoptedChains.has(chain.id);
            const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
            const targetKey = runtimeTargetKey(target);
            const current = state.runtime.currentByTarget.get(targetKey);
            const identity = current?.attemptId
                ? [...state.runtime.attempts.values()].find(attempt => attempt.identity.target.kind === 'task'
                    && attempt.identity.target.chainId === task.chainId
                    && attempt.identity.target.taskId === task.id
                    && attempt.identity.roundId === current.roundId
                    && attempt.identity.attemptId === current.attemptId)
                : undefined;
            const priorIntent = state.runtime.completionIntents.get(input.requestId);
            if (priorIntent) {
                // The same completion request was already closed out. Replaying it
                // must not rerun gates or duplicate obligations. The obligation set
                // belongs to the comparison too: a replay that adds or changes an
                // obligation is a different closeout, not the same one.
                if (priorIntent.digest !== input.digest
                    || priorIntent.contentRef !== `${input.contentRef.path}@${input.contentRef.sha256}`
                    || canonicalDigest(priorIntent.contractRefs) !== canonicalDigest(input.contractRefs)
                    || priorIntent.actor !== input.actor) {
                    throw new Error('completion closeout replay does not match the persisted intent');
                }
                const priorObligations = [...state.runtime.finalization.values()]
                    .filter(entry => entry.completionRequestId === input.requestId)
                    .map(entry => [entry.operationKey, entry.kind, canonicalDigest(entry.evidenceRefs)]);
                const requestedObligations = input.obligations
                    .map(obligation => [obligation.operationKey, obligation.kind, canonicalDigest(obligation.evidenceRefs)]);
                if (canonicalDigest(priorObligations) !== canonicalDigest(requestedObligations)) {
                    throw new Error('completion closeout replay does not match the persisted obligations');
                }
                completed = true;
                settled = true;
                return null;
            }
            if (task.status !== 'running') {
                throw new Error('completion closeout requires a running task');
            }
            if (!adopted) {
                throw new Error('completion closeout requires an adopted V2 chain');
            }
            if (!identity || identity.status !== 'active' || !current || current.interruptionId) {
                throw new Error('completion closeout requires the current active runtime attempt');
            }
            const events = [];
            events.push({
                chainId: task.chainId, taskId: task.id, kind: 'runtime/completion-intent',
                payload: {
                    requestId: input.requestId, identity: identity.identity, actor: input.actor,
                    contentRef: `${input.contentRef.path}@${input.contentRef.sha256}`, digest: input.digest,
                    contractRefs: [...input.contractRefs],
                },
                author: 'system', at: Date.now(),
            });
            events.push({
                chainId: task.chainId, taskId: task.id, kind: 'runtime/attempt-ended',
                payload: {
                    identity: identity.identity, outcome: 'success', failure: null, evidenceRefs: [],
                },
                author: 'system', at: Date.now(),
            });
            for (const obligation of input.obligations) {
                if (state.runtime.finalization.has(obligation.operationKey))
                    continue;
                events.push({
                    chainId: task.chainId, taskId: task.id, kind: 'runtime/finalization-pending',
                    payload: {
                        completionRequestId: input.requestId, operationKey: obligation.operationKey,
                        kind: obligation.kind, target, evidenceRefs: [...obligation.evidenceRefs],
                    },
                    author: 'system', at: Date.now(),
                });
            }
            completed = true;
            settled = true;
            return events;
        });
        return { completed, settled };
    }
    /**
     * Settle one mechanical post-completion obligation.
     *
     * The settlement is idempotent: replaying the same operation key with the
     * same result is a no-op, and a changed result for a settled obligation is
     * refused rather than overwritten.
     */
    async settleFinalization(input) {
        await this.emitBatch(state => {
            const prior = state.runtime.finalization.get(input.operationKey);
            if (!prior)
                throw new Error('finalization settlement references an unknown obligation');
            if (prior.result !== 'pending') {
                // A replay with the same result and the same evidence is a no-op; a
                // different evidence set for an already settled obligation is refused
                // rather than silently accepted.
                if (prior.result === input.result
                    && canonicalDigest(prior.evidenceRefs) === canonicalDigest([...input.evidenceRefs])) {
                    return null;
                }
                if (prior.result === input.result) {
                    throw new Error('finalization obligation is already settled with different evidence');
                }
                throw new Error('finalization obligation is already settled with a different result');
            }
            return [{
                    chainId: prior.target.chainId,
                    taskId: prior.target.kind === 'task' ? prior.target.taskId : null,
                    kind: 'runtime/finalization-settled',
                    payload: {
                        operationKey: input.operationKey, result: input.result,
                        evidenceRefs: [...input.evidenceRefs],
                    },
                    author: 'system', at: Date.now(),
                }];
        });
    }
    /** List the mechanical post-completion obligations that still need to settle. */
    pendingFinalizations() {
        return [...this.snapshotSync().runtime.finalization.values()]
            .filter(entry => entry.result === 'pending');
    }
    /**
     * Settle the mechanical obligations that a process exit left open.
     *
     * The completion fact itself is already durable: only the mechanical
     * post-completion obligations (the KB linkage of a W2/W3 card, the audit
     * note, the merge request) can still be pending. This worker settles
     * **only** those obligations: it never re-runs the completion, never re-runs
     * a quality gate and never re-approves a merge.
     *
     * `settle` is supplied by the caller because only the dispatcher knows how
     * to perform the obligation. An obligation that cannot be performed is
     * recorded as `unknown` — it stays visible instead of being silently
     * dropped.
     */
    async settlePendingFinalizations(settle) {
        let settled = 0;
        let failed = 0;
        let unknown = 0;
        for (const obligation of this.pendingFinalizations()) {
            try {
                const outcome = await settle(obligation);
                if (outcome.result !== 'success') {
                    // A failed or unknown external write is recoverable. Keep the
                    // obligation pending with its evidence so a later attempt can
                    // finish it without re-running card completion or publication.
                    failed += outcome.result === 'failed' ? 1 : 0;
                    unknown += outcome.result === 'unknown' ? 1 : 0;
                    console.error('[dsh-swarm] pending finalization remains recoverable: '
                        + obligation.operationKey + ' result=' + outcome.result);
                    continue;
                }
                await this.settleFinalization({
                    operationKey: obligation.operationKey,
                    result: outcome.result,
                    evidenceRefs: [...outcome.evidenceRefs],
                });
                settled += 1;
            }
            catch (error) {
                // The obligation stays pending and visible when it could not be
                // performed; the next restart tries it again.
                console.error('[dsh-swarm] pending finalization could not be settled: ' + String(error));
                unknown += 1;
            }
        }
        return { settled, failed, unknown };
    }
    /**
     * Build the runtime side of one adopted-V2 task completion.
     *
     * The intent and the attempt settlement are emitted in the same serialized
     * batch as `task/completed`, so a process exit can never leave a done card
     * with a live attempt. A legacy chain, or a chain without a live attempt,
     * produces no runtime events at all: the historical completion semantics stay
     * untouched.
     */
    runtimeCompletionCloseoutEvents(state, task, actor, contentRef) {
        const chain = state.chains.get(task.chainId);
        if (!chain || !state.runtime.adoptedChains.has(chain.id))
            return { before: [], after: [] };
        const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
        const attempt = current?.attemptId && !current.interruptionId
            ? [...state.runtime.attempts.values()].find(value => value.identity.target.kind === 'task'
                && value.identity.target.chainId === task.chainId
                && value.identity.target.taskId === task.id
                && value.identity.roundId === current.roundId
                && value.identity.attemptId === current.attemptId)
            : undefined;
        const live = attempt?.status === 'active' ? attempt : undefined;
        // A completion without a live attempt is still a completion: its request
        // id is bound to the card, not to an attempt that no longer exists.
        const requestId = live ? `completion:${task.id}:${live.identity.attemptId}` : `completion:${task.id}`;
        const before = [];
        if (live) {
            if (!contentRef && !state.runtime.completionIntents.has(requestId)) {
                throw new Error('contract-v2 completion intent artifact store unavailable');
            }
            if (contentRef && !state.runtime.completionIntents.has(requestId)) {
                const active = state.contracts?.active.get(task.chainId);
                const contractRefs = active?.policyRef && active?.planRef
                    ? [`${active.policyRef.id}:${active.policyRef.revision}`,
                        `${active.planRef.id}:${active.planRef.revision}`]
                    : [];
                before.push({
                    chainId: task.chainId, taskId: task.id, kind: 'runtime/completion-intent',
                    payload: {
                        requestId, identity: live.identity, actor,
                        contentRef: `${contentRef.path}@${contentRef.sha256}`,
                        digest: canonicalDigest(contentRef),
                        contractRefs,
                    },
                    author: 'system', at: Date.now(),
                });
            }
            before.push({
                chainId: task.chainId, taskId: task.id, kind: 'runtime/attempt-ended',
                payload: {
                    identity: live.identity, outcome: 'success', failure: null, evidenceRefs: [],
                },
                author: 'system', at: Date.now(),
            });
        }
        // The mechanical post-completion obligations are registered in the same
        // batch as the completion fact, after it. A process exit after the batch
        // can then only leave a pending obligation, never a lost one, and an
        // obligation that arrives after the completion fact is still recoverable.
        const after = [];
        const obligationKey = `linkage:${task.id}`;
        if (task.assignee === 'w' && task.mode === 'kb'
            && !state.runtime.finalization.has(obligationKey)) {
            after.push({
                chainId: task.chainId, taskId: task.id, kind: 'runtime/finalization-pending',
                payload: {
                    completionRequestId: requestId,
                    operationKey: obligationKey,
                    kind: 'linkage',
                    target,
                    evidenceRefs: [],
                },
                author: 'system', at: Date.now(),
            });
        }
        // The chain closeout is owed by the card that finishes the chain.
        // Registering it in the same batch keeps a process exit between the
        // completion fact and the merge request from losing the obligation: the
        // recovery path can then derive the pending closeout from the persisted
        // obligation instead of guessing.
        const closeoutKey = `closeout:${task.id}`;
        if (this.chainCloseoutReady(state, task)
            && !state.runtime.finalization.has(closeoutKey)) {
            after.push({
                chainId: task.chainId, taskId: task.id, kind: 'runtime/finalization-pending',
                payload: {
                    completionRequestId: requestId,
                    operationKey: closeoutKey,
                    kind: 'closeout',
                    target,
                    evidenceRefs: [],
                },
                author: 'system', at: Date.now(),
            });
        }
        return { before, after };
    }
    /**
     * Whether completing this card leaves the chain ready for its closeout.
     *
     * The closeout is owed by the last card of the chain: every other card is
     * already terminal and the delivery that the merge would take is done. A
     * card that is not the last one owns no closeout, so it registers none.
     */
    chainCloseoutReady(state, task) {
        if (task.assignee !== 'w' || task.mode !== 'kb')
            return false;
        const chain = state.chains.get(task.chainId);
        if (!chain || chain.status !== 'executing')
            return false;
        const others = [...state.tasks.values()].filter(candidate => candidate.chainId === task.chainId && candidate.id !== task.id);
        if (others.some(candidate => !['done', 'archived'].includes(candidate.status)))
            return false;
        return others.some(candidate => candidate.assignee === 'd' && candidate.mode === 'execute'
            && candidate.status === 'done');
    }
    /**
     * Read a stored revision candidate back from the artifact store.
     *
     * The recovery service validates a request against the stored candidate and
     * derives the amendment from it, so the candidate has to be readable from
     * the same archive the request was written to.
     */
    async readRevisionCandidate(candidate) {
        const stored = await this.readRevisionCandidateContent(candidate);
        if (!stored || typeof stored !== 'object' || Array.isArray(stored))
            return null;
        return candidate;
    }
    /** Read and verify the exact immutable candidate envelope for recovery. */
    async readRevisionCandidateContent(candidate) {
        if (!this.contractArtifacts)
            return null;
        const stored = await this.contractArtifacts.readJson(candidate.artifact);
        if (!stored || typeof stored !== 'object' || Array.isArray(stored))
            return null;
        try {
            if (canonicalDigest(stored) !== candidate.artifact.sha256)
                return null;
        }
        catch {
            return null;
        }
        return structuredClone(stored);
    }
    /** Read and verify the immutable ReviewResult bound by a persisted review record. */
    async readContractReviewResult(reviewTaskId) {
        const record = this.state.contracts?.reviews.get(reviewTaskId);
        if (!record)
            return null;
        if (record.reviewTaskId !== reviewTaskId) {
            throw new Error('contract review record task binding mismatch');
        }
        if (!this.contractArtifacts) {
            throw new Error('contract review result requires the contract artifact store');
        }
        const stored = await this.contractArtifacts.readJson(record.result);
        if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
            throw new Error('contract review result artifact is not an object');
        }
        const review = stored;
        if (canonicalDigest(stored) !== record.result.sha256
            || !review.target || typeof review.target !== 'object'
            || canonicalDigest(review.target) !== canonicalDigest(record.target)) {
            throw new Error('contract review result artifact does not match its persisted binding');
        }
        return structuredClone(review);
    }
    reviewContext(task, state) {
        if (this.reviewContextResolver)
            return this.reviewContextResolver(task, state);
        if (task.assignee !== 'pt' && task.assignee !== 'dt')
            return null;
        return resolveReviewDeliveryContext(state, task, task.assignee);
    }
    reviewAttemptTarget(task) {
        if ((task.assignee !== 'pt' && task.assignee !== 'dt') || task.status !== 'running')
            return null;
        const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
        const current = this.state.runtime.currentByTarget.get(runtimeTargetKey(target));
        if (!current?.attemptId || current.interruptionId)
            return null;
        const attempt = this.state.runtime.attempts.get(runtimeAttemptKey({
            target, roundId: current.roundId, attemptId: current.attemptId, sessionId: task.sessionId,
        }));
        return attempt?.status === 'active' ? attempt.reviewTarget ?? null : null;
    }
    reviewAttemptTargetError(task, handoff) {
        const snapshot = this.reviewAttemptTarget(task);
        if (!snapshot)
            return null;
        const current = this.reviewContext(task, this.state);
        if (!current || !sameReviewTarget(current.currentTarget, snapshot)) {
            return 'review target changed since the current attempt started';
        }
        const review = handoff.metadata?.['review_evidence'];
        if (isPlainRecord(review) && Object.hasOwn(review, 'target')
            && canonicalDigest(review['target']) !== canonicalDigest(snapshot)) {
            return 'review target does not match the current attempt snapshot';
        }
        return null;
    }
    /**
     * Restore transport-level type drift, for both the read-only preflight and the
     * formal completion.
     *
     * 宿主逐字段传 metadata 时会把数字与空数组字符串化；还原只按 descriptor 已声明的
     * 类型（它同时是提示词、工具示例与接收器三方共用的一份描述），不猜、不补值。
     * `coerced` 是审计记录；空数组表示 handoff 未被改动。
     */
    restorePublicationReceipt(task, handoff) {
        if (task.assignee !== 'w' || task.mode !== 'kb'
            || this.state.chains.get(task.chainId)?.executionContractVersion !== 2)
            return handoff;
        if (handoff.metadata !== undefined && !isPlainRecord(handoff.metadata))
            return handoff;
        const record = this.state.contracts?.publications.get(task.id);
        const phase = wPublicationPhase(this.state, task) === 'w3' ? 'w3' : 'w2';
        if (!record || record.taskId !== task.id || record.phase !== phase)
            return handoff;
        const baseUrl = this.getKbUrlBase?.() ?? '';
        const derived = {
            page_path: record.pagePath,
            kb_url: publicationKbUrl(baseUrl ? 'remote' : 'local', baseUrl, record.pagePath),
            publication: { sourceRefs: record.sourceRefs, contentDigest: record.contentDigest, resultRef: record.result },
        };
        return { ...handoff, metadata: { ...derived, ...handoff.metadata } };
    }
    restoreTransportTypes(task, handoff) {
        handoff = this.restorePublicationReceipt(task, handoff);
        const review = handoff.metadata?.['review_evidence'];
        if ((task.assignee === 'pt' || task.assignee === 'dt') && isPlainRecord(review) && !Object.hasOwn(review, 'target')) {
            let target = this.reviewAttemptTarget(task);
            if (task.status === 'done' || task.status === 'archived') {
                const recorded = this.state.contracts?.reviews.get(task.id);
                const runtime = this.state.runtime;
                const completed = [...runtime.completionIntents.values()].filter(({ identity }) => identity.target.kind === 'task' && identity.target.taskId === task.id && identity.target.chainId === task.chainId
                    && runtime.attempts.get(runtimeAttemptKey(identity))?.outcome === 'success');
                const snapshot = completed.length === 1 && runtime.attempts.get(runtimeAttemptKey(completed[0].identity))?.reviewTarget;
                if (snapshot && recorded && canonicalDigest(snapshot) === canonicalDigest(recorded.target))
                    target = snapshot;
            }
            if (target)
                handoff = { ...handoff, metadata: { ...handoff.metadata, review_evidence: { ...review, target } } };
        }
        const metadata = handoff.metadata && typeof handoff.metadata === 'object' && !Array.isArray(handoff.metadata)
            ? handoff.metadata : {};
        const resolved = resolveRoleContractView(this.state, task);
        if (!resolved.ok)
            return { handoff, coerced: [] };
        let properties;
        try {
            properties = describeRoleDelivery(resolved.view.role, {
                ...resolved.view.deliveryContext, roleBindings: resolved.view.bindings,
            }).schema.properties;
        }
        catch {
            return { handoff, coerced: [] };
        }
        // package_assessment 是系统生成的软视图：畸形值必须保持原样，由 DT 记为 unknown。
        // 还原它会把「模型给了错误类型」这件事抹掉，反而掩盖真实问题。
        const soft = metadata['package_assessment'];
        const { package_assessment: _excluded, ...restorable } = metadata;
        const coercion = coerceTransportTypes(restorable, properties);
        if (coercion.coerced.length === 0)
            return { handoff, coerced: [] };
        const restored = coercion.value;
        if (soft !== undefined)
            restored['package_assessment'] = soft;
        return { handoff: { ...handoff, metadata: restored }, coerced: coercion.coerced };
    }
    /**
     * Validate a v2 D delegation against the shared role contract.
     *
     * The context comes from the persisted active contract, so the plan items the
     * delegation claims to cover are the real current ones. A missing active
     * contract fails closed: the delivery cannot be judged against an unknown
     * plan, and the model text must never stand in for that fact.
     */
    v2DDeliveryErrors(task, handoff) {
        const context = resolveDeliveryContractContext(this.state, task);
        if (!context)
            return {
                errors: ['[contract-v2] active contract is unavailable; the D delivery cannot be validated'],
                category: 'blocked',
            };
        const metadata = handoff.metadata ?? {};
        // package_assessment is advisory input: malformed values become DT unknown,
        // so exclude only that field from the receiver's hard descriptor validation.
        const descriptorPayload = { ...metadata };
        delete descriptorPayload['package_assessment'];
        const errors = validateV2RoleDelivery('d', descriptorPayload, context);
        if (errors.length > 0)
            return { errors, category: 'correctable' };
        const contracts = this.state.contracts;
        const active = contracts?.active.get(task.chainId);
        if (!contracts || !active?.planRef) {
            return { errors: ['[contract-v2] active plan is unavailable for D RED evidence validation'], category: 'blocked' };
        }
        const policy = contracts.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef)) {
            return { errors: ['[contract-v2] active policy is unavailable for D RED evidence validation'], category: 'blocked' };
        }
        const tdd = metadata['tdd'];
        const entries = tdd && typeof tdd === 'object' && !Array.isArray(tdd)
            ? tdd['items']
            : undefined;
        if (!Array.isArray(entries))
            return { errors: ['[contract-v2] tdd.items must be an array'], category: 'correctable' };
        const entryByItem = new Map();
        for (const entry of entries) {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)
                && typeof entry['itemId'] === 'string') {
                entryByItem.set(entry['itemId'], entry);
            }
        }
        const branch = metadata['branch'];
        const worktreeDir = metadata['worktree_dir'];
        const redOrderUnproven = [];
        for (const item of context.items) {
            if (item.method !== 'automated')
                continue;
            const entry = entryByItem.get(item.id);
            const redRunRef = entry?.['redRunRef'];
            const run = typeof redRunRef === 'string' ? contracts.runs.get(redRunRef) : undefined;
            const assessment = run
                ? [...contracts.assessments.values()].find(value => value.runId === run.id)
                : undefined;
            if (!run || run.chainId !== task.chainId || run.taskId !== task.id || run.itemId !== item.id
                || run.origin !== 'red-capture' || run.sessionId !== task.sessionId
                || canonicalDigest(run.policyRef) !== canonicalDigest(active.policyRef)
                || canonicalDigest(run.planRef) !== canonicalDigest(active.planRef)
                || typeof branch !== 'string' || run.before.branch !== branch || run.after.branch !== branch
                || typeof worktreeDir !== 'string' || run.before.worktreeDir !== worktreeDir || run.after.worktreeDir !== worktreeDir
                || !assessment || assessment.producer !== 'system-adapter' || assessment.category !== 'expected-red') {
                errors.push(`tdd.items.${item.id}.redRunRef must reference a persisted expected-red run bound to this D task, item, and active plan`);
            }
            // An expected-RED run establishes its own execution and binding, but
            // the current event model does not establish when the first relevant
            // implementation edit occurred. Preserve that distinction for DT and
            // fail closed when the approved policy requires strict chronology.
            redOrderUnproven.push(item.id);
        }
        if (redOrderUnproven.length > 0) {
            // The order-unproven fact is separated from the blocking errors: the
            // DT checks it, and the D card stays on its own path unless the approved
            // policy explicitly requires strict RED auditing.
            const remainingErrors = errors.filter(error => !redOrderUnproven.some(itemId => error.includes(`tdd.items.${itemId}.redRunRef`)));
            if (policy.body.strictRedAudit === true) {
                remainingErrors.push('strict-red-audit: RED must be proven to precede the first implementation edit for every automated item');
            }
            return {
                errors: remainingErrors,
                category: 'correctable',
                redOrderUnproven,
            };
        }
        return { errors, category: errors.length > 0 ? 'blocked' : 'correctable', redOrderUnproven };
    }
    v2DelegationErrors(task, delegationRaw) {
        const context = resolveDeliveryContractContext(this.state, task);
        if (!context)
            return ['[contract-v2] active contract is unavailable; the delegation cannot be validated'];
        return validateV2RoleDelivery('d', { delegation: delegationRaw }, context)
            .filter(error => error.startsWith('delivery.delegation') || error.includes('delegation'));
    }
    /** 注入评审证据核验钩子（PR2；null=关闭，行为与旧版一致）。 */
    setEvidenceCheckHook(hook) {
        this.evidenceCheckHook = hook;
    }
    /** 注入 OpenSpec checklist 生命周期闸钩子（独立单槽；null=关闭，行为与旧版一致）。 */
    setChecklistLifecycleHook(hook) {
        this.checklistLifecycleHook = hook;
    }
    /** 订阅持久化后的看板事件；返回解除订阅函数。listener 异常不影响已落盘状态。 */
    subscribe(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    /** 返回 seq >= 入参 的事件（与 EventStore.readSince 同为 inclusive 语义）。 */
    async eventsSince(seq) {
        return this.store.readSince(seq);
    }
    /** Internal admission operation for the run service; roles receive IDs, never ledger entries. */
    async recordContractFailure(runId, assessmentId, obligationId) {
        const [admission] = await this.recordContractFailures(runId, assessmentId, [obligationId]);
        if (!admission)
            throw new Error('contract failure admission did not produce a result');
        return admission;
    }
    /** One GREEN assessment may affect several obligations; all debits and any exhaustion interrupt commit together. */
    async recordContractFailures(runId, assessmentId, obligationIds) {
        if (!obligationIds.length || new Set(obligationIds).size !== obligationIds.length
            || obligationIds.some(value => typeof value !== 'string' || !value.trim())) {
            throw new Error('contract failure admission requires unique obligation ids');
        }
        let admissions = [];
        await this.emitBatch((state) => {
            const result = this.contractFailureAdmission(state, runId, assessmentId, obligationIds, {
                includeAssessmentEvent: true,
            });
            admissions = result.admissions;
            return result.events;
        });
        if (!admissions.length)
            throw new Error('contract failure admission did not produce a result');
        return admissions;
    }
    /**
     * Single GREEN-failure accounting rule for both the explicit admission entry
     * and the runtime-guarded assessment commit. The caller supplies the
     * assessment when it is being appended in the same batch.
     */
    contractFailureAdmission(state, runId, assessmentId, obligationIds, options) {
        const reject = (reason) => { throw new Error('contract failure admission rejected: ' + reason); };
        const contracts = state.contracts;
        const run = contracts?.runs.get(runId);
        if (!run)
            reject('run not found');
        const chain = state.chains.get(run.chainId);
        if (!chain || chain.executionContractVersion !== 2)
            reject('run is not bound to an execution-contract-v2 chain');
        const task = state.tasks.get(run.taskId);
        if (!task || task.chainId !== run.chainId || task.assignee !== 'd' || task.mode !== 'execute') {
            reject('run is not bound to a D execute task in the same chain');
        }
        const runQualityBinding = state.runtime.qualityRunBindings.get(run.requestId);
        const currentRuntimeTarget = state.runtime.currentByTarget.get(runtimeTargetKey({
            kind: 'task', chainId: run.chainId, taskId: run.taskId,
        }));
        const runQualityAttempt = runQualityBinding
            ? state.runtime.attempts.get(runtimeAttemptKey(runQualityBinding.identity)) : undefined;
        const runAttemptIsActive = !!runQualityBinding && !!currentRuntimeTarget && !!runQualityAttempt
            && runQualityBinding.identity.roundId === currentRuntimeTarget.roundId
            && runQualityBinding.identity.attemptId === currentRuntimeTarget.attemptId
            && runQualityAttempt.status === 'active' && currentRuntimeTarget.interruptionId === null;
        const lateBoundRun = !!runQualityBinding && !runAttemptIsActive;
        const assessment = options.assessment ?? contracts.assessments.get(assessmentId);
        if (!assessment || assessment.id !== assessmentId || assessment.runId !== run.id) {
            reject('assessment is not bound to the recorded run');
        }
        if (run.origin !== 'd-gate')
            reject('run origin is not d-gate');
        if (run.process.exitCode === null || run.process.exitCode === 0 || run.process.signal !== null
            || run.process.timedOut || run.process.aborted || run.process.infrastructureError !== null) {
            reject('run is not a completed non-infrastructure failure');
        }
        if (canonicalDigest(run.before) !== canonicalDigest(run.after)
            || run.before.inputCoverage !== 'complete'
            || run.after.inputCoverage !== 'complete'
            || [...run.before.inputs, ...run.after.inputs].some((input) => !input.complete)) {
            reject('run is stale or its input coverage is incomplete');
        }
        const active = contracts.active.get(run.chainId);
        const matchesActive = !!active && canonicalDigest(active.policyRef) === canonicalDigest(run.policyRef)
            && canonicalDigest(active.planRef) === canonicalDigest(run.planRef);
        if (!matchesActive && !(options.allowBoundHistory && lateBoundRun
            && obligationIds.every(id => runtimeGreenWindowForRun(state, run, id)))) {
            reject('run does not match the active policy and plan');
        }
        const plan = contracts.plans.get(`${run.planRef.id}:${run.planRef.revision}`);
        const item = plan?.body.items.find((value) => value.id === run.itemId);
        if (!plan || canonicalDigest(plan.ref) !== canonicalDigest(run.planRef)
            || canonicalDigest(plan.body.policyRef) !== canonicalDigest(run.policyRef)
            || !item || item.method !== 'automated'
            || canonicalDigest(item.obligationIds) !== canonicalDigest(run.obligationIds)) {
            reject('run item does not match its adopted automated plan item');
        }
        const bindingKey = `${run.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`;
        const binding = contracts.obligationBindings.get(bindingKey);
        if (assessment.category !== 'true-test-failure' || assessment.caseCount === 0
            || assessment.failureObligationIds.length === 0
            || new Set(assessment.failureObligationIds).size !== assessment.failureObligationIds.length) {
            reject('assessment does not establish one or more true failures');
        }
        if (assessment.authorSessionId !== run.sessionId)
            reject('assessment session does not match the persisted run session');
        if (assessment.producer === 'system-adapter') {
            if (assessment.authorTaskId !== null)
                reject('system-adapter assessment has an agent task identity');
        }
        else if (assessment.producer === 'agent-analysis') {
            const authorTask = assessment.authorTaskId ? state.tasks.get(assessment.authorTaskId) : undefined;
            if (!authorTask || authorTask.chainId !== run.chainId || authorTask.id !== run.taskId) {
                reject('agent analysis is not associated with the D run task');
            }
        }
        else {
            reject('assessment producer is unsupported');
        }
        const runArtifacts = new Set([
            run.stdout, run.stderr, ...run.before.inputs, ...run.after.inputs,
        ].map((artifact) => canonicalDigest(artifact)));
        if (assessment.evidenceRefs.length === 0
            || new Set(assessment.evidenceRefs.map((evidence) => evidence.id)).size !== assessment.evidenceRefs.length
            || assessment.evidenceRefs.some((evidence) => !evidence.artifact.complete
                || !runArtifacts.has(canonicalDigest(evidence.artifact)))) {
            reject('assessment evidence is incomplete or not bound to the run artifacts');
        }
        const basisRefs = assessment.evidenceRefs.map((evidence) => evidence.id);
        const nextEntries = new Map();
        const ledger = [...contracts.failureLedger.values()];
        const results = [];
        for (const obligationId of obligationIds) {
            if (!binding || binding.itemId !== run.itemId || !binding.basisRefs.length
                || !binding.obligationIds.includes(obligationId) || !run.obligationIds.includes(obligationId)) {
                reject('obligation is not part of the persisted plan binding');
            }
            if (!assessment.failureObligationIds.includes(obligationId))
                reject('assessment does not establish a true failure for ' + obligationId);
            const window = runtimeGreenWindowForRun(state, run, obligationId);
            const limit = window?.limit ?? contracts.budgetLimits.get(`${run.chainId}:${obligationId}`);
            if (!Number.isSafeInteger(limit) || limit <= 0)
                reject('frozen obligation budget limit is missing or invalid');
            const duplicate = [...contracts.failureLedger.values()].find(entry => entry.action === 'debit'
                && entry.chainId === run.chainId && entry.obligationId === obligationId && entry.runId === run.id);
            let entry;
            if (duplicate) {
                if (duplicate.assessmentId !== assessment.id
                    || canonicalDigest(duplicate.basisRefs) !== canonicalDigest(basisRefs)) {
                    reject('run already has a different failure debit for this obligation');
                }
                entry = duplicate;
            }
            else {
                if (task.status !== 'running' && !lateBoundRun)
                    reject('only the active running D task may record a new failure');
                entry = {
                    id: `debit-${canonicalDigest([run.chainId, obligationId, run.id])}`,
                    chainId: run.chainId,
                    obligationId,
                    runId: run.id,
                    action: 'debit',
                    debitId: null,
                    assessmentId: assessment.id,
                    basisRefs,
                    correctionApprovalId: null,
                };
                nextEntries.set(obligationId, entry);
                ledger.push(entry);
            }
            const count = window
                ? countRuntimeGreenWindowFailures(state, window, ledger)
                : countTrueGreenFailures(ledger, run.chainId, obligationId);
            results.push({ entry, count, limit: limit, decision: greenBudgetDecision(count, limit) });
        }
        if (nextEntries.size === 0)
            return { admissions: results, events: null };
        const events = [
            ...(options.includeAssessmentEvent
                ? [storedContractEvent({ type: 'contract/run-assessed', chainId: run.chainId, assessment: assessment }, assessment.producer === 'system-adapter' ? null : assessment.authorTaskId)]
                : []),
            ...[...nextEntries.values()].map(entry => storedContractEvent({ type: 'contract/failure-ledger-recorded', chainId: run.chainId, entry }, run.taskId)),
        ];
        const exhausted = results.filter(value => value.decision === 'human-decision-required');
        if (!exhausted.length)
            return { admissions: results, events };
        const currentTask = state.tasks.get(run.taskId);
        if (!currentTask)
            throw new Error('contract failure admission task is unavailable');
        if (state.runtime.adoptedChains.has(run.chainId)) {
            const activeExhausted = exhausted.filter(value => {
                const runWindow = runtimeGreenWindowForRun(state, run, value.entry.obligationId);
                const currentWindow = currentRuntimeGreenQualityWindow(state, run.chainId, value.entry.obligationId);
                return !!runWindow && !!currentWindow && runWindow.id === currentWindow.id
                    && currentWindow.limit > 0 && value.count >= currentWindow.limit;
            });
            // A late result that only debits an already-superseded window is history.
            // Exhaustion of the current active window still has to stop the live attempt.
            if (!activeExhausted.length)
                return { admissions: results, events };
            const target = { kind: 'task', chainId: run.chainId, taskId: run.taskId };
            const live = this.activeRuntimeAttempt(state, target);
            if (!live) {
                if (lateBoundRun)
                    return { admissions: results, events };
                return reject('adopted V2 GREEN exhaustion is not bound to the current active runtime attempt');
            }
            if (!lateBoundRun && live.identity.sessionId !== run.sessionId) {
                return reject('adopted V2 GREEN exhaustion is not bound to the current active runtime attempt');
            }
            const verifiedIdentity = live.identity;
            const detail = 'contract true-green failure budget exhausted: ' + activeExhausted
                .map(value => `${value.count}/${value.limit} for ${value.entry.obligationId}`).join(', ');
            const evidenceRefs = [...new Set([
                    ...assessment.evidenceRefs.map(value => value.id),
                    ...activeExhausted.flatMap(value => {
                        const window = runtimeGreenWindowForRun(state, run, value.entry.obligationId)
                            ?? currentRuntimeGreenQualityWindow(state, run.chainId, value.entry.obligationId);
                        return [
                            `quality-obligation:${value.entry.obligationId}`,
                            ...(window ? [`quality-window:${window.id}`] : []),
                        ];
                    }),
                ])];
            const interruption = {
                id: randomUUID(), identity: verifiedIdentity, target, code: 'green-limit', category: 'real-quality-failure',
                source: 'gate', confidence: 'verified', detail, evidenceRefs,
            };
            events.push({
                chainId: run.chainId, taskId: run.taskId, kind: 'runtime/attempt-ended',
                payload: { identity: verifiedIdentity, outcome: 'failure', failure: { code: 'green-limit', category: 'real-quality-failure', detail }, evidenceRefs },
                author: 'system', at: Date.now(),
            });
            events.push({
                chainId: run.chainId, taskId: run.taskId, kind: 'runtime/interrupted',
                payload: { ...interruption }, author: 'system', at: Date.now(),
            });
            return { admissions: results, events };
        }
        const detail = 'contract true-green failure budget exhausted: ' + exhausted
            .map(value => `${value.count}/${value.limit} for ${value.entry.obligationId}`).join(', ');
        events.push(this.blockedEvent(currentTask, detail, 'system', signedFailureFact('real-quality-failure', 'green-failure-budget-exhausted', detail, 'Review the exhausted verification budget and decide whether to grant a finite window or adjust scope.')));
        return { admissions: results, events };
    }
    /** Provider-internal reader for the contract execution adapter. */
    contractIndexSnapshot() {
        this.refreshProjection();
        return structuredClone(this.state.contracts);
    }
    /**
     * Resolve the live attempt that currently owns one target.
     *
     * A settled attempt, a missing attempt or an interruption never counts as
     * active. Every gate that needs "the current attempt" reads this one
     * definition instead of repeating the lookup.
     */
    activeRuntimeAttempt(state, target) {
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
        if (!current || current.interruptionId || !current.attemptId)
            return null;
        const targetKey = runtimeTargetKey(target);
        const attempt = [...state.runtime.attempts.values()].find(candidate => candidate.identity.attemptId === current.attemptId
            && candidate.identity.roundId === current.roundId
            && runtimeTargetKey(candidate.identity.target) === targetKey);
        if (!attempt || attempt.status !== 'active')
            return null;
        return { current, identity: attempt.identity, attempt };
    }
    /** Read the active finite GREEN window without erasing lifetime failure history. */
    currentGreenFailureBudget(chainId, obligationId) {
        this.refreshProjection();
        return currentGreenFailureBudget(this.state, chainId, obligationId);
    }
    currentRuntimeIdentityForTask(taskId, sessionId) {
        this.refreshProjection();
        const state = this.state;
        const task = state.tasks.get(taskId);
        if (!task || task.assignee !== 'd' || task.mode !== 'execute' || task.status !== 'running')
            return null;
        const chain = state.chains.get(task.chainId);
        if (!chain || chain.executionContractVersion !== 2 || !state.runtime.adoptedChains.has(chain.id))
            return null;
        const target = { kind: 'task', chainId: chain.id, taskId };
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
        const attempt = current?.attemptId
            ? state.runtime.attempts.get(runtimeAttemptKey({
                target, roundId: current.roundId, attemptId: current.attemptId, sessionId,
            }))
            : undefined;
        if (!current || current.interruptionId || !attempt || attempt.status !== 'active')
            return null;
        return structuredClone(attempt.identity);
    }
    currentDtRecheckRuntimeIdentityForTask(taskId, sessionId) {
        this.refreshProjection();
        const state = this.state;
        const task = state.tasks.get(taskId);
        if (!task || task.assignee !== 'dt' || task.mode !== 'review-impl' || task.status !== 'running'
            || task.sessionId !== sessionId || !state.runtime.adoptedChains.has(task.chainId))
            return null;
        const target = { kind: 'task', chainId: task.chainId, taskId };
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
        const attempt = current?.attemptId ? state.runtime.attempts.get(runtimeAttemptKey({
            target, roundId: current.roundId, attemptId: current.attemptId, sessionId,
        })) : undefined;
        if (!current || current.interruptionId || !attempt || attempt.status !== 'active')
            return null;
        return structuredClone(attempt.identity);
    }
    runtimeGreenBudgetForTask(taskId, sessionId, obligationId) {
        const identity = this.currentRuntimeIdentityForTask(taskId, sessionId);
        if (!identity)
            return null;
        const state = this.state;
        const window = currentRuntimeGreenQualityWindow(state, identity.target.chainId, obligationId);
        if (!window)
            return null;
        return {
            count: countRuntimeGreenWindowFailures(state, window),
            limit: window.limit,
            reservedCount: countRuntimeGreenWindowReservations(state, window),
            identity,
        };
    }
    /** Provider-internal atomic contract-event append; reducer enforces immutable associations. */
    async appendContractEvent(event, taskId, runtimeGuard) {
        const systemAssessment = event.type === 'contract/run-assessed'
            && event.assessment.producer === 'system-adapter';
        const stored = storedContractEvent(event, systemAssessment ? null : taskId);
        if ((event.type === 'contract/publication-checkpoint' || event.type === 'contract/publication-recorded')
            && event.publication.phase === 'w2'
            && (event.type === 'contract/publication-recorded' || event.publication.step === 'requested' || event.publication.step === 'verified')) {
            await this.emitBatchAfterPreflight(null, state => {
                const task = state.tasks.get(event.publication.taskId);
                const contract = state.contracts ? resolveContract(state.contracts, event.chainId) : null;
                if (!task || task.chainId !== event.chainId || task.id !== taskId || task.status !== 'running'
                    || !contract?.ok || !contract.value.plan
                    || canonicalDigest(event.publication.sourceRefs) !== canonicalDigest([contract.value.plan.ref])) {
                    throw new Error('W2 publication requires the current active plan and running task');
                }
                const existing = event.type === 'contract/publication-recorded'
                    ? state.contracts?.publications.get(taskId)
                    : state.contracts?.pendingPublications.get(event.publication.requestId);
                if (existing && canonicalDigest(existing) === canonicalDigest(event.publication))
                    return null;
                return [stored];
            }, true);
            return;
        }
        if (runtimeGuard && event.type !== 'contract/run-requested') {
            await this.emitBatchAfterPreflight(null, state => {
                if (event.chainId !== runtimeGuard.identity.target.chainId
                    || runtimeGuard.identity.target.kind !== 'task') {
                    throw new Error('runtime contract commit crosses its owning task');
                }
                const boundRun = event.type === 'contract/run-recorded' || event.type === 'contract/run-reconciled'
                    ? event.run
                    : event.type === 'contract/run-assessed'
                        ? state.contracts?.runs.get(event.assessment.runId)
                        : undefined;
                const boundRequestId = event.type === 'contract/run-checkpoint'
                    ? event.pending.request.request.requestId
                    : boundRun?.requestId ?? null;
                const boundTaskId = event.type === 'contract/run-checkpoint'
                    ? event.pending.request.request.taskId
                    : boundRun?.taskId ?? null;
                if (boundRequestId !== runtimeGuard.requestId || boundTaskId !== runtimeGuard.identity.target.taskId) {
                    throw new Error('runtime contract result does not belong to its guarded request');
                }
                const origin = state.contracts?.pendingRuns.get(runtimeGuard.requestId)?.request.request.origin;
                const binding = origin === 'dt-recheck'
                    ? state.runtime.dtRecheckRunBindings.get(runtimeGuard.requestId)
                    : state.runtime.qualityRunBindings.get(runtimeGuard.requestId);
                if (!binding || runtimeAttemptKey(binding.identity) !== runtimeAttemptKey(runtimeGuard.identity)) {
                    throw new Error('runtime contract commit lost its quality run binding');
                }
                if (event.type === 'contract/run-reconciled') {
                    if (state.runtime.adoptedChains.has(event.chainId)
                        && runtimeAttemptKey(event.reconciliation.runtimeIdentity) !== runtimeAttemptKey(runtimeGuard.identity)) {
                        throw new Error('run reconciliation runtime identity changed');
                    }
                    const expectedWindows = origin === 'dt-recheck' ? [] : ('windowIds' in binding ? binding.windowIds : null);
                    if (canonicalDigest(event.reconciliation.windowIds) !== canonicalDigest(expectedWindows)) {
                        throw new Error('run reconciliation window binding changed');
                    }
                }
                const assessedRun = event.type === 'contract/run-assessed'
                    ? state.contracts?.runs.get(event.assessment.runId)
                    : undefined;
                if (event.type === 'contract/run-assessed' && assessedRun && systemAssessment) {
                    if (event.assessment.authorSessionId !== assessedRun.sessionId) {
                        throw new Error('runtime contract assessment crosses its recorded session');
                    }
                    const prior = [...(state.contracts?.assessments.values() ?? [])].find(value => value.runId === assessedRun.id && value.producer === 'system-adapter'
                        && value.authorSessionId === assessedRun.sessionId);
                    if (prior) {
                        if (canonicalDigest({ ...event.assessment, id: prior.id }) !== canonicalDigest(prior)) {
                            throw new Error('runtime contract assessment conflicts with the recorded result');
                        }
                        return null;
                    }
                }
                if (event.type === 'contract/run-assessed' && assessedRun?.origin === 'd-gate'
                    && event.assessment.category === 'true-test-failure'
                    && event.assessment.failureObligationIds.length > 0) {
                    const admission = this.contractFailureAdmission(state, event.assessment.runId, event.assessment.id, event.assessment.failureObligationIds, { includeAssessmentEvent: false, assessment: event.assessment, allowBoundHistory: true });
                    return [stored, ...(admission.events ?? [])];
                }
                return [stored];
            }, true);
            return;
        }
        this.refreshProjection();
        if (!this.state.runtime.adoptedChains.has(event.chainId)) {
            await this.emit(stored);
            return;
        }
        if (event.type === 'contract/plan-adopted') {
            await this.emitBatch([stored]);
            return;
        }
        if (event.type === 'contract/run-requested' && event.request.request.origin === 'dt-recheck') {
            await this.emitBatch(state => {
                const request = event.request.request;
                const reviewer = state.tasks.get(request.taskId);
                const delivery = reviewer ? resolveDtDeliveryTask(state, reviewer) : null;
                const active = state.contracts?.active.get(event.chainId);
                const identity = runtimeGuard?.identity;
                const current = identity ? state.runtime.currentByTarget.get(runtimeTargetKey(identity.target)) : undefined;
                const attempt = identity ? state.runtime.attempts.get(runtimeAttemptKey(identity)) : undefined;
                const metadata = delivery ? state.handoffs.get(delivery.id)?.metadata : undefined;
                if (!identity || !reviewer || reviewer.status !== 'running' || !delivery
                    || identity.target.kind !== 'task' || identity.target.taskId !== reviewer.id
                    || identity.target.chainId !== event.chainId || reviewer.chainId !== event.chainId
                    || identity.sessionId !== reviewer.sessionId || runtimeGuard?.requestId !== request.requestId
                    || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
                    || current.interruptionId || !attempt || attempt.status !== 'active'
                    || !active || canonicalDigest(active.policyRef) !== canonicalDigest(request.expectedPolicyRef)
                    || canonicalDigest(active.planRef) !== canonicalDigest(request.expectedPlanRef)
                    || metadata?.['worktree_dir'] !== event.before.worktreeDir
                    || metadata?.['branch'] !== event.before.branch || metadata?.['commit_hash'] !== event.before.headSha
                    || state.runtime.dtRecheckRunBindings.has(request.requestId)
                    || state.runtime.qualityRunBindings.has(request.requestId)) {
                    throw new Error('DT recheck request lost its active reviewer or delivery binding');
                }
                return [stored, {
                        chainId: event.chainId, taskId: reviewer.id, kind: 'runtime/dt-recheck-run-bound',
                        payload: { runId: request.requestId, deliveryTaskId: delivery.id, identity },
                        author: 'system', at: Date.now(),
                    }];
            });
            return;
        }
        if (event.type === 'contract/run-requested'
            && (event.request.request.origin === 'd-gate' || event.request.request.origin === 'red-capture')) {
            await this.emitBatch(state => {
                const request = event.request.request;
                const chain = state.chains.get(event.chainId);
                const task = state.tasks.get(request.taskId);
                const target = { kind: 'task', chainId: event.chainId, taskId: request.taskId };
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
                const activeAttempt = current?.attemptId
                    ? [...state.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === current.attemptId
                        && attempt.identity.roundId === current.roundId
                        && runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target))
                    : undefined;
                const events = [stored];
                if (!chain || chain.executionContractVersion !== 2 || !task || !current
                    || !activeAttempt || activeAttempt.status !== 'active'
                    || activeAttempt.identity.sessionId !== task.sessionId) {
                    if (runtimeGuard)
                        throw new Error('runtime run request has no current active attempt');
                    return events;
                }
                if (runtimeGuard && (runtimeGuard.requestId !== request.requestId
                    || runtimeGuard.identity.target.kind !== 'task'
                    || runtimeAttemptKey(activeAttempt.identity) !== runtimeAttemptKey(runtimeGuard.identity)
                    || runtimeGuard.identity.target.chainId !== event.chainId
                    || runtimeGuard.identity.target.taskId !== request.taskId)) {
                    throw new Error('runtime run request identity changed before commit');
                }
                const plan = state.contracts?.plans.get(`${request.expectedPlanRef.id}:${request.expectedPlanRef.revision}`);
                if (!plan || canonicalDigest(plan.ref) !== canonicalDigest(request.expectedPlanRef)) {
                    throw new Error('runtime quality run binding requires the adopted plan');
                }
                const item = plan.body.items.find(value => value.id === request.itemId && value.method === 'automated');
                if (!item)
                    throw new Error('runtime quality run binding references a non-automated plan item');
                const windows = item.obligationIds.flatMap(obligationId => {
                    const window = currentRuntimeGreenQualityWindow(state, chain.id, obligationId);
                    return window ? [window] : [];
                });
                if (runtimeGuard && request.origin === 'd-gate') {
                    const snapshot = runtimeGuard.budgetSnapshot ?? [];
                    if (snapshot.length !== item.obligationIds.length
                        || new Set(snapshot.map(value => value.obligationId)).size !== snapshot.length
                        || canonicalDigest(snapshot.map(value => value.obligationId).sort())
                            !== canonicalDigest([...item.obligationIds].sort())) {
                        throw new Error('runtime GREEN request has no complete window budget snapshot');
                    }
                    for (const value of snapshot) {
                        const window = currentRuntimeGreenQualityWindow(state, chain.id, value.obligationId);
                        if (!window)
                            throw new Error('runtime GREEN budget changed before run request commit');
                        const currentCount = countRuntimeGreenWindowFailures(state, window);
                        const currentReserved = countRuntimeGreenWindowReservations(state, window);
                        if (value.limit !== window.limit || value.count !== currentCount || value.reservedCount !== currentReserved) {
                            throw new Error('runtime GREEN budget changed before run request commit');
                        }
                        if (currentCount >= window.limit)
                            throw new Error('runtime GREEN failure budget exhausted before run request commit');
                        if (currentCount + currentReserved >= window.limit) {
                            throw new Error('runtime GREEN failure slots are already reserved');
                        }
                    }
                    const unresolved = unresolvedGreenRequests(state.contracts, task, item.id);
                    if (unresolved)
                        throw unresolved;
                }
                if (windows.length > 0) {
                    const windowIds = [...new Set(windows.map(window => window.id))];
                    const existing = state.runtime.qualityRunBindings.get(request.requestId);
                    if (existing) {
                        if (runtimeAttemptKey(existing.identity) !== runtimeAttemptKey(activeAttempt.identity)
                            || canonicalDigest(existing.windowIds) !== canonicalDigest(windowIds)) {
                            throw new Error('runtime quality run request is already bound to a different window or attempt');
                        }
                        return events;
                    }
                    events.push({
                        chainId: chain.id, taskId: task.id, kind: 'runtime/quality-run-bound',
                        payload: { runId: request.requestId, windowIds, identity: activeAttempt.identity },
                        author: 'system', at: Date.now(),
                    });
                }
                return events;
            });
            return;
        }
        await this.emit(stored);
    }
    publish(event) {
        for (const listener of [...this.listeners]) {
            try {
                listener(event);
            }
            catch (error) {
                console.error('[dsh-swarm] event listener failed', error);
            }
        }
    }
    async chainOf(chainId) {
        const c = this.state.chains.get(chainId);
        if (!c)
            throw new Error('unknown chain: ' + chainId);
        return c;
    }
    async taskOf(taskId) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        return t;
    }
    /**
     * v2 P producer: validate the delivered plan against the chain's approved policy,
     * evaluate the declared six-category risk, and persist the exact candidate as
     * `contract/plan-proposed`. The proposal stays inactive until an exact adoption
     * event lands; an unadopted plan never reaches W2 or D.
     */
    proposePlanFromP(state, task, handoff) {
        const chain = state.chains.get(task.chainId);
        const contracts = state.contracts;
        const active = contracts?.active.get(task.chainId);
        if (!chain || chain.executionContractVersion !== 2 || !contracts || !active) {
            throw new Error('contract-v2 P delivery requires an active v2 chain contract');
        }
        const policy = contracts.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy)
            throw new Error('contract-v2 P delivery requires the approved active policy');
        const metadata = (handoff.metadata ?? {});
        // The P delivery is received against the same descriptor that renders the
        // P prompt and the P tool example (master plan v1.1 §T10: the schema
        // adapter, the prompt examples and the receiving validator consume one
        // description). The trusted policy and its approved gaps come from the
        // contract index, never from the delivery itself; the first P card has no
        // adopted plan yet, so its candidate items are not yet bound to a context.
        const descriptorErrors = validatePDeliveryAgainstDescriptor(metadata, {
            phase: 'p',
            items: [],
            featurePushRequired: policy.body.featurePushRequired,
            currentPolicy: {
                ref: active.policyRef,
                approvedGapIds: policy.body.gaps.map(gap => gap.id),
            },
        });
        if (descriptorErrors.length > 0) {
            throw new Error('contract-v2 P delivery descriptor is invalid: ' + descriptorErrors.join('; '));
        }
        const activePlan = active.planRef
            ? contracts.plans.get(`${active.planRef.id}:${active.planRef.revision}`)
            : null;
        const proposal = active.planRef
            ? contracts.planProposals.get(`${active.planRef.id}:${active.planRef.revision}`)
            : null;
        const priorProposalRequiresPt = [...contracts.planProposals.values()].some(value => value.chainId === task.chainId && value.producerTaskId !== task.id);
        const hasPtCard = [...state.tasks.values()].some(candidate => candidate.chainId === task.chainId && candidate.assignee === 'pt' && candidate.mode === 'review-plan');
        const decision = evaluatePPlanProposal({
            taskId: task.id,
            policy,
            policyRef: active.policyRef,
            facts: {
                policyRef: active.policyRef,
                activePlanRef: active.planRef ?? null,
                activePlanBody: activePlan?.body ?? null,
                activePlanProducerTaskId: proposal?.producerTaskId ?? null,
                priorProposalRequiresPt,
                reworkRequiresPt: Boolean(task.reworkReviewTaskId),
                hasPtCard,
            },
            metadata,
        });
        if (!decision.ok) {
            throw new Error('contract-v2 P delivery plan is invalid: '
                + decision.issues.map(issue => issue.message).join('; ') + '. ' + decision.nextAction);
        }
        if (decision.value.unchangedAdoption)
            return [];
        const { body, planRef, sourceRefs, ptNeeded } = decision.value;
        const plan = { ref: planRef, body, previous: null, sourceRefs };
        if (!ptNeeded) {
            // T06 Step 3: with no PT required, the compliant completed P adopts its own
            // plan. Master plan v1.1 §4.10 requires the proposal and its adoption to
            // form one self-consistent batch: two independent appends would leave an
            // orphan candidate behind whenever the process dies between them, and
            // nobody ever accepted that candidate.
            const budgetLimit = this.getGreenFailureLimit();
            const obligations = new Set();
            for (const item of body.items) {
                for (const obligationId of item.obligationIds)
                    obligations.add(obligationId);
            }
            const budgetSnapshot = {};
            for (const obligationId of obligations)
                budgetSnapshot[obligationId] = budgetLimit;
            return [
                storedContractEvent({
                    type: 'contract/plan-proposed',
                    chainId: task.chainId,
                    plan,
                    producerTaskId: task.id,
                }, task.id),
                storedContractEvent({
                    type: 'contract/plan-adopted',
                    chainId: task.chainId,
                    planRef,
                    expectedPolicyRef: active.policyRef,
                    expectedPlanRef: active.planRef,
                    basisRefs: [`p-completed:${task.id}`, ...sourceRefs],
                    budgetSnapshot,
                    obligationBindings: body.items.map(item => ({
                        itemId: item.id,
                        obligationIds: [...item.obligationIds],
                        basisRefs: [...item.sourceRefs],
                    })),
                }, null),
            ];
        }
        return [storedContractEvent({
                type: 'contract/plan-proposed',
                chainId: task.chainId,
                plan,
                producerTaskId: task.id,
            }, task.id)];
    }
    /**
     * Record the readiness of a rebound task and the outcome of its activation.
     *
     * §4.10: "activation is a side effect after the batch; actual running still
     * follows the real claim/activation result, and a failure keeps a recoverable
     * checkpoint." The ready step says the task may be claimed; the activated or
     * activation-failed step records what the host actually did. A task that was
     * never really running must not be reported as activated.
     */
    async recordRevisionActivation(input, actor) {
        // The activation record is a host-side fact, not a role decision.
        if (actor !== 'system' && actor !== 'human') {
            throw new Error('permission denied: a revision activation record requires the host or the human trust anchor');
        }
        const contracts = this.state.contracts;
        if (!contracts)
            throw new Error('contract-v2 activation requires a contract index');
        const request = [...contracts.revisionRequests.values()]
            .find(value => value.candidate.id === input.candidateId);
        if (!request)
            throw new Error('contract-v2 activation requires a persisted request');
        const requestId = `revision:${request.candidate.id}`;
        const checkpoint = contracts.recoveries.get(requestId);
        if (!checkpoint || (checkpoint.step !== 'rebound' && checkpoint.step !== 'ready')) {
            throw new Error('contract-v2 activation requires the rebound or ready checkpoint');
        }
        if (input.outcome === 'activation-failed' && !input.errorRef?.trim()) {
            throw new Error('contract-v2 activation failure requires an error reference');
        }
        const task = this.state.tasks.get(request.taskId);
        if (!task)
            throw new Error('contract-v2 activation requires the bound D task');
        if (input.outcome === 'activated' && task.status !== 'running') {
            // The real claim is the only authority for a running task.
            throw new Error('contract-v2 activation requires the task to be really running');
        }
        if (task.chainId !== request.chainId || task.assignee !== 'd' || task.mode !== 'execute') {
            throw new Error('contract-v2 activation requires the exact bound D execute task');
        }
        const binding = contracts.revisionApprovals.get(request.candidate.id);
        const approval = binding && contracts.approvals.get(binding.approvalId);
        const active = contracts.active.get(request.chainId);
        if (!binding || binding.chainId !== request.chainId
            || canonicalDigest(binding.candidateRef) !== canonicalDigest(request.candidate.ref)
            || !approval || approval.context.kind !== 'amendment'
            || approval.context.chainId !== request.chainId || approval.context.taskId !== request.taskId
            || canonicalDigest(approval.context.policyRef) !== canonicalDigest(request.oldRefs.policyRef)
            || canonicalDigest(approval.context.planRef) !== canonicalDigest(request.oldRefs.planRef)
            || approval.context.codeDigest !== request.codeDigest
            || approval.candidateDigest !== request.candidate.ref.digest
            || contracts.consumedApprovals.get(approval.id) !== canonicalDigest(approval)
            || canonicalDigest(active?.policyRef) !== canonicalDigest(binding.newPolicyRef)
            || canonicalDigest(active?.planRef) !== canonicalDigest(binding.newPlanRef)) {
            throw new Error('contract-v2 activation requires the exact consumed approval and active amendment');
        }
        const approvedPolicy = contracts.policies.get(`${binding.newPolicyRef.id}:${binding.newPolicyRef.revision}`);
        const approvedPlan = contracts.plans.get(`${binding.newPlanRef.id}:${binding.newPlanRef.revision}`);
        if (!approvedPolicy || !approvedPlan
            || canonicalDigest(approvedPolicy.ref) !== canonicalDigest(binding.newPolicyRef)
            || canonicalDigest(approvedPlan.ref) !== canonicalDigest(binding.newPlanRef)) {
            throw new Error('contract-v2 activation requires the persisted approved policy and plan');
        }
        if (input.outcome === 'activated') {
            if (latestRecordedCodeDigest(this.state, request.taskId) !== request.codeDigest) {
                throw new Error('contract-v2 activation requires the request-bound current code digest');
            }
        }
        // The checkpoint chain is rebound -> ready -> activated / activation-failed.
        // `ready` says the task may be claimed; the terminal step records what the
        // host actually did.
        const steps = checkpoint.step === 'rebound'
            ? [{ step: 'ready', errorRef: null }]
            : [];
        if (input.outcome === 'activated') {
            steps.push({ step: 'activated', errorRef: null });
        }
        else {
            // A failed activation keeps its error reference so the checkpoint stays
            // recoverable and the failure is not silently dropped.
            steps.push({ step: 'activation-failed', errorRef: input.errorRef.trim() });
        }
        await this.emitBatch(steps.map(step => storedContractEvent({
            type: 'contract/recovery-checkpoint',
            chainId: task.chainId,
            checkpoint: {
                requestId,
                taskId: task.id,
                step: step.step,
                candidateRef: request.candidate.ref,
                errorRef: step.errorRef,
            },
        }, task.id)));
        return true;
    }
    /**
     * v2 D plan amendment approval (master plan v1.1 T08, §4.10).
     *
     * One batch makes the whole revision self-consistent: the approval, the
     * complete new policy/plan objects, the adoption, the approval consumption,
     * the task rebind and the approved checkpoint. The candidate reference comes
     * from the persisted request — a replay must never depend on in-memory
     * state to supply it.
     */
    async approveRevision(input) {
        const contracts = this.state.contracts;
        if (!contracts)
            throw new Error('contract-v2 revision approval requires a contract index');
        const request = [...contracts.revisionRequests.values()]
            .find(value => value.candidate.id === input.candidateId);
        if (!request)
            throw new Error('contract-v2 revision approval requires a persisted request');
        const candidate = request.candidate;
        if (input.approval.context.kind !== 'amendment') {
            throw new Error('contract-v2 revision approval requires an amendment context');
        }
        if (input.approval.decision !== 'approved' || input.approval.source !== 'userQuestions') {
            throw new Error('contract-v2 revision approval requires an explicit Ask Me approval');
        }
        if (input.approval.candidateDigest !== candidate.ref.digest) {
            throw new Error('contract-v2 revision approval does not bind the requested candidate');
        }
        if (input.approval.context.chainId !== request.chainId
            || input.approval.context.taskId !== request.taskId
            || input.approval.context.codeDigest !== request.codeDigest) {
            throw new Error('contract-v2 revision approval does not bind the requested chain, task, and code');
        }
        const active = contracts.active.get(request.chainId);
        if (!active || canonicalDigest(active) !== canonicalDigest(request.oldRefs)) {
            throw new Error('contract-v2 revision approval must apply to the current active contract');
        }
        // §4.10: an unchanged strategy reuses the original policy ref.
        const policyRef = canonicalDigest(input.policy.ref) === canonicalDigest(request.oldRefs.policyRef)
            ? request.oldRefs.policyRef
            : input.policy.ref;
        if (canonicalDigest(policyRef) !== canonicalDigest(request.oldRefs.policyRef)) {
            const previous = input.policy.previous;
            if (!previous || canonicalDigest(previous) !== canonicalDigest(request.oldRefs.policyRef)) {
                throw new Error('contract-v2 revision approval requires the new policy to chain from the current one');
            }
        }
        // The new plan must chain from the plan it replaces.
        const previousPlanRef = input.plan.previous;
        if (!previousPlanRef || canonicalDigest(previousPlanRef) !== canonicalDigest(request.oldRefs.planRef)) {
            throw new Error('contract-v2 revision approval requires the new plan to chain from the current one');
        }
        if (canonicalDigest(input.plan.body.policyRef) !== canonicalDigest(policyRef)) {
            throw new Error('contract-v2 revision approval requires the new plan to bind the effective policy');
        }
        const chain = this.state.chains.get(request.chainId);
        const adopted = this.state.runtime.adoptedChains.get(request.chainId);
        const requiresRuntimeDisposition = chain?.executionContractVersion === 2 && adopted?.blockedDispositionVersion === 1;
        const dispositionControl = input.runtimeDispositionControl;
        const revisionProof = dispositionControl?.revisionApproval;
        if (requiresRuntimeDisposition && (!dispositionControl || !revisionProof
            || !this.runtimeBlockedDispositionVerifier?.(dispositionControl, this.state))) {
            throw new Error('contract-v2 revision approval requires a verified Ask Me and Host-quiescence control');
        }
        if (dispositionControl && (!revisionProof
            || dispositionControl.requestId !== `revision:${candidate.id}`
            || dispositionControl.taskId !== request.taskId
            || dispositionControl.disposition !== 'continue'
            || revisionProof.candidateId !== candidate.id
            || canonicalDigest(revisionProof.candidateRef) !== canonicalDigest(candidate.ref)
            || revisionProof.approvalId !== input.approval.id
            || revisionProof.approvalDigest !== canonicalDigest(input.approval)
            || canonicalDigest(revisionProof.sourcePolicyRef) !== canonicalDigest(request.oldRefs.policyRef)
            || canonicalDigest(revisionProof.sourcePlanRef) !== canonicalDigest(request.oldRefs.planRef)
            || revisionProof.codeDigest !== request.codeDigest)) {
            throw new Error('contract-v2 revision disposition control does not bind this Ask Me approval');
        }
        const budgetLimit = this.getGreenFailureLimit();
        const obligations = new Set();
        for (const item of input.plan.body.items) {
            for (const obligationId of item.obligationIds)
                obligations.add(obligationId);
        }
        const budgetSnapshot = {};
        for (const obligationId of obligations)
            budgetSnapshot[obligationId] = budgetLimit;
        const requestId = `revision:${candidate.id}`;
        await this.emitBatch((state) => {
            const events = [
                // The candidate objects land first: the revision approval binds the exact
                // proposal it applies, so the proposal must already be persisted when the
                // reducer checks it (same batch, earlier position).
                ...(canonicalDigest(policyRef) === canonicalDigest(request.oldRefs.policyRef) ? [] : [
                    storedContractEvent({
                        type: 'contract/policy-approved',
                        chainId: request.chainId,
                        policy: { ...input.policy, ref: policyRef },
                        approval: input.approval,
                    }, null),
                ]),
                storedContractEvent({
                    type: 'contract/plan-proposed',
                    chainId: request.chainId,
                    plan: input.plan,
                    producerTaskId: candidate.requestingTaskId,
                }, candidate.requestingTaskId),
                storedContractEvent({
                    type: 'contract/revision-approved',
                    chainId: request.chainId,
                    candidateRef: candidate.ref,
                    approval: input.approval,
                    newPolicyRef: policyRef,
                    newPlanRef: input.plan.ref,
                }, null),
                storedContractEvent({
                    type: 'contract/plan-adopted',
                    chainId: request.chainId,
                    planRef: input.plan.ref,
                    expectedPolicyRef: request.oldRefs.policyRef,
                    expectedPlanRef: request.oldRefs.planRef,
                    basisRefs: [`approval:${input.approval.id}`, ...input.plan.sourceRefs],
                    budgetSnapshot,
                    obligationBindings: input.plan.body.items.map(item => ({
                        itemId: item.id,
                        obligationIds: [...item.obligationIds],
                        basisRefs: [...item.sourceRefs],
                    })),
                }, null),
                storedContractEvent({
                    type: 'contract/recovery-checkpoint',
                    chainId: request.chainId,
                    checkpoint: {
                        requestId, taskId: request.taskId, step: 'approved',
                        candidateRef: candidate.ref, errorRef: null,
                    },
                }, request.taskId),
            ];
            const currentChain = state.chains.get(request.chainId);
            const currentAdopted = state.runtime.adoptedChains.get(request.chainId);
            const currentRequiresDisposition = currentChain?.executionContractVersion === 2
                && currentAdopted?.blockedDispositionVersion === 1;
            if (currentRequiresDisposition !== requiresRuntimeDisposition) {
                throw new Error('contract-v2 revision approval runtime policy changed before commit');
            }
            if (currentRequiresDisposition) {
                const control = dispositionControl;
                const task = state.tasks.get(request.taskId);
                const blockEvent = [...state.events].reverse().find(event => event.taskId === request.taskId && event.kind === 'task/blocked');
                const epoch = blockEvent && isPlainRecord(blockEvent.payload['blockEpoch']) ? blockEvent.payload['blockEpoch'] : undefined;
                if (!task || task.status !== 'blocked' || !blockEvent || !epoch
                    || epoch['id'] !== control.expectedBlockEpochId
                    || !this.runtimeBlockedDispositionVerifier?.(control, state)) {
                    throw new Error('contract-v2 revision approval no longer matches the blocked D task');
                }
                const target = validateRuntimeTarget(control.target);
                if (target.kind !== 'task' || target.chainId !== request.chainId || target.taskId !== task.id
                    || control.taskId !== task.id || control.ownerSessionId !== currentChain.ownerSessionId
                    || control.controlRef !== `blocked-disposition:${control.requestId}`) {
                    throw new Error('contract-v2 revision disposition does not bind the blocked D task');
                }
                const epochIdentity = epoch['identity'] === null ? null : validateRuntimeIdentity(epoch['identity']);
                if ((epochIdentity === null) !== (control.previousIdentity === null)
                    || (epochIdentity && (!control.previousIdentity
                        || runtimeAttemptKey(epochIdentity) !== runtimeAttemptKey(control.previousIdentity)))) {
                    throw new Error('contract-v2 revision disposition block owner changed');
                }
                const targetKey = runtimeTargetKey(target);
                const current = state.runtime.currentByTarget.get(targetKey);
                const previousRoundId = current?.roundId ?? null;
                let attempt;
                if (epochIdentity) {
                    attempt = state.runtime.attempts.get(runtimeAttemptKey(epochIdentity));
                    if (!current || current.roundId !== epochIdentity.roundId || current.attemptId !== epochIdentity.attemptId || !attempt
                        || control.quiescence.kind !== 'host-agent'
                        || control.quiescence.evidence.sessionId !== epochIdentity.sessionId
                        || control.quiescence.evidence.agentId !== epochIdentity.sessionId
                        || control.quiescence.evidence.liveDescendantAgentIds.length > 0) {
                        throw new Error('contract-v2 revision disposition has no exact Host quiescence proof');
                    }
                }
                else {
                    if (control.quiescence.kind !== 'never-launched' || control.quiescence.sessionId !== task.sessionId
                        || hasTaskRuntimeHistory(state, task)) {
                        throw new Error('contract-v2 revision disposition cannot prove the D task never launched');
                    }
                }
                const roundId = nid('r');
                const receipt = {
                    ...control,
                    target,
                    blockEpochId: String(epoch['id']),
                    blockedSeq: blockEvent.seq,
                    previousRoundId,
                    roundId,
                    reasonDigest: canonicalDigest(control.reason),
                    quiescenceDigest: runtimeBlockedDispositionQuiescenceDigest(control.quiescence),
                };
                if (attempt && (attempt.status === 'reserved' || attempt.status === 'active')) {
                    events.push({
                        chainId: task.chainId,
                        taskId: task.id,
                        kind: 'runtime/attempt-ended',
                        payload: {
                            identity: epochIdentity, outcome: 'cancelled',
                            failure: {
                                code: 'blocked-disposition', category: 'environment-unavailable',
                                detail: 'Host activity was quiesced for an Ask Me-approved D plan amendment.',
                            },
                            evidenceRefs: [`blocked-epoch:${epoch['id']}`, `host-agent:${control.quiescence.kind === 'host-agent' ? control.quiescence.evidence.agentId : ''}`],
                        },
                        author: 'system', at: Date.now(),
                    });
                }
                events.push({
                    chainId: task.chainId,
                    taskId: task.id,
                    kind: 'task/unblocked',
                    payload: {
                        reason: control.reason,
                        disposition: control.disposition,
                        blockedSeq: blockEvent.seq,
                        blockEpochId: epoch['id'],
                        runtimeDisposition: receipt,
                    },
                    author: 'system', at: Date.now(),
                });
                events.push({
                    chainId: task.chainId,
                    taskId: task.id,
                    kind: 'runtime/round-opened',
                    payload: {
                        target, roundId, previousRoundId,
                        cause: previousRoundId === null ? 'initial' : 'blocked-disposition',
                        controlRef: control.controlRef,
                        policySnapshot: copyRuntimePolicy(currentAdopted),
                    },
                    author: 'system', at: Date.now(),
                });
            }
            else {
                events.push({
                    chainId: request.chainId, taskId: request.taskId, kind: 'task/unblocked',
                    payload: { reason: `contract-v2 revision approved: ${input.approval.id}` },
                    author: 'human', at: Date.now(),
                });
            }
            events.push(storedContractEvent({
                type: 'contract/recovery-checkpoint',
                chainId: request.chainId,
                checkpoint: {
                    requestId, taskId: request.taskId, step: 'rebound',
                    candidateRef: candidate.ref, errorRef: null,
                },
            }, request.taskId));
            return events;
        });
        return true;
    }
    /**
     * v2 D plan amendment request (master plan v1.1 T08).
     *
     * The D task proposes a complete candidate for a genuine scope/permission
     * change, the system persists the exact candidate together with a `task/blocked` in one batch, and the task waits
     * for an exact user approval before anything is rebound. The candidate is
     * bound to the persisted active contract and the current code facts — the
     * model never gets to name the policy, plan, or code digest it is judged by.
     */
    async requestRevision(input, actor) {
        const t = this.state.tasks.get(input.taskId);
        if (!t)
            throw new Error('unknown task: ' + input.taskId);
        if (!can('block', actor, t, { boundTaskId: input.taskId }))
            throw new Error('permission denied');
        if (t.assignee !== 'd' || t.mode !== 'execute') {
            throw new Error('contract-v2 revision request requires a D(execute) task');
        }
        if (!input.reason.trim())
            throw new Error('revision request reason required');
        const contracts = this.state.contracts;
        const active = contracts?.active.get(t.chainId);
        if (!contracts || !active)
            throw new Error('contract-v2 revision request requires an active contract');
        if (!active.planRef)
            throw new Error('contract-v2 revision request requires an adopted plan');
        // The candidate must name the contract it is actually asking to change.
        if (canonicalDigest(input.candidate.policyRef) !== canonicalDigest(active.policyRef)
            || canonicalDigest(input.candidate.planRef) !== canonicalDigest(active.planRef)) {
            throw new Error('contract-v2 revision candidate does not bind the current active contract');
        }
        if (input.candidate.requestingTaskId !== t.id) {
            throw new Error('contract-v2 revision candidate must be requested by the bound D task');
        }
        // The candidate content must be an immutable archive reference, not a
        // model-written claim about where the proposal lives.
        const artifact = input.candidate.artifact;
        if (!artifact || artifact.complete !== true
            || typeof artifact.path !== 'string' || !artifact.path.trim()
            || !/^[a-f0-9]{64}$/.test(artifact.sha256)) {
            throw new Error('contract-v2 revision candidate requires a complete immutable artifact reference');
        }
        const prior = contracts.revisionCandidates.get(input.candidate.id);
        if (prior) {
            if (canonicalDigest(prior) !== canonicalDigest(input.candidate)) {
                throw new Error('contract-v2 revision candidate id is already bound to different content');
            }
            return prior;
        }
        let stored = input.candidate;
        await this.emitBatch(state => {
            const currentTask = state.tasks.get(t.id);
            const currentActive = state.contracts?.active.get(t.chainId);
            if (!currentTask || currentTask.chainId !== t.chainId || !currentActive?.planRef
                || canonicalDigest(currentActive) !== canonicalDigest(active)) {
                throw new Error('contract-v2 revision candidate does not bind the current active contract');
            }
            const priorCandidate = state.contracts?.revisionCandidates.get(input.candidate.id);
            if (priorCandidate) {
                if (canonicalDigest(priorCandidate) !== canonicalDigest(input.candidate)) {
                    throw new Error('contract-v2 revision candidate id is already bound to different content');
                }
                stored = priorCandidate;
                return null;
            }
            const pending = pendingRevision(state, currentTask);
            if (pending)
                throw new Error(`A pending revision (${pending}) already exists. Resolve it through Ask Me in the owning session before requesting another.`);
            return [
                storedContractEvent({
                    type: 'contract/revision-requested',
                    chainId: t.chainId,
                    taskId: t.id,
                    candidate: input.candidate,
                    oldRefs: { policyRef: currentActive.policyRef, planRef: currentActive.planRef },
                    codeDigest: input.candidate.codeDigest,
                }, t.id),
                storedContractEvent({
                    type: 'contract/recovery-checkpoint',
                    chainId: t.chainId,
                    checkpoint: {
                        requestId: `revision:${input.candidate.id}`,
                        taskId: t.id,
                        step: 'requested',
                        candidateRef: input.candidate.ref,
                        errorRef: null,
                    },
                }, t.id),
                this.blockedEvent(currentTask, input.reason, actor, {
                    ...signedFailureFact('permission-denied', 'revision-approval-required', input.reason, `Review candidate ${input.candidate.id} in the owning session using Ask Me before resuming D.`),
                    supplyAt: 'owning session / Ask Me',
                }),
                {
                    chainId: t.chainId, taskId: t.id, kind: 'task/commented',
                    payload: { body: `[revision-request] candidateId=${input.candidate.id}; waiting for the owning top-level session to open Ask Me. No approval has been recorded.` },
                    author: 'system', at: Date.now(),
                },
            ];
        });
        return stored;
    }
    /**
     * v2 plan adoption: bind the exact proposed plan to an accepted PT review of
     * that same proposal, then commit the adoption with the current policy ref,
     * the configured failure budget, and the per-item obligation bindings.
     * A skipped PT still requires a completed compliant P with a full low-risk
     * declaration; an old pass, a different proposal, or a stale review fails closed.
     */
    async adoptProposedPlan(chainId, reviewTaskId) {
        const contracts = this.state.contracts;
        const active = contracts?.active.get(chainId);
        if (!contracts || !active)
            throw new Error('contract-v2 adoption requires an active contract');
        const proposals = [...contracts.planProposals.values()].filter(value => value.chainId === chainId && value.producerTaskId !== '');
        if (proposals.length !== 1) {
            throw new Error('contract-v2 adoption requires exactly one proposed plan for the chain');
        }
        const proposal = proposals[0];
        const planRef = proposal.plan.ref;
        const review = contracts.reviews.get(reviewTaskId);
        const accepted = !!review && review.reasonKind === 'accepted'
            && review.target.kind === 'plan'
            && review.target.taskId === proposal.producerTaskId
            && canonicalDigest(review.target.planRef) === canonicalDigest(planRef)
            && canonicalDigest(review.target.policyRef) === canonicalDigest(active.policyRef);
        if (!accepted) {
            throw new Error('contract-v2 adoption requires the accepted PT review of the exact proposed plan');
        }
        const budgetLimit = this.getGreenFailureLimit();
        const obligations = new Set();
        for (const item of proposal.plan.body.items) {
            for (const obligationId of item.obligationIds)
                obligations.add(obligationId);
        }
        const budgetSnapshot = {};
        for (const obligationId of obligations)
            budgetSnapshot[obligationId] = budgetLimit;
        await this.appendContractEvent({
            type: 'contract/plan-adopted',
            chainId,
            planRef,
            expectedPolicyRef: active.policyRef,
            expectedPlanRef: active.planRef,
            basisRefs: [`review:${reviewTaskId}`, ...proposal.plan.sourceRefs],
            budgetSnapshot,
            obligationBindings: proposal.plan.body.items.map(item => ({
                itemId: item.id,
                obligationIds: [...item.obligationIds],
                basisRefs: [...item.sourceRefs],
            })),
        }, null);
        return true;
    }
    /**
     * Build the adoption event for an accepted PT review. The proposal, the review
     * target, the active policy and the current plan must all agree; otherwise the
     * adoption is refused instead of activating an unreviewed candidate.
     */
    buildPlanAdoption(state, chainId, reviewTaskId, target) {
        const contracts = state.contracts;
        const chainActive = contracts?.active.get(chainId);
        if (!contracts || !chainActive)
            return null;
        const proposal = [...contracts.planProposals.values()].find(value => value.chainId === chainId
            && value.producerTaskId === target.taskId
            && canonicalDigest(value.plan.ref) === canonicalDigest(target.planRef));
        if (!proposal)
            return null;
        if (canonicalDigest(chainActive.policyRef) !== canonicalDigest(target.policyRef))
            return null;
        if (chainActive.planRef && canonicalDigest(chainActive.planRef) === canonicalDigest(target.planRef)) {
            return null; // already active
        }
        const budgetLimit = this.getGreenFailureLimit();
        const obligations = new Set();
        for (const item of proposal.plan.body.items) {
            for (const obligationId of item.obligationIds)
                obligations.add(obligationId);
        }
        const budgetSnapshot = {};
        for (const obligationId of obligations)
            budgetSnapshot[obligationId] = budgetLimit;
        return {
            type: 'contract/plan-adopted',
            chainId,
            planRef: target.planRef,
            expectedPolicyRef: target.policyRef,
            expectedPlanRef: chainActive.planRef,
            basisRefs: [`review:${reviewTaskId}`, ...proposal.plan.sourceRefs],
            budgetSnapshot,
            obligationBindings: proposal.plan.body.items.map(item => ({
                itemId: item.id,
                obligationIds: [...item.obligationIds],
                basisRefs: [...item.sourceRefs],
            })),
        };
    }
    /** Configured D failure budget for the same obligation; the service owns this limit. */
    getGreenFailureLimit() {
        const configured = this.greenFailureLimit;
        return typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0
            ? configured
            : 5;
    }
    /**
     * Build the terminal review event for a v2 review completion.
     *
     * `needs-evidence` never reaches this point (the service refuses the
     * completion), and a method revision is a conclusive rejection of the
     * current delivery: the reviewer card completes and the orchestrator
     * routes it to the controlled D rework path. The target is the review-chain root, matching the legacy
     * `recordReview` semantics: a re-review of a reworked delivery still names
     * the root task so the projection keeps a single review status per root.
     */
    buildTerminalReviewEvent(state, task, record, review) {
        const accepted = record.reasonKind === 'accepted';
        const failed = record.reasonKind === 'plan-failure'
            || record.reasonKind === 'implementation-failure'
            || record.reasonKind === 'method-revision';
        if (!accepted && !failed)
            return null;
        const resolved = resolveReviewTarget(state, task, task.chainId);
        const targetTaskId = resolved?.root.id
            ?? (review.target.kind === 'plan' ? review.target.taskId : review.target.taskId);
        return {
            chainId: task.chainId,
            taskId: task.id,
            kind: accepted ? 'review/passed' : 'review/failed',
            payload: {
                reviewTaskId: task.id,
                targetTaskId,
                evidence: { verdict: review.verdict ?? 'fail', issues: structuredClone(review.issues) },
            },
            author: 'system',
            at: Date.now(),
        };
    }
    async verifyPersistedV2Acceptance(binding) {
        if (!this.planningStore || !this.contractArtifacts) {
            throw new Error('execution-contract-v2 acceptance journal or artifact store is unavailable');
        }
        const record = await this.readV2AcceptanceRequest(binding.requestId);
        const receipt = record?.receipt;
        if (!receipt || canonicalDigest(record.binding) !== canonicalDigest({
            sessionId: binding.sessionId,
            repoDir: binding.repoDir,
            workspaceDir: binding.workspaceDir,
            checklistIdentity: binding.checklistIdentity,
            requestText: binding.requestText,
            policyRef: binding.policyRef,
            policyDigest: binding.policyDigest,
            approvalDigest: binding.approvalDigest,
            artifactIdentity: binding.artifactIdentity,
        }) || receipt.answeredAt + V2_ACCEPTANCE_TTL_MS !== binding.expiresAt) {
            throw new Error('execution-contract-v2 acceptance journal does not verify the request');
        }
        let artifact;
        try {
            artifact = await this.contractArtifacts.readJson(binding.receiptRef);
        }
        catch {
            throw new Error('execution-contract-v2 acceptance artifact is unavailable');
        }
        if (canonicalDigest(artifact) !== binding.receiptDigest
            || canonicalDigest(artifact) !== binding.receiptRef.sha256
            || canonicalDigest(artifact) !== canonicalDigest({
                version: 1, kind: 'v2-chain-acceptance', receipt,
            })) {
            throw new Error('execution-contract-v2 acceptance artifact does not verify the decision');
        }
    }
    async createChain(input, actor) {
        if (!can('create-chain', actor, null))
            throw new Error('permission denied');
        if (input.signal?.aborted)
            throw new Error('execution-contract-v2 acceptance request was cancelled');
        // 工具边界硬拦：空标题链不得入库
        if (!input.title || !input.title.trim())
            throw new Error('title required');
        let admissionMode = null;
        if (!isTrustedV2AdmissionContext(input.v2Admission)) {
            throw new Error('execution-contract-v2-admission-untrusted');
        }
        if (!input.approvedPolicy) {
            throw new Error('execution-contract-v2 policy approval is required with chain creation');
        }
        const { policy, approval, approvalRef, artifactIdentity } = input.approvedPolicy;
        const expectedIdentity = canonicalDigest({ approvalRef, policyRef: policy.ref });
        if (!input.workspaceDir || !isPathInside(input.v2Admission.expectedRepoDir, input.workspaceDir)
            || !validatePolicy(policy.body).ok
            || canonicalDigest(policy.body) !== policy.ref.digest
            || policy.ref.digest !== input.v2Admission.expectedPolicyDigest
            || approval.candidateDigest !== policy.ref.digest
            || approval.context.kind !== 'planning'
            || approval.context.sessionId !== input.ownerSessionId
            || approval.context.repoDir !== input.v2Admission.expectedRepoDir
            || canonicalDigest(approval) !== input.v2Admission.expectedApprovalDigest
            || typeof approvalRef !== 'string' || !approvalRef.trim()
            || artifactIdentity !== expectedIdentity
            || artifactIdentity !== input.v2Admission.expectedArtifactIdentity
            || !policy.sourceRefs.includes(approval.id)
            || (approval.source === 'userMessage' && !/^[a-f0-9]{64}$/.test(input.approvedPolicy.deltaDigest ?? ''))
            || (approval.source === 'userQuestions' && input.approvedPolicy.deltaDigest !== undefined)
            || policy.body.repo.repoDir !== input.v2Admission.expectedRepoDir) {
            throw new Error('execution-contract-v2 policy approval does not match the trusted admission context');
        }
        const acceptance = input.v2Admission.acceptance;
        if (acceptance) {
            if (!isV2AcceptanceBinding(acceptance)
                || acceptance.sessionId !== input.ownerSessionId
                || !isPathInside(acceptance.repoDir, input.workspaceDir) || acceptance.workspaceDir !== input.workspaceDir
                || acceptance.policyDigest !== policy.ref.digest
                || canonicalDigest(acceptance.policyRef) !== canonicalDigest(policy.ref)
                || acceptance.approvalDigest !== canonicalDigest(approval)
                || acceptance.artifactIdentity !== artifactIdentity
                || acceptance.requestId !== input.v2Admission.expectedAcceptanceRequestId
                || canonicalDigest(acceptance.checklistIdentity) !== input.v2Admission.expectedChecklistIdentityDigest) {
                throw new Error('execution-contract-v2 acceptance receipt does not match the approved policy');
            }
            const existing = this.findV2AcceptanceChain(acceptance);
            if (existing) {
                await this.verifyPersistedV2Acceptance(acceptance);
                if (input.signal?.aborted)
                    throw new Error('execution-contract-v2 acceptance request was cancelled');
                return existing;
            }
        }
        const admission = decideV2Admission({
            ...input.v2Admission,
            mode: this.getV2AdmissionMode(),
            ownerSessionId: input.ownerSessionId,
        });
        if (!admission.ok)
            throw new Error(admission.code);
        admissionMode = admission.mode;
        if (admission.mode === 'acceptance' && !acceptance) {
            throw new Error('execution-contract-v2 acceptance receipt is required');
        }
        if (admission.mode === 'acceptance' && acceptance) {
            await this.verifyPersistedV2Acceptance(acceptance);
            if (input.signal?.aborted)
                throw new Error('execution-contract-v2 acceptance request was cancelled');
        }
        if (admission.mode === 'open' && acceptance !== null) {
            throw new Error('execution-contract-v2 open admission must not consume an acceptance request');
        }
        const runtimePolicySnapshot = copyRuntimePolicy({
            ...(input.runtimePolicySnapshot ?? DEFAULT_RUNTIME_POLICY),
            deliveryAnchorVersion: 1,
            blockedDispositionVersion: 1,
            blockedConditionVersion: 1,
        });
        const chain = {
            id: nid('ch'),
            title: input.title,
            status: 'planning',
            rootTaskId: null,
            specCardId: null,
            ownerSessionId: input.ownerSessionId,
            workspaceDir: input.workspaceDir ?? null,
            checklistContractVersion: input.checklistContractVersion === 1 ? 1 : null,
            executionContractVersion: 2,
            capabilities: input.capabilities ?? null,
            ...(admissionMode === 'acceptance' && input.v2Admission?.acceptance
                ? { v2Acceptance: input.v2Admission.acceptance }
                : {}),
            createdAt: Date.now(),
        };
        if (input.approvedPolicy) {
            const { policy, approval } = input.approvedPolicy;
            let result = chain;
            await this.emitBatchAfterPreflight(async () => {
                if (input.signal?.aborted)
                    throw new Error('execution-contract-v2 acceptance request was cancelled');
                if (chain.v2Acceptance)
                    await this.verifyPersistedV2Acceptance(chain.v2Acceptance);
                if (input.signal?.aborted)
                    throw new Error('execution-contract-v2 acceptance request was cancelled');
                const prior = chain.v2Acceptance
                    ? this.findV2AcceptanceChain(chain.v2Acceptance)
                    : this.findPlanningApprovalChain(approval);
                if (prior) {
                    result = prior;
                    return;
                }
                // Serialize preparation with approval deduplication, before the first durable event.
                await input.beforeCreate?.();
                if (input.signal?.aborted)
                    throw new Error('execution-contract-v2 acceptance request was cancelled');
            }, () => {
                if (result !== chain)
                    return null;
                const policyApprovalEvent = approval.source === 'userMessage'
                    ? { type: 'contract/policy-delta-approved', chainId: chain.id, policy, approval, approvalRef: input.approvedPolicy.approvalRef, deltaDigest: input.approvedPolicy.deltaDigest }
                    : { type: 'contract/policy-approved', chainId: chain.id, policy, approval };
                const events = [
                    {
                        chainId: chain.id, taskId: null, kind: 'chain/created',
                        payload: { ...chain }, author: actor, at: Date.now(),
                    },
                    storedContractEvent(policyApprovalEvent, null),
                ];
                if (runtimePolicySnapshot) {
                    events.push({
                        chainId: chain.id,
                        taskId: null,
                        kind: 'runtime/adopted',
                        payload: { version: 1, policySnapshot: runtimePolicySnapshot },
                        author: 'system',
                        at: Date.now(),
                    });
                }
                return events;
            });
            return result;
        }
        else {
            await this.emit({ chainId: chain.id, taskId: null, kind: 'chain/created', payload: { ...chain }, author: actor, at: Date.now() });
        }
        return chain;
    }
    findV2AcceptanceChain(binding) {
        const chain = [...this.state.chains.values()].find(existing => existing.v2Acceptance?.requestId === binding.requestId);
        if (!chain)
            return null;
        if (!chain.v2Acceptance || canonicalDigest(chain.v2Acceptance) !== canonicalDigest(binding)
            || chain.ownerSessionId !== binding.sessionId || chain.workspaceDir !== binding.workspaceDir
            || chain.executionContractVersion !== 2) {
            throw new Error('execution-contract-v2 acceptance request is already bound to a different chain target');
        }
        return structuredClone(chain);
    }
    findPlanningApprovalChain(approval, state = this.state) {
        if (approval.context.kind !== 'planning')
            return null;
        const digest = canonicalDigest(approval);
        const event = state.events.find(item => (item.kind === 'contract/policy-approved' || item.kind === 'contract/policy-delta-approved')
            && item.payload['approval'] && canonicalDigest(item.payload['approval']) === digest);
        const chain = event?.chainId ? state.chains.get(event.chainId) : undefined;
        if (!chain || chain.executionContractVersion !== 2 || chain.ownerSessionId !== approval.context.sessionId
            || !chain.workspaceDir || !isPathInside(approval.context.repoDir, chain.workspaceDir))
            return null;
        return structuredClone(chain);
    }
    matchesPlanningCardWrite(state, chain, key) {
        if (chain.v2Acceptance)
            return chain.v2Acceptance.requestId === key;
        if (chain.executionContractVersion !== 2 || !key.startsWith('planning:'))
            return false;
        const event = state.events.find(item => item.chainId === chain.id
            && (item.kind === 'contract/policy-approved' || item.kind === 'contract/policy-delta-approved'));
        const approval = event?.payload?.approval;
        return !!approval && approval.context.kind === 'planning' && key === `planning:${canonicalDigest(approval)}`;
    }
    async createSpecCard(chainId, sections, actor, targetBranch, tddPlan, baseline, idempotencyKey, greenfield) {
        if (!can('spec-edit', actor, null))
            throw new Error('permission denied');
        // targetBranch 服务端白名单校验（与 gate-policy resolveDiffBase 同款，拒 git 旗标注入）：
        // 缺省/空串 → null（存量链兼容，闸门回落 D 卡 body 文本解析）；非法值 → 拒绝建卡（失败要响亮）。
        let branch = null;
        if (targetBranch !== undefined && targetBranch !== null) {
            if (typeof targetBranch !== 'string')
                throw new Error('invalid targetBranch: must be a string or null');
            const t = targetBranch.trim();
            if (t) {
                if (!isSafeBranchName(t))
                    throw new Error(`invalid targetBranch: ${JSON.stringify(targetBranch)}（白名单 [A-Za-z0-9._/-] 且不以 - 开头）`);
                branch = t;
            }
        }
        const declaredPlan = this.normalizeTddPlan(tddPlan);
        // greenfield 是规划期声明的仓库事实：只接受布尔值，缺省 false。
        // 批准后该字段随规格卡冻结，是 D 卡 GREENFIELD=1 的唯一批准来源。
        if (greenfield !== undefined && typeof greenfield !== 'boolean') {
            throw new Error('invalid greenfield: must be a boolean');
        }
        const card = {
            id: nid('sc'), chainId, status: 'draft', sections, attachments: [], targetBranch: branch,
            tddPlan: declaredPlan, tddPlanRevision: 0,
            greenfield: greenfield === true,
            baselineRef: baseline?.ref ?? null,
            baselineSha: baseline?.sha ?? null,
            rawDialogueRef: null, approvedAt: null, approvedBy: null,
        };
        if (idempotencyKey) {
            let result = card;
            await this.emitBatch((state) => {
                const chain = state.chains.get(chainId);
                if (!chain || !this.matchesPlanningCardWrite(state, chain, idempotencyKey)) {
                    throw new Error('v2 acceptance spec-card idempotency key does not match its chain');
                }
                if (chain.specCardId) {
                    const existing = state.specCards.get(chain.specCardId);
                    if (!existing)
                        throw new Error('v2 acceptance chain references a missing spec card');
                    result = existing;
                    return null;
                }
                return [{ chainId, taskId: null, kind: 'spec-card/created', payload: { ...card }, author: actor, at: Date.now() }];
            });
            return structuredClone(result);
        }
        await this.emit({ chainId, taskId: null, kind: 'spec-card/created', payload: { ...card }, author: actor, at: Date.now() });
        return card;
    }
    /** 计划入卡前硬校验：非法计划拒绝建卡（旧链缺省 → null）。 */
    normalizeTddPlan(v) {
        if (v === undefined || v === null)
            return null;
        const checked = validateTddPlan(v);
        if (!checked.ok)
            throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
        return checked.value;
    }
    /** 链规格卡的 targetBranch；无链/无卡/未声明 → null。直读内存 state。 */
    specCardBranchOf(chainId) {
        const chain = this.state.chains.get(chainId);
        const card = chain?.specCardId ? this.state.specCards.get(chain.specCardId) : undefined;
        return card?.targetBranch ?? null;
    }
    /** v2 链已批准 policy 的目标分支；非 v2 链或无活动合同 → null。 */
    v2PolicyBranchOf(state, chainId) {
        const chain = state.chains.get(chainId);
        return resolveChainTargetBranch({
            chainVersion: chain?.executionContractVersion,
            contracts: state.contracts,
            chainId,
            specCardTargetBranch: null,
        });
    }
    /**
     * The approved target branch for a chain: the active policy's RepoBinding on
     * a v2 chain (the execution contract's only branch authority), the spec card
     * field on a v1 chain. Direct memory read; no snapshot.
     */
    approvedTargetBranchOf(chainId) {
        const chain = this.state.chains.get(chainId);
        return resolveChainTargetBranch({
            chainVersion: chain?.executionContractVersion,
            contracts: this.state.contracts,
            chainId,
            specCardTargetBranch: this.specCardBranchOf(chainId),
        });
    }
    async editSpecCard(cardId, sections, actor) {
        if (!can('spec-edit', actor, null))
            throw new Error('permission denied');
        const card = this.state.specCards.get(cardId);
        if (!card || card.status !== 'draft')
            throw new Error('spec card not editable');
        const updated = { ...card, sections };
        await this.emit({ chainId: card.chainId, taskId: null, kind: 'spec-card/edited', payload: { ...updated }, author: actor, at: Date.now() });
        return updated;
    }
    /** Human-only amendment of an approved card's TDD plan; the append-only event preserves the original approval and audit trail. */
    async amendSpecCardTddPlan(cardId, expectedRevision, plan, reason, actor, opts) {
        if (!can('spec-edit', actor, null))
            throw new Error('permission denied');
        await this.emitBatch((state) => {
            const card = state.specCards.get(cardId);
            if (!card)
                throw new Error('unknown spec card: ' + cardId);
            if (card.status !== 'approved')
                throw new Error('TDD plan amendment requires an approved spec card');
            const chain = state.chains.get(card.chainId);
            if (!chain || chain.status !== 'executing' || chain.specCardId !== cardId)
                throw new Error('TDD plan amendment requires the executing chain and its current spec card');
            if (opts?.expectedContext && (JSON.stringify(card) !== JSON.stringify(opts.expectedContext.card) || JSON.stringify(chain) !== JSON.stringify(opts.expectedContext.chain))) {
                throw new Error('TDD card context changed after approval; rerun confirmation');
            }
            if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
                throw new Error('expected TDD plan revision must be a non-negative integer');
            const currentRevision = card.tddPlanRevision ?? 0;
            if (expectedRevision !== currentRevision)
                throw new Error(`stale TDD plan revision: expected ${expectedRevision}, current ${currentRevision}`);
            const amendmentReason = reason.trim();
            if (!amendmentReason)
                throw new Error('TDD plan amendment reason required');
            if (amendmentReason.length > 2000)
                throw new Error('TDD plan amendment reason too long');
            const checked = validateTddPlan(plan);
            if (!checked.ok)
                throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
            const approval = opts?.approval;
            if (!approval || approval.source !== 'userQuestions' || approval.chainId !== card.chainId || approval.specCardId !== card.id || approval.revision !== currentRevision || approval.planSha256 !== tddPlanSha256(checked.value)) {
                throw new Error('TDD plan amendment approval missing or mismatched; obtain a fresh scoped userQuestions approval');
            }
            let resumeTask;
            if (opts?.resumeTaskId) {
                if (chain.executionContractVersion === 2 && state.runtime.adoptedChains.get(chain.id)?.deliveryAnchorVersion === 1) {
                    throw new Error('verified V2 blocked disposition control is unavailable');
                }
                resumeTask = state.tasks.get(opts.resumeTaskId);
                if (!resumeTask)
                    throw new Error('unknown task: ' + opts.resumeTaskId);
                if (resumeTask.chainId !== card.chainId || state.chains.get(card.chainId)?.specCardId !== cardId) {
                    throw new Error('TDD plan recovery task must belong to the amended spec card chain');
                }
                if (resumeTask.assignee !== 'd' || resumeTask.mode !== 'execute' || resumeTask.status !== 'blocked') {
                    throw new Error('TDD plan recovery requires a blocked D(execute) task');
                }
                const lastBlock = [...state.events].reverse().find((event) => event.taskId === resumeTask.id && event.kind === 'task/blocked');
                const blockReason = lastBlock && typeof lastBlock.payload['reason'] === 'string' ? lastBlock.payload['reason'] : '';
                if (!blockReason.startsWith('tdd-plan-review-required:') && !blockReason.startsWith('gave_up: gate bounced ')) {
                    throw new Error('TDD plan recovery only applies to a plan-review block or exhausted TDD gate budget');
                }
            }
            const previousPlanSha256 = tddPlanSha256(card.tddPlan ?? null);
            const tddPlanSha256Next = tddPlanSha256(checked.value);
            if (previousPlanSha256 === tddPlanSha256Next)
                throw new Error('TDD plan amendment is unchanged');
            const revision = currentRevision + 1;
            const events = [{
                    chainId: card.chainId,
                    taskId: null,
                    kind: 'spec-card/tdd-plan-amended',
                    payload: {
                        id: cardId,
                        previousRevision: currentRevision,
                        revision,
                        previousPlanSha256,
                        tddPlanSha256: tddPlanSha256Next,
                        tddPlan: checked.value,
                        reason: amendmentReason,
                        approval: { ...approval },
                    },
                    author: actor,
                    at: Date.now(),
                }];
            if (resumeTask) {
                events.push({ chainId: card.chainId, taskId: resumeTask.id, kind: 'task/unblocked', payload: { reason: `TDD plan revision ${revision} confirmed by human` }, author: actor, at: Date.now() });
            }
            return events;
        });
        return this.state.specCards.get(cardId);
    }
    async approveSpecCard(cardId, actor, idempotencyKey) {
        if (!can('spec-approve', actor, null))
            throw new Error('permission denied');
        if (idempotencyKey) {
            await this.emitBatch((state) => {
                const card = state.specCards.get(cardId);
                const chain = card ? state.chains.get(card.chainId) : undefined;
                if (!card || !chain || !this.matchesPlanningCardWrite(state, chain, idempotencyKey)) {
                    throw new Error('v2 acceptance spec-card idempotency key does not match its chain');
                }
                if (card.status === 'approved') {
                    if (chain.status === 'planning')
                        return [{ chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: actor, at: Date.now() }];
                    if (chain.status === 'executing')
                        return null;
                    throw new Error('v2 acceptance chain cannot be resumed from its current state');
                }
                if (card.tddPlan !== undefined && card.tddPlan !== null) {
                    const checked = validateTddPlan(card.tddPlan);
                    if (!checked.ok)
                        throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
                }
                return [
                    { chainId: chain.id, taskId: null, kind: 'spec-card/approved', payload: { id: cardId }, author: actor, at: Date.now() },
                    { chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: actor, at: Date.now() },
                ];
            });
            return structuredClone(this.state.specCards.get(cardId));
        }
        const card = this.state.specCards.get(cardId);
        if (!card)
            throw new Error('unknown spec card: ' + cardId);
        // 批准前置校验：已存计划必须完整（tdd 需可用 runner；unavailable 需 reason+evidence）。
        // 缺省（旧链/回放旧事件）允许批准，闸按 alarm-skip:tdd-plan-missing 留痕。
        if (card.tddPlan !== undefined && card.tddPlan !== null) {
            const checked = validateTddPlan(card.tddPlan);
            if (!checked.ok)
                throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
        }
        await this.emit({ chainId: card.chainId, taskId: null, kind: 'spec-card/approved', payload: { id: cardId }, author: actor, at: Date.now() });
        const updated = this.state.specCards.get(cardId);
        // 规格卡批准 → 链路进入 executing（语义正确的事件：chain/executing）
        await this.emit({ chainId: card.chainId, taskId: null, kind: 'chain/executing', payload: {}, author: actor, at: Date.now() });
        return updated;
    }
    /** 链级停滞终态（防线A，看门狗/V stall 超限专用机械记账）：executing → blocked。
     *  非 executing 调用即抛（fail-closed）；人工恢复=reopenChain（blocked 的唯一出边是 chain/reopened）。 */
    async blockStalledPhase(chainId, observed, reason, anchorId) {
        const lastSeq = observed.events.findLast(event => event.chainId === chainId)?.seq;
        const emitted = await this.emitBatch(state => {
            if (lastSeq === undefined || state.chains.get(chainId)?.status !== 'executing'
                || state.events.findLast(event => event.chainId === chainId)?.seq !== lastSeq)
                return null;
            const events = [];
            const at = Date.now();
            if (anchorId && state.tasks.get(anchorId)?.chainId === chainId
                && !state.events.some(event => event.taskId === anchorId && event.kind === 'task/commented'
                    && String(event.payload['body'] ?? '').startsWith('[create-failed]'))) {
                const body = reason.startsWith('[create-failed]') ? reason : '[create-failed] ' + reason;
                events.push({ chainId, taskId: anchorId, kind: 'task/commented', payload: { body }, author: 'system', at });
            }
            events.push({ chainId, taskId: null, kind: 'chain/blocked', payload: { reason }, author: 'system', at });
            return events;
        });
        return emitted !== null;
    }
    async blockChain(chainId, reason) {
        const chain = this.state.chains.get(chainId);
        if (!chain)
            throw new Error('unknown chain: ' + chainId);
        if (chain.status !== 'executing')
            throw new Error('blockChain requires executing chain, got: ' + chain.status);
        await this.emit({ chainId, taskId: null, kind: 'chain/blocked', payload: { reason }, author: 'system', at: Date.now() });
    }
    /** IM 投递失败留痕（仅 system 机械记账）：非状态转换注记事件，仅落盘供取证/GUI 观察。
     *  投递是旁路通知，失败绝不 block 链（评审决议）；留痕满足「禁止静默 skip」红线。 */
    async noteImDeliveryFailed(chainId, detail, actor) {
        if (actor !== 'system')
            throw new Error('permission denied: only system may note im delivery failure');
        await this.chainOf(chainId);
        return this.emit({ chainId, taskId: null, kind: 'chain/im-delivery-failed', payload: { detail }, author: actor, at: Date.now() });
    }
    /**
     * Issue one phase-card admission for an adopted V2 chain.
     *
     * The admission is the server's authority for what the next stage card may
     * be: it names the phase, the expected assignee and mode, the canonical
     * parent set and the phase revision. It is issued only when the chain is
     * adopted, executing, and the orchestration target has a live attempt, so a
     * model cannot invent a stage card for an arbitrary phase.
     */
    async issuePhaseCardAdmission(input) {
        if (!input.createRequestId.trim())
            throw new Error('phase card admission requires a createRequestId');
        if (!input.callId.trim())
            throw new Error('phase card admission requires a callId');
        if (!Number.isSafeInteger(input.phaseRevision) || input.phaseRevision < 1) {
            throw new Error('phase card admission requires a positive phaseRevision');
        }
        const target = {
            kind: 'orchestration', chainId: input.chainId, phase: input.phase,
        };
        const targetKey = runtimeTargetKey(target);
        let admission = null;
        await this.emitBatch(state => {
            const chain = state.chains.get(input.chainId);
            if (!chain || chain.executionContractVersion !== 2) {
                throw new Error('phase card admission requires an execution-contract-v2 chain');
            }
            if (!state.runtime.adoptedChains.has(chain.id)) {
                throw new Error('phase card admission requires an adopted V2 chain');
            }
            const prior = state.runtime.phaseCards.get(input.createRequestId);
            if (prior) {
                if (prior.target.chainId !== input.chainId || prior.target.phase !== input.phase
                    || prior.callId !== input.callId || prior.phaseRevision !== input.phaseRevision) {
                    throw new Error('phase card create request replay does not match the persisted receipt');
                }
                const originalAttempt = [...state.runtime.attempts.values()].find(value => value.identity.target.kind === 'orchestration'
                    && value.identity.target.chainId === input.chainId
                    && value.identity.target.phase === input.phase
                    && `phase:${canonicalDigest(value.identity)}` === prior.admissionId);
                if (!originalAttempt)
                    throw new Error('phase card replay has no verifiable original attempt');
                admission = {
                    admissionId: prior.admissionId,
                    identity: structuredClone(originalAttempt.identity),
                    expectedAssignee: prior.assignee,
                    expectedMode: prior.mode,
                    canonicalParentIds: [...prior.parentTaskIds],
                    phaseRevision: prior.phaseRevision,
                    acceptanceCandidateDigest: prior.acceptanceCandidateDigest ?? null,
                    acceptanceRound: prior.acceptanceRound ?? null,
                };
                return null;
            }
            if (chain.status !== 'executing') {
                throw new Error('phase card admission requires an executing chain');
            }
            const current = state.runtime.currentByTarget.get(targetKey);
            if (!current || current.interruptionId) {
                throw new Error('phase card admission requires a live orchestration round');
            }
            const attempt = [...state.runtime.attempts.values()].find(value => value.identity.target.kind === 'orchestration'
                && value.identity.target.chainId === input.chainId
                && value.identity.target.phase === input.phase
                && value.identity.roundId === current.roundId
                && value.identity.attemptId === current.attemptId);
            if (!attempt || attempt.status !== 'active') {
                throw new Error('phase card admission requires the current active orchestration attempt');
            }
            if (input.phaseRevision !== nextPhaseCardRevision(state, input.chainId, input.phase)) {
                throw new Error('phase card admission has a stale or invalid phase revision');
            }
            const admissionId = `phase:${canonicalDigest(attempt.identity)}`;
            // The expected card is derived from the server's own phase model, never
            // from the caller's request fields. A model asking for the D phase
            // cannot talk the server into a W card or into arbitrary parents.
            const expected = expectedPhaseCardOf(state, input.chainId, input.phase);
            if (!expected) {
                throw new Error('phase card admission has no expected card for phase ' + input.phase);
            }
            if (expected.parents.length === 0 && input.phase !== 'p') {
                throw new Error('phase card admission requires the canonical parent cards of phase ' + input.phase);
            }
            let acceptanceCandidateDigest = null;
            let acceptanceRound = null;
            if (input.phase === 'w3') {
                const finalDTaskId = expected.parents[0];
                if (!finalDTaskId)
                    throw new Error('phase card admission requires the accepted final D');
                const blocker = this.checkHumanAcceptanceForW3(input.chainId, finalDTaskId, state);
                if (blocker)
                    throw new Error('phase card admission requires current human acceptance: ' + blocker);
                const candidate = state.acceptances?.candidates.get(input.chainId);
                const acceptance = state.acceptances?.acceptances.get(input.chainId);
                if (candidate && acceptance && acceptanceAppliesTo(acceptance, candidate)) {
                    acceptanceCandidateDigest = candidate.candidateDigest;
                    acceptanceRound = acceptance.round;
                }
            }
            admission = {
                admissionId,
                identity: structuredClone(attempt.identity),
                expectedAssignee: expected.assignee,
                expectedMode: expected.mode,
                canonicalParentIds: [...expected.parents],
                phaseRevision: input.phaseRevision,
                acceptanceCandidateDigest,
                acceptanceRound,
            };
            return null;
        });
        if (!admission)
            throw new Error('phase card admission was not issued');
        this.phaseCardAdmissions.set(admission, {
            createRequestId: input.createRequestId,
            callId: input.callId,
            digest: canonicalDigest(admission),
        });
        return admission;
    }
    /**
     * Create one phase card under a server-issued admission.
     *
     * `task/created` and `runtime/phase-card-created` are written in the same
     * atomic batch, so the stage receipt and the card creation can never
     * diverge. A replayed create request returns the original card instead of
     * creating a second one.
     */
    async createPhaseTask(input, actor) {
        if (actor !== 'v' || !can('create-task', actor, null)) {
            throw new Error('permission denied: only the orchestrator may consume a phase admission');
        }
        if (!input.title || !input.title.trim())
            throw new Error('title required');
        const admission = input.admission;
        const issued = this.phaseCardAdmissions.get(admission);
        if (!issued || issued.createRequestId !== input.createRequestId || issued.callId !== input.callId
            || issued.digest !== canonicalDigest(admission)) {
            throw new Error('phase card admission was not issued for this create request');
        }
        if (admission.identity.target.kind !== 'orchestration'
            || admission.identity.target.chainId !== input.chainId) {
            throw new Error('phase card admission does not belong to this chain');
        }
        const phase = admission.identity.target.phase;
        const task = {
            id: nid('t'), chainId: input.chainId, title: input.title, body: input.body ?? '',
            assignee: admission.expectedAssignee, status: 'todo', mode: admission.expectedMode,
            priority: 1, parents: [...admission.canonicalParentIds], children: [],
            createdBy: 'v',
            attempts: 0, heartbeats: [], sessionId: '', reworkOfTaskId: null, resumeSessionId: null,
            reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
        };
        task.sessionId = 'kbn-' + task.id;
        const commit = {
            admissionId: admission.admissionId,
            createRequestId: input.createRequestId,
            callId: input.callId,
            phase,
            phaseRevision: admission.phaseRevision,
            parentTaskIds: [...admission.canonicalParentIds],
            acceptanceCandidateDigest: admission.acceptanceCandidateDigest,
            acceptanceRound: admission.acceptanceRound,
        };
        await this.emitBatch(state => {
            const chain = state.chains.get(input.chainId);
            if (!chain || chain.executionContractVersion !== 2
                || !state.runtime.adoptedChains.has(chain.id)) {
                throw new Error('phase card creation requires an adopted V2 chain');
            }
            // A replayed create request returns the original card.
            const prior = state.runtime.phaseCards.get(input.createRequestId);
            if (prior) {
                const existing = state.tasks.get(prior.taskId);
                if (!existing)
                    throw new Error('phase card receipt references an unknown task');
                const created = state.events.find(event => event.kind === 'task/created'
                    && event.chainId === input.chainId && event.taskId === prior.taskId);
                if (prior.admissionId !== admission.admissionId || prior.callId !== input.callId
                    || prior.target.chainId !== input.chainId || prior.target.phase !== phase
                    || prior.phaseRevision !== admission.phaseRevision
                    || (prior.acceptanceCandidateDigest ?? null) !== admission.acceptanceCandidateDigest
                    || (prior.acceptanceRound ?? null) !== admission.acceptanceRound
                    || prior.assignee !== admission.expectedAssignee || prior.mode !== admission.expectedMode
                    || !sameStringList(prior.parentTaskIds, admission.canonicalParentIds)
                    || !created || created.payload['title'] !== input.title
                    || created.payload['body'] !== (input.body ?? '')) {
                    throw new Error('phase card create request replay does not match the persisted receipt');
                }
                task.id = existing.id;
                task.sessionId = existing.sessionId;
                return null;
            }
            const current = state.runtime.currentByTarget.get(runtimeTargetKey(admission.identity.target));
            const attempt = state.runtime.attempts.get(runtimeAttemptKey(admission.identity));
            if (chain.status !== 'executing' || !current || current.interruptionId
                || current.roundId !== admission.identity.roundId || current.attemptId !== admission.identity.attemptId
                || !attempt || attempt.status !== 'active'
                || admission.admissionId !== `phase:${canonicalDigest(attempt.identity)}`) {
                throw new Error('phase card admission is stale or its orchestration attempt is not active');
            }
            if ([...state.runtime.phaseCards.values()].some(receipt => receipt.admissionId === admission.admissionId)) {
                throw new Error('phase card admission has already been consumed');
            }
            if (admission.phaseRevision !== nextPhaseCardRevision(state, input.chainId, phase)) {
                throw new Error('phase card admission has a stale phase revision');
            }
            // The canonical parents must exist and belong to this chain.
            for (const parentId of admission.canonicalParentIds) {
                const parent = state.tasks.get(parentId);
                if (!parent || parent.chainId !== input.chainId) {
                    throw new Error('phase card canonical parent is unavailable');
                }
                // A parent card must carry the success fact of its phase, not merely
                // exist. A card that is still running or blocked cannot be the parent
                // of the next stage.
                if (parent.status !== 'done' && parent.status !== 'archived') {
                    throw new Error('phase card canonical parent is not a completed delivery: ' + parentId);
                }
            }
            // The admission is re-verified inside the creation transaction: the
            // phase's canonical parents may have changed since it was issued.
            const expected = expectedPhaseCardOf(state, input.chainId, phase);
            if (!expected
                || expected.assignee !== admission.expectedAssignee
                || expected.mode !== admission.expectedMode
                || !sameStringList(expected.parents, admission.canonicalParentIds)) {
                throw new Error('phase card admission no longer matches the current phase facts');
            }
            // A semantic upstream that is still running or blocked blocks the
            // stage: the phase waits for that card instead of skipping past it.
            const blockers = nonTerminalSemanticParents(state.tasks.values(), input.chainId, admission.expectedAssignee, admission.expectedMode);
            if (blockers.length > 0) {
                throw new Error('phase card rejected: the semantic upstream is not terminal');
            }
            // The W3 stage keeps the existing final-D and human-acceptance gates;
            // a phase card may not route around them.
            if (phase === 'w3') {
                const deliveries = [...state.tasks.values()].filter(t => t.chainId === input.chainId
                    && t.assignee === 'd' && t.mode === 'execute'
                    && (t.status === 'done' || t.status === 'archived'));
                const selected = selectFinalDParent(state, input.chainId, deliveries.map(t => t.id));
                if (!selected.ok)
                    throw new Error('phase card rejected: ' + selected.reason);
                const acceptanceGate = this.checkHumanAcceptanceForW3(input.chainId, selected.finalD.id, state);
                if (acceptanceGate)
                    throw new Error('phase card rejected: ' + acceptanceGate);
                const currentCandidate = state.acceptances?.candidates.get(input.chainId);
                const currentAcceptance = state.acceptances?.acceptances.get(input.chainId);
                const acceptedCurrentCandidate = currentCandidate && currentAcceptance
                    && acceptanceAppliesTo(currentAcceptance, currentCandidate);
                const currentAcceptanceCandidateDigest = acceptedCurrentCandidate ? currentCandidate.candidateDigest : null;
                const currentAcceptanceRound = acceptedCurrentCandidate ? currentAcceptance.round : null;
                if (currentAcceptanceCandidateDigest !== admission.acceptanceCandidateDigest
                    || currentAcceptanceRound !== admission.acceptanceRound) {
                    throw new Error('phase card rejected: the accepted candidate changed after W3 admission');
                }
                if (!sameStringList(admission.canonicalParentIds, [selected.finalD.id])) {
                    throw new Error('phase card rejected: W3 requires exactly the accepted final D parent');
                }
            }
            return [
                {
                    chainId: input.chainId, taskId: task.id, kind: 'task/created',
                    payload: { ...task, phaseCardCommit: commit }, author: actor, at: Date.now(),
                },
                {
                    chainId: input.chainId, taskId: task.id, kind: 'runtime/phase-card-created',
                    payload: {
                        target: admission.identity.target,
                        admissionId: admission.admissionId,
                        phaseRevision: admission.phaseRevision,
                        createRequestId: input.createRequestId,
                        callId: input.callId,
                        taskId: task.id,
                        assignee: admission.expectedAssignee,
                        mode: admission.expectedMode,
                        parentTaskIds: [...admission.canonicalParentIds],
                        acceptanceCandidateDigest: admission.acceptanceCandidateDigest,
                        acceptanceRound: admission.acceptanceRound,
                    },
                    author: actor, at: Date.now(),
                },
                ...(state.chains.get(input.chainId)?.rootTaskId === null ? [{
                        chainId: input.chainId, taskId: null, kind: 'chain/root-task-set',
                        payload: { rootTaskId: task.id }, author: actor, at: Date.now(),
                    }] : []),
            ];
        });
        return this.state.tasks.get(task.id) ?? task;
    }
    async createTask(input, actor) {
        if (!can('create-task', actor, null))
            throw new Error('permission denied');
        // 工具边界硬拦：provided must be legal——空标题卡不得入库（GUI 曾现空标题链/卡）
        if (!input.title || !input.title.trim())
            throw new Error('title required');
        const chain = await this.chainOf(input.chainId);
        // V2 phase cards require a server-issued admission regardless of the
        // caller label. Human writes and controlled rework use separate APIs.
        const v2PhaseCard = chain.executionContractVersion === 2 && ((input.assignee === 'p' && input.mode === 'openspec')
            || (input.assignee === 'pt' && input.mode === 'review-plan')
            || (input.assignee === 'w' && input.mode === 'kb')
            || (input.assignee === 'd' && input.mode === 'execute')
            || (input.assignee === 'dt' && input.mode === 'review-impl'));
        if (v2PhaseCard) {
            throw new Error('create-task rejected: a V2 phase card requires a server-issued admission');
        }
        const explicitParents = input.parents && input.parents.length > 0;
        // 硬拦（防御纵深）：调用方未显式指定 parents（V 建全新阶段卡）时，按语义依赖查上游非终态——
        // 上游卡还卡着/未走完则拒绝建卡（防「P blocked 后仍建 PT」类事故）。显式 parents 的调用
        // （复审卡 parents=[rework.id]、createReworkTask）由调用方决定接链，不在此拦。
        if (!explicitParents) {
            const blockers = nonTerminalSemanticParents(this.state.tasks.values(), input.chainId, input.assignee, input.mode);
            if (blockers.length > 0) {
                const b = blockers.map((t) => `${t.assignee}/${t.mode}(${t.id}, ${t.status})`).join(', ');
                throw new Error(`create-task rejected: 上游 ${b} 未终态，下游 ${input.assignee}/${input.mode} 卡不能创建`);
            }
        }
        // 语义 parents 兜底：调用方（V 建卡）未显式指定 parents 时，按语义依赖自动接链上终态父任务，
        // 保证「父交接注入」通道闭合（如 w2 接 P、dt 接 d）。兜底对已显式传 parents 的
        // 调用（复审卡 parents=[rework.id]、createReworkTask）不生效。
        let parents = input.parents && input.parents.length > 0
            ? input.parents
            : resolveTaskParents(this.state.tasks.values(), input.chainId, input.assignee, input.mode);
        const deliveries = [...this.state.tasks.values()].filter(t => t.chainId === input.chainId
            && t.assignee === 'd' && t.mode === 'execute');
        if (chain.executionContractVersion === 2 && input.assignee === 'w' && input.mode === 'kb'
            && deliveries.some(t => t.status === 'done' || t.status === 'archived')) {
            const selected = selectFinalDParent(this.state, input.chainId, deliveries.map(t => t.id));
            if (!selected.ok)
                throw new Error(`create-task rejected: ${selected.reason}`);
            const directDt = parents.length === 2 ? this.state.tasks.get(parents[1]) : undefined;
            const acceptedDt = [...(this.state.contracts?.reviews.values() ?? [])].find(record => record.reasonKind === 'accepted' && record.target.kind === 'delivery'
                && record.target.taskId === selected.finalD.id && record.reviewTaskId === directDt?.id);
            if (explicitParents && (parents[0] !== selected.finalD.id
                || (parents.length !== 1 && !(parents.length === 2 && acceptedDt)))) {
                throw new Error('create-task rejected: W3 requires exactly the accepted final D parent');
            }
            // A chain with mandatory human acceptance scenarios cannot create W3
            // before the human accepted the current candidate. The acceptance is
            // bound to one candidate digest, so a changed candidate invalidates it.
            const acceptanceGate = this.checkHumanAcceptanceForW3(input.chainId, selected.finalD.id);
            if (acceptanceGate)
                throw new Error('create-task rejected: ' + acceptanceGate);
            if (!explicitParents)
                parents = [selected.finalD.id];
        }
        const task = { id: nid('t'), chainId: input.chainId, title: input.title, body: input.body ?? '', assignee: input.assignee, status: 'todo', mode: input.mode, priority: 1, parents, children: [], createdBy: actor === 'human' ? 'human' : 'v', attempts: 0, heartbeats: [], sessionId: '', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: input.reviewAttempt ?? 0, reviewStatus: 'not-required', capabilities: chain.capabilities ?? null };
        task.sessionId = 'kbn-' + task.id; // 确定性会话 id：与角色会话 id 一致，供追踪定位与 resume
        await this.emit({ chainId: input.chainId, taskId: task.id, kind: 'task/created', payload: { ...task }, author: actor, at: Date.now() });
        if (chain.rootTaskId === null) {
            await this.emit({ chainId: input.chainId, taskId: task.id, kind: 'chain/root-task-set', payload: { rootTaskId: task.id }, author: actor, at: Date.now() });
        }
        return task;
    }
    async claimTask(taskId, actor) {
        if (!can('claim', actor, null))
            throw new Error('permission denied');
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/claimed', payload: {}, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
    }
    /** Open the first execution round for one adopted V2 task or orchestration target. */
    async openRuntimeRound(targetInput) {
        const target = validateRuntimeTarget(targetInput);
        const targetKey = runtimeTargetKey(target);
        const candidateRoundId = randomUUID();
        let result = null;
        await this.emitBatch(state => {
            const chain = state.chains.get(target.chainId);
            const policySnapshot = state.runtime.adoptedChains.get(target.chainId);
            if (!chain || chain.executionContractVersion !== 2 || !policySnapshot) {
                throw new Error('runtime round requires an adopted V2 chain');
            }
            if (chain.status !== 'executing')
                throw new Error('runtime round requires an executing chain');
            if (target.kind === 'task') {
                const task = state.tasks.get(target.taskId);
                if (!task || task.chainId !== target.chainId)
                    throw new Error('runtime round references an unknown task');
                if (task.status !== 'todo' && task.status !== 'ready') {
                    throw new Error('runtime round cannot open for a blocked or terminal task');
                }
            }
            const current = state.runtime.currentByTarget.get(targetKey);
            if (current) {
                if (current.interruptionId)
                    throw new Error('runtime target is interrupted; use the verified continue service');
                const existing = state.runtime.rounds.get(current.roundId);
                if (!existing)
                    throw new Error('runtime target has an invalid current round pointer');
                result = existing;
                return null;
            }
            const round = {
                id: candidateRoundId,
                target,
                previousRoundId: null,
                cause: 'initial',
                controlRef: 'initial:' + targetKey,
                policySnapshot: copyRuntimePolicy(policySnapshot),
                openedAt: Date.now(),
            };
            result = round;
            return [{
                    chainId: target.chainId,
                    taskId: target.kind === 'task' ? target.taskId : null,
                    kind: 'runtime/round-opened',
                    payload: {
                        target,
                        roundId: round.id,
                        previousRoundId: null,
                        cause: 'initial',
                        controlRef: round.controlRef,
                        policySnapshot: round.policySnapshot,
                    },
                    author: 'system',
                    at: round.openedAt,
                }];
        });
        if (!result)
            throw new Error('runtime round was not committed');
        return structuredClone(result);
    }
    /**
     * Append an audited policy upgrade for an already adopted chain.
     *
     * The adopted policy was frozen at adoption; continuing an old chain must not
     * silently reuse an obsolete budget. The upgrade is a new event, never an
     * in-place rewrite: historical rounds keep their own policy snapshot and only
     * rounds opened after this event use the new one.
     *
     * Quiescence here means no Host activity can still execute under the old
     * policy: no reserved/active attempt and no prepared/queued/claimed launch.
     * A settled attempt with a current interruption is allowed only when the
     * human names that exact interruption, so an unbound pending interruption is
     * never silently upgraded around.
     */
    async upgradeRuntimePolicy(input, actor) {
        if (actor !== 'human')
            throw new Error('permission denied: runtime policy upgrade is human-only');
        const chainId = typeof input.chainId === 'string' ? input.chainId.trim() : '';
        const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
        const expectedPolicyDigest = typeof input.expectedPolicyDigest === 'string' ? input.expectedPolicyDigest.trim() : '';
        const expectedInterruptionId = typeof input.expectedInterruptionId === 'string'
            ? input.expectedInterruptionId.trim() : '';
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (!chainId || !requestId || !expectedPolicyDigest || !reason) {
            throw new Error('runtime policy upgrade requires chainId, requestId, expectedPolicyDigest and reason');
        }
        let result = null;
        await this.emitBatch(state => {
            const chain = state.chains.get(chainId);
            const adopted = state.runtime.adoptedChains.get(chainId);
            if (!chain || chain.executionContractVersion !== 2 || !adopted) {
                throw new Error('runtime policy upgrade requires an adopted V2 chain');
            }
            const prior = state.events.find(event => event.chainId === chainId
                && event.kind === 'runtime/policy-upgraded'
                && event.payload['requestId'] === requestId);
            if (prior) {
                const priorNext = prior.payload['policySnapshot'];
                if (typeof priorNext !== 'object' || priorNext === null || Array.isArray(priorNext)
                    || canonicalDigest(priorNext) !== canonicalDigest(input.policySnapshot)
                    || prior.payload['reason'] !== reason
                    || (prior.payload['interruptionId'] ?? '') !== expectedInterruptionId) {
                    throw new Error('runtime policy upgrade requestId is already bound to a different policy or reason');
                }
                result = copyRuntimePolicy(adopted);
                return null;
            }
            const priorUpgrade = state.events.find(event => event.chainId === chainId
                && event.kind === 'runtime/policy-upgraded');
            if (priorUpgrade) {
                throw new Error('runtime policy upgrade is allowed once per chain');
            }
            if (canonicalDigest(adopted) !== expectedPolicyDigest) {
                throw new Error('runtime policy upgrade expectedPolicyDigest does not match the adopted policy');
            }
            const interrupted = [...state.runtime.currentByTarget.values()]
                .filter(current => current.target.chainId === chainId && current.interruptionId !== null);
            if (interrupted.length > 0) {
                if (!expectedInterruptionId || interrupted.length !== 1
                    || interrupted[0]?.interruptionId !== expectedInterruptionId) {
                    throw new Error('runtime policy upgrade requires the exact current interruptionId for an interrupted chain');
                }
            }
            else if (expectedInterruptionId) {
                throw new Error('runtime policy upgrade names an interruption that is not current');
            }
            const next = copyRuntimePolicy({
                ...input.policySnapshot,
                deliveryAnchorVersion: adopted.deliveryAnchorVersion,
                blockedDispositionVersion: adopted.blockedDispositionVersion,
                blockedConditionVersion: adopted.blockedConditionVersion,
            });
            if (canonicalDigest(next) === canonicalDigest(adopted)) {
                throw new Error('runtime policy upgrade does not change the adopted policy');
            }
            const expectedNext = copyRuntimePolicy({
                ...adopted,
                maxCallsPerToolPerRound: DEFAULT_RUNTIME_POLICY.maxCallsPerToolPerRound,
            });
            if (canonicalDigest(next) !== canonicalDigest(expectedNext)) {
                throw new Error(`runtime policy upgrade may only raise maxCallsPerToolPerRound to ${DEFAULT_RUNTIME_POLICY.maxCallsPerToolPerRound}`);
            }
            for (const attempt of state.runtime.attempts.values()) {
                if (attempt.identity.target.chainId !== chainId)
                    continue;
                if (attempt.status === 'reserved' || attempt.status === 'active') {
                    throw new Error('runtime policy upgrade requires a quiet chain: an attempt is reserved or active');
                }
            }
            for (const launch of state.runtime.launches.values()) {
                if (launch.identity.target.chainId !== chainId)
                    continue;
                if (launch.status === 'prepared' || launch.status === 'queued' || launch.status === 'claimed') {
                    throw new Error('runtime policy upgrade requires a quiet chain: a launch is still pending');
                }
            }
            result = next;
            return [{
                    chainId,
                    taskId: null,
                    kind: 'runtime/policy-upgraded',
                    payload: {
                        previousPolicySnapshot: copyRuntimePolicy(adopted),
                        policySnapshot: next,
                        reason,
                        requestId,
                        ...(expectedInterruptionId ? { interruptionId: expectedInterruptionId } : {}),
                    },
                    author: actor,
                    at: Date.now(),
                }];
        });
        if (!result)
            throw new Error('runtime policy upgrade was not committed');
        return structuredClone(result);
    }
    /** Reserve one attempt without making the task appear to be running. */
    async reserveRuntimeAttempt(targetInput, roundId, sessionIdOverride) {
        const target = validateRuntimeTarget(targetInput);
        if (typeof roundId !== 'string' || !roundId.trim())
            throw new Error('runtime roundId required');
        const candidateAttemptId = randomUUID();
        const candidateLaunchRequestId = randomUUID();
        let result = null;
        const reserve = () => this.emitBatchAfterPreflight(null, state => {
            const targetKey = runtimeTargetKey(target);
            const chain = state.chains.get(target.chainId);
            if (!chain || !state.runtime.adoptedChains.has(target.chainId)) {
                throw new Error('runtime attempt requires an adopted V2 chain');
            }
            if (chain.status !== 'executing')
                throw new Error('runtime attempt requires an executing chain');
            const current = state.runtime.currentByTarget.get(targetKey);
            if (!current || current.roundId !== roundId || current.interruptionId) {
                throw new Error('runtime attempt has no matching ready round');
            }
            if (current.attemptId) {
                const existing = [...state.runtime.attempts.values()].find(attempt => attempt.identity.attemptId === current.attemptId
                    && attempt.identity.roundId === roundId
                    && runtimeTargetKey(attempt.identity.target) === targetKey);
                if (existing && (existing.status === 'reserved' || existing.status === 'active')) {
                    result = existing.identity;
                    return null;
                }
                throw new Error('runtime target has a stale attempt pointer');
            }
            if ([...state.runtime.attempts.values()].some(attempt => attempt.identity.roundId === roundId
                && runtimeTargetKey(attempt.identity.target) === targetKey
                && (attempt.status === 'reserved' || attempt.status === 'active'))) {
                throw new Error('runtime target already has a live attempt');
            }
            let sessionId;
            if (target.kind === 'task') {
                const task = state.tasks.get(target.taskId);
                if (!task || task.chainId !== target.chainId)
                    throw new Error('runtime attempt references an unknown task');
                if (task.status !== 'ready')
                    throw new Error('runtime task must be ready before reservation');
                sessionId = task.sessionId;
            }
            else {
                if (sessionIdOverride !== undefined && (!sessionIdOverride.trim() || sessionIdOverride.length > 512)) {
                    throw new Error('runtime orchestration sessionId override is invalid');
                }
                sessionId = sessionIdOverride ?? 'kbn-v-' + target.chainId;
            }
            const policy = state.runtime.rounds.get(roundId)?.policySnapshot;
            if (!policy)
                throw new Error('runtime attempt references an unknown round');
            const ordinal = nextAttemptOrdinal(state.runtime, targetKey, roundId);
            if (!isRuntimeAttemptAllowed(policy, ordinal))
                throw new Error('runtime attempt budget exhausted');
            const identity = { target, roundId, attemptId: candidateAttemptId, sessionId };
            result = identity;
            return [{
                    chainId: target.chainId,
                    taskId: target.kind === 'task' ? target.taskId : null,
                    kind: 'runtime/attempt-reserved',
                    payload: { identity, ordinal, launchRequestId: candidateLaunchRequestId },
                    author: 'system',
                    at: Date.now(),
                }];
        }, true);
        const coordinationKey = this.store.coordinationKey;
        if (coordinationKey) {
            const previous = reservationQueues.get(coordinationKey) ?? Promise.resolve();
            const pending = previous.then(reserve);
            const settled = pending.then(() => undefined, () => undefined);
            reservationQueues.set(coordinationKey, settled);
            try {
                await pending;
            }
            finally {
                if (reservationQueues.get(coordinationKey) === settled)
                    reservationQueues.delete(coordinationKey);
            }
        }
        else {
            await reserve();
        }
        if (!result)
            throw new Error('runtime attempt was not reserved');
        return structuredClone(result);
    }
    /** Persist the system-created D worktree snapshot before the first model turn can use tools. */
    async bindRuntimeDeliveryAnchor(identityInput, anchorInput, signal) {
        const identity = validateRuntimeIdentity(identityInput);
        const taskTarget = identity.target;
        if (taskTarget.kind !== 'task')
            throw new Error('delivery worktree anchor requires a task attempt');
        if (signal?.aborted)
            throw new Error('delivery worktree anchor binding cancelled');
        const anchor = {
            ...structuredClone(anchorInput),
            identity,
            chainId: taskTarget.chainId,
            taskId: taskTarget.taskId,
        };
        const attemptKey = runtimeAttemptKey(identity);
        await this.emitBatchAfterPreflight(async () => {
            if (signal?.aborted)
                throw new Error('delivery worktree anchor binding cancelled');
        }, state => {
            if (signal?.aborted)
                throw new Error('delivery worktree anchor binding cancelled');
            const attempt = state.runtime.attempts.get(attemptKey);
            const targetKey = runtimeTargetKey(taskTarget);
            const current = state.runtime.currentByTarget.get(targetKey);
            const task = state.tasks.get(taskTarget.taskId);
            const adopted = state.runtime.adoptedChains.get(taskTarget.chainId);
            if (!attempt || attempt.status !== 'reserved' || !current
                || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId
                || current.interruptionId || !task || task.chainId !== taskTarget.chainId
                || task.status !== 'ready' || task.sessionId !== identity.sessionId
                || task.assignee !== 'd' || task.mode !== 'execute'
                || adopted?.deliveryAnchorVersion !== 1) {
                throw new Error('delivery worktree anchor requires the current reserved V2 D attempt');
            }
            const existing = deliveryAnchorForRepo(state.runtime, task.id, anchor.repoDir);
            if (existing) {
                const comparable = { ...anchor, identity: existing.identity };
                if (canonicalDigest(existing) !== canonicalDigest(comparable)) {
                    throw new Error(`delivery worktree anchor is already bound to different source state [anchor-duplicate-for-repo]: only one delivery worktree anchor per repository per D task is allowed (duplicate: ${anchor.repoDir}). The persisted anchor is authoritative: reuse the existing anchor unchanged for a same-source rebind, or report the divergent source state so the D task can be rebuilt with the correct repository binding, then retry.`);
                }
                if (existing.identity.sessionId === identity.sessionId)
                    return null;
                // A human-confirmed session rotation keeps the same worktree facts but
                // binds them to the new incarnation; the new event supersedes the old
                // anchor for this repository while the old one stays in history.
            }
            if (task.reworkOfTaskId !== anchor.sourceTaskId) {
                throw new Error('delivery worktree anchor source delivery does not match the rework task');
            }
            const sourceIssue = deliveryAnchorSourceIssue(state, task, anchor);
            if (sourceIssue)
                throw new Error(sourceIssue);
            return [{
                    chainId: task.chainId,
                    taskId: task.id,
                    kind: 'runtime/delivery-anchor-bound',
                    payload: anchor,
                    author: 'system',
                    at: Date.now(),
                }];
        });
    }
    /** Return the current V2 W3 admission blocker from the service's latest projection. */
    runtimeW3AdmissionBlocker(taskId) {
        const state = this.snapshotSync();
        const task = state.tasks.get(taskId);
        return task ? this.w3AdmissionBlockerOf(state, task) : 'W3 task is unavailable';
    }
    /** Activate a reserved attempt only after the host pre-step admits this exact turn. */
    async activateRuntimeAttempt(identityInput, turn, step, sessionStartSeq, signal, context) {
        const identity = validateRuntimeIdentity(identityInput);
        if (signal.aborted)
            throw new Error('runtime attempt activation cancelled');
        const attemptKey = runtimeAttemptKey(identity);
        await this.emitBatchAfterPreflight(async () => {
            if (signal.aborted)
                throw new Error('runtime attempt activation cancelled');
        }, state => {
            if (signal.aborted)
                throw new Error('runtime attempt activation cancelled');
            const attempt = state.runtime.attempts.get(attemptKey);
            const targetKey = runtimeTargetKey(identity.target);
            const current = state.runtime.currentByTarget.get(targetKey);
            if (!attempt || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
                throw new Error('runtime attempt activation is stale');
            }
            if (attempt.status === 'active')
                return null; // Later pre-steps belong to the same attempt.
            // A Host pre-step can arrive after a tool-limit interruption already
            // settled this exact attempt. That is a late turn, not a new activation:
            // treat it as a no-op so the dispatcher can finish the stale turn cleanly.
            // Never revive it, and never accept a different current attempt (the
            // stale check above still fails closed).
            if (attempt.status === 'settled')
                return null;
            if (attempt.status !== 'reserved')
                throw new Error('runtime attempt is no longer reserved');
            const events = [];
            if (identity.target.kind === 'task') {
                const task = state.tasks.get(identity.target.taskId);
                if (!task || task.status !== 'ready' || task.sessionId !== identity.sessionId) {
                    throw new Error('runtime task identity or status changed before activation');
                }
                if (context.reviewTarget) {
                    const role = task.assignee;
                    const currentReview = role === 'pt' || role === 'dt' ? this.reviewContext(task, state) : null;
                    if (!currentReview || context.reviewTarget.kind !== (role === 'pt' ? 'plan' : 'delivery')
                        || !sameReviewTarget(currentReview.currentTarget, context.reviewTarget)) {
                        throw new Error('runtime review target changed before activation');
                    }
                }
                const w3AdmissionBlocker = this.w3AdmissionBlockerOf(state, task);
                if (w3AdmissionBlocker)
                    throw new Error('W3 activation rejected: ' + w3AdmissionBlocker);
                events.push({
                    chainId: identity.target.chainId,
                    taskId: task.id,
                    kind: 'task/claimed',
                    payload: {},
                    author: 'system',
                    at: Date.now(),
                });
            }
            events.push({
                chainId: identity.target.chainId,
                taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                kind: 'runtime/attempt-started',
                payload: {
                    identity,
                    turn,
                    step,
                    sessionStartSeq,
                    roleContextDigest: context.roleContextDigest,
                    taskFactsDigest: context.taskFactsDigest,
                    contractRefs: [...context.contractRefs],
                    ...(context.reviewTarget ? { reviewTarget: context.reviewTarget } : {}),
                },
                author: 'system',
                at: Date.now(),
            });
            return events;
        });
    }
    async settleRuntimeAttempt(identityInput, outcome, evidenceRefs = [], failure = null) {
        const identity = validateRuntimeIdentity(identityInput);
        const key = runtimeAttemptKey(identity);
        await this.emitBatch(state => {
            const attempt = state.runtime.attempts.get(key);
            if (!attempt)
                throw new Error('runtime attempt settlement references an unknown attempt');
            if (attempt.status === 'settled') {
                if (attempt.outcome !== outcome)
                    throw new Error('runtime attempt already settled with a different outcome');
                return null;
            }
            if (attempt.status !== 'reserved' && attempt.status !== 'active')
                throw new Error('runtime attempt is not live');
            const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
            if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
                throw new Error('runtime attempt settlement is stale');
            }
            const at = Date.now();
            const events = [{
                    chainId: identity.target.chainId,
                    taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                    kind: 'runtime/attempt-ended',
                    payload: { identity, outcome, failure, evidenceRefs: [...evidenceRefs] },
                    author: 'system',
                    at,
                }];
            const target = identity.target;
            if (target.kind === 'orchestration' && outcome === 'failure'
                && (failure?.['code'] === 'host-session-replaced' || failure?.['code'] === 'host-session-lost')) {
                const policy = state.runtime.rounds.get(identity.roundId)?.policySnapshot;
                const nextOrdinal = attempt.ordinal + 1;
                if (!policy || !isRuntimeAttemptAllowed(policy, nextOrdinal)) {
                    events.push({
                        chainId: target.chainId, taskId: null, kind: 'runtime/interrupted',
                        payload: {
                            id: randomUUID(), identity, target, code: 'runtime-limit', category: 'environment-unavailable',
                            source: 'host', confidence: 'verified',
                            detail: 'The orchestration host session was replaced after the runtime attempt budget was exhausted.',
                            evidenceRefs: [...evidenceRefs],
                        }, author: 'system', at,
                    });
                }
                else {
                    events.push({
                        chainId: target.chainId, taskId: null, kind: 'runtime/retry-scheduled',
                        payload: {
                            target, roundId: identity.roundId, previousAttemptId: identity.attemptId,
                            nextOrdinal, notBefore: at, causeRefs: [...evidenceRefs],
                        }, author: 'system', at,
                    });
                }
                return events;
            }
            if (outcome !== 'failure' || failure?.['code'] !== 'transient-model-turn' || target.kind !== 'task')
                return events;
            const policy = state.runtime.rounds.get(identity.roundId).policySnapshot;
            const nextOrdinal = attempt.ordinal + 1;
            const delay = policy.retryDelaysMs[attempt.ordinal - 1];
            const exhausted = delay === undefined || !isRuntimeAttemptAllowed(policy, nextOrdinal);
            const scope = { chainId: target.chainId, taskId: target.taskId, author: 'system', at };
            if (!exhausted && attempt.status === 'active' && !current.interruptionId
                && state.chains.get(target.chainId)?.status === 'executing'
                && state.tasks.get(target.taskId)?.status === 'running'
                && evidenceRefs.length && ![...state.runtime.toolUses.values()].some(use => use.identity.roundId === identity.roundId
                && runtimeAttemptKey(use.identity) === key)) {
                events.push({ ...scope, kind: 'runtime/retry-scheduled', payload: {
                        target, roundId: identity.roundId, previousAttemptId: identity.attemptId,
                        nextOrdinal, notBefore: at + delay, causeRefs: [...evidenceRefs],
                    } });
            }
            else {
                events.push({ ...scope, kind: 'runtime/interrupted', payload: {
                        id: randomUUID(), identity, target, code: exhausted ? 'runtime-limit' : 'runtime-unavailable',
                        category: 'environment-unavailable', source: 'host', confidence: 'verified', evidenceRefs,
                        detail: exhausted ? `Model retry budget exhausted after ${attempt.ordinal} attempts: ${failure['detail']}` : failure['detail'],
                    } });
            }
            return events;
        });
    }
    /** Reserve a real ToolExecution.callId against the current active attempt before its body runs. */
    async recordRuntimeToolUse(identityInput, useInput) {
        const identity = validateRuntimeIdentity(identityInput);
        const use = structuredClone(useInput);
        let result = { allowed: false, code: 'stale-attempt', detail: 'runtime tool use was not recorded' };
        await this.emitBatch(state => {
            const key = runtimeAttemptKey(identity);
            const attempt = state.runtime.attempts.get(key);
            const targetKey = runtimeTargetKey(identity.target);
            const current = state.runtime.currentByTarget.get(targetKey);
            if (!attempt || attempt.status !== 'active' || !current
                || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
                result = { allowed: false, code: 'stale-attempt', detail: 'tool call does not belong to the current active attempt' };
                return null;
            }
            if (identity.target.kind === 'task') {
                const task = state.tasks.get(identity.target.taskId);
                if (!task || task.chainId !== identity.target.chainId || task.sessionId !== identity.sessionId
                    || task.status !== 'running' || current.interruptionId) {
                    result = { allowed: false, code: 'stale-attempt', detail: 'tool call target is no longer a running task' };
                    return null;
                }
                const w3Blocker = this.w3AdmissionBlockerOf(state, task);
                if (w3Blocker) {
                    result = { allowed: false, code: 'stale-attempt', detail: 'W3 runtime admission rejected: ' + w3Blocker };
                    return null;
                }
            }
            if (!attempt.taskFactsDigest || !/^[a-f0-9]{64}$/.test(use.contextDigest)) {
                result = { allowed: false, code: 'stale-attempt', detail: 'trusted active context digest is unavailable' };
                return null;
            }
            // A tool's class is reviewed; the only allowed deviation is the
            // diagnostic-only mode of `kanban_complete` (dryRun), which is recorded
            // as its own fact so a submission can never be disguised as a probe.
            const reviewedClass = runtimeToolCounterClass(use.tool);
            const diagnostic = use.tool === 'kanban_complete' && use.dryRun === true;
            if (use.counterClass !== (diagnostic ? 'read-only' : reviewedClass)) {
                throw new Error('runtime tool counter class does not match the reviewed tool policy');
            }
            const useKey = runtimeToolUseKey(identity, use.callId);
            if (state.runtime.toolUses.has(useKey)) {
                result = { allowed: false, code: 'duplicate-call', detail: 'this host callId already has a persisted execution record; the tool body will not run again' };
                return null;
            }
            const round = state.runtime.rounds.get(identity.roundId);
            if (!round)
                throw new Error('runtime tool use references an unknown round');
            let limitCode = null;
            let detail = '';
            if (use.counterClass === 'ordinary'
                && countToolUses(state.runtime.toolUses, identity.target, identity.roundId, use.tool)
                    >= round.policySnapshot.maxCallsPerToolPerRound) {
                limitCode = 'tool-limit';
                detail = `runtime per-round tool budget exhausted: ${use.tool}`;
            }
            if (use.counterClass === 'closeout'
                && countToolUses(state.runtime.toolUses, identity.target, identity.roundId, use.tool, 'closeout')
                    >= round.policySnapshot.maxCallsPerToolPerRound) {
                limitCode = 'tool-limit';
                detail = `runtime closeout budget exhausted: ${use.tool}`;
            }
            if (use.counterClass === 'heartbeat') {
                const prior = [...state.runtime.toolUses.values()]
                    .filter(entry => entry.identity.roundId === identity.roundId
                    && runtimeTargetKey(entry.identity.target) === targetKey
                    && entry.use.tool === use.tool && entry.use.counterClass === 'heartbeat')
                    .map(entry => entry.recordedAt ?? 0).sort((a, b) => a - b);
                const totalCalls = prior.length;
                let countedCalls = 0;
                let lastCountedAt = null;
                for (const at of prior) {
                    if (lastCountedAt === null || at - lastCountedAt >= round.policySnapshot.heartbeat.minIntervalMs) {
                        countedCalls++;
                        lastCountedAt = at;
                    }
                }
                const now = Date.now();
                const countsNow = lastCountedAt === null || now - lastCountedAt >= round.policySnapshot.heartbeat.minIntervalMs;
                if (totalCalls >= round.policySnapshot.heartbeat.maxTotalCalls
                    || (countsNow && countedCalls >= round.policySnapshot.heartbeat.maxCountedCalls)) {
                    limitCode = 'tool-limit';
                    detail = `runtime heartbeat budget exhausted: ${use.tool}`;
                }
            }
            if (limitCode === null) {
                const priorCodes = new Set([...state.runtime.toolResults.values()]
                    .filter(entry => entry.result.stage === 'final'
                    && entry.identity.roundId === identity.roundId
                    && entry.identity.attemptId === identity.attemptId
                    && runtimeTargetKey(entry.identity.target) === targetKey
                    && entry.result.outcome === 'failure'
                    && Boolean(entry.result.stableCode?.trim())
                    && state.runtime.toolUses.get(runtimeToolUseKey(entry.identity, entry.result.callId))?.use.tool === use.tool
                    && state.runtime.toolUses.get(runtimeToolUseKey(entry.identity, entry.result.callId))?.use.signatureDigest === use.signatureDigest
                    && state.runtime.toolUses.get(runtimeToolUseKey(entry.identity, entry.result.callId))?.use.contextDigest === use.contextDigest)
                    .map(entry => entry.result.stableCode));
                if ([...priorCodes].some(code => countUnchangedFailures(state.runtime.toolUses, state.runtime.toolResults, identity, use.tool, use.signatureDigest, use.contextDigest, code) >= round.policySnapshot.unchangedFailureLimit)) {
                    limitCode = 'unchanged-failure-limit';
                    detail = `runtime unchanged-failure limit exhausted: ${use.tool}`;
                }
            }
            if (limitCode) {
                result = { allowed: false, code: limitCode, detail };
                const interruption = {
                    id: randomUUID(), identity, target: identity.target,
                    code: limitCode === 'tool-limit' ? 'tool-limit' : 'runtime-limit',
                    category: 'session-protocol', source: 'tool', confidence: 'verified', detail,
                    evidenceRefs: [`session:${identity.sessionId}:call:${use.callId}`],
                };
                return [
                    {
                        chainId: identity.target.chainId,
                        taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                        kind: 'runtime/attempt-ended',
                        payload: { identity, outcome: 'failure', failure: { code: limitCode, category: 'session-protocol', detail }, evidenceRefs: interruption.evidenceRefs },
                        author: 'system', at: Date.now(),
                    },
                    {
                        chainId: identity.target.chainId,
                        taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                        kind: 'runtime/interrupted', payload: { ...interruption }, author: 'system', at: Date.now(),
                    },
                ];
            }
            result = { allowed: true };
            return [{
                    chainId: identity.target.chainId,
                    taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                    kind: 'runtime/tool-used',
                    payload: { identity, ...use },
                    author: 'system',
                    at: Date.now(),
                }];
        });
        return result;
    }
    /** Persist dispatch and final outcomes separately; a late result remains attached to its original attempt. */
    async recordRuntimeToolResult(identityInput, callId, stage, outcome, suppliedCode, evidenceRefs = []) {
        const identity = validateRuntimeIdentity(identityInput);
        const useKey = runtimeToolUseKey(identity, callId);
        await this.emitBatch(state => {
            if (!state.runtime.toolUses.has(useKey))
                throw new Error('runtime tool result references an unknown callId');
            const dispatch = state.runtime.toolResults.get(JSON.stringify([useKey, 'dispatch']))?.result;
            const stableCode = suppliedCode?.trim() || (stage === 'final' && outcome === 'failure' && dispatch?.outcome === 'failure'
                ? dispatch.stableCode?.trim() || null : null);
            const resultKey = JSON.stringify([useKey, stage]);
            const existing = state.runtime.toolResults.get(resultKey);
            if (existing) {
                if (existing.result.outcome === outcome && existing.result.stableCode === stableCode
                    && JSON.stringify(existing.result.evidenceRefs) === JSON.stringify(evidenceRefs))
                    return null;
                throw new Error('runtime tool result conflicts with an earlier result for this callId');
            }
            if (stage === 'dispatch') {
                return [{
                        chainId: identity.target.chainId,
                        taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                        kind: 'runtime/tool-result',
                        payload: { identity, callId, stage, outcome, stableCode, evidenceRefs: [...evidenceRefs] },
                        author: 'system', at: Date.now(),
                    }];
            }
            if (!state.runtime.toolResults.has(JSON.stringify([useKey, 'dispatch']))) {
                throw new Error('runtime final tool result requires a dispatch result');
            }
            return [{
                    chainId: identity.target.chainId,
                    taskId: identity.target.kind === 'task' ? identity.target.taskId : null,
                    kind: 'runtime/tool-finalized',
                    payload: { identity, callId, finalResult: { outcome, stableCode }, evidenceRefs: [...evidenceRefs] },
                    author: 'system', at: Date.now(),
                }];
        });
    }
    /** Derive the exact finite-window scope a persisted limit interruption may grant. */
    runtimeQualityScopeForInterruption(targetInput, interruptionId) {
        const target = validateRuntimeTarget(targetInput);
        const state = this.snapshotSync();
        const interruption = state.runtime.interruptions.get(interruptionId);
        if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target))
            return [];
        return deriveRuntimeQualityScope(state, target, interruption);
    }
    /** Persist a verified blocker and settle its reserved/active runtime attempt atomically. */
    async blockRuntimeTask(identityInput, reason, category = 'permission-denied', blocker) {
        const identity = validateRuntimeIdentity(identityInput);
        if (identity.target.kind !== 'task')
            throw new Error('runtime blocker requires a task target');
        const target = identity.target;
        const why = reason.trim();
        if (!why)
            throw new Error('block reason required');
        let result;
        await this.emitBatch(state => {
            const task = state.tasks.get(target.taskId);
            const chain = state.chains.get(target.chainId);
            const key = runtimeAttemptKey(identity);
            const attempt = state.runtime.attempts.get(key);
            const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
            if (!chain || chain.executionContractVersion !== 2 || !state.runtime.adoptedChains.has(chain.id)) {
                throw new Error('runtime blocker requires an adopted V2 chain');
            }
            if (!task || task.chainId !== target.chainId || !can('block', 'system', task)) {
                throw new Error('runtime blocker task is unavailable');
            }
            if (task.status !== 'ready' && task.status !== 'running')
                throw new Error('runtime blocker requires a schedulable task');
            if (!attempt || (attempt.status !== 'reserved' && attempt.status !== 'active')
                || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
                throw new Error('runtime blocker attempt is stale');
            }
            if (blocker && (blocker.kind !== 'ocr-preflight-unavailable' || !isAbsolute(blocker.cwd)
                || task.assignee !== 'dt' || task.mode !== 'review-impl' || task.status !== 'ready'
                || attempt.status !== 'reserved' || category !== 'environment-unavailable')) {
                throw new Error('OCR preflight blocker requires a reserved DT attempt and an absolute probe directory');
            }
            if (category === 'environment-unavailable' && !blocker) {
                // A generic environment obstacle has no verified condition adapter, so
                // the blocked-disposition path cannot release it: a blocked card here
                // would have no route out. Environment obstacles are interruptions by
                // design (see dispositionOf), and an interrupted card continues on the
                // same card through the runtime continuation path.
                throw new Error('runtime blocker: an environment-unavailable obstacle without a verified condition must be recorded as an interruption');
            }
            result = task;
            return [
                {
                    chainId: chain.id,
                    taskId: task.id,
                    kind: 'runtime/attempt-ended',
                    payload: { identity, outcome: 'failure', failure: { code: 'real-blocker', category, detail: why,
                            ...(blocker ? { blocker: { ...blocker } } : {}) }, evidenceRefs: [] },
                    author: 'system',
                    at: Date.now(),
                },
                this.blockedEvent(task, why, 'system'),
            ];
        });
        const blocked = result && this.state.tasks.get(result.id);
        if (!blocked)
            throw new Error('runtime blocker was not committed');
        return structuredClone(blocked);
    }
    /** Persist attempt settlement and interruption together; a stale callback cannot change current status. */
    async interruptRuntime(identityInput, reason) {
        const target = validateRuntimeTarget(reason.target);
        const identity = identityInput === null ? null : validateRuntimeIdentity(identityInput);
        if ((identity === null) !== (reason.identity === null)
            || (identity && reason.identity && runtimeAttemptKey(identity) !== runtimeAttemptKey(reason.identity))
            || (identity && runtimeTargetKey(identity.target) !== runtimeTargetKey(target))) {
            throw new Error('runtime interruption identity mismatch');
        }
        await this.emitBatch(state => {
            if (!state.runtime.adoptedChains.has(target.chainId))
                throw new Error('runtime interruption requires an adopted V2 chain');
            const events = [];
            if (identity) {
                const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
                if (!attempt)
                    throw new Error('runtime interruption references an unknown attempt');
                if (reason.code === 'user-cancelled' && attempt.status === 'settled') {
                    const schedule = currentRuntimeRetry(state.runtime, target);
                    if (schedule?.roundId === identity.roundId && schedule.previousAttemptId === identity.attemptId && !schedule.cancelled) {
                        events.push({ chainId: target.chainId, taskId: target.kind === 'task' ? target.taskId : null,
                            kind: 'runtime/retry-cancelled', author: 'system', at: Date.now(),
                            payload: { target, roundId: identity.roundId, scheduledOrdinal: schedule.nextOrdinal, hostCauseRef: reason.id } });
                    }
                }
                if (attempt.status === 'reserved' || attempt.status === 'active') {
                    const outcome = reason.code === 'user-cancelled'
                        ? 'cancelled'
                        : reason.code === 'host-interrupted' || reason.code === 'activity-unknown'
                            ? 'unknown' : 'failure';
                    events.push({
                        chainId: target.chainId,
                        taskId: target.kind === 'task' ? target.taskId : null,
                        kind: 'runtime/attempt-ended',
                        payload: {
                            identity,
                            outcome,
                            failure: outcome === 'failure'
                                ? { code: reason.code, category: reason.category, detail: reason.detail }
                                : null,
                            evidenceRefs: [...reason.evidenceRefs],
                        },
                        author: 'system',
                        at: Date.now(),
                    });
                }
            }
            events.push({
                chainId: target.chainId,
                taskId: target.kind === 'task' ? target.taskId : null,
                kind: 'runtime/interrupted',
                payload: { ...reason, identity },
                author: 'system',
                at: Date.now(),
            });
            return events;
        });
    }
    /** Record the rework-budget exhaustion of one review lineage on the live V2 attempt.
     *  The lineage keeps its history; only the current attempt is interrupted so a trusted
     *  continuation can grant the next finite window. Selection and write share one
     *  serialized batch so a concurrent identity rebind cannot orphan the interruption. */
    async interruptReworkLimit(input) {
        const target = { kind: 'orchestration', chainId: input.chainId, phase: input.role };
        const targetKey = runtimeTargetKey(target);
        await this.emitBatch(state => {
            if (!state.runtime.adoptedChains.has(input.chainId))
                return null;
            const window = currentRuntimeReworkQualityWindow(state, input.chainId, input.role, input.reviewRootId);
            if (!window)
                throw new Error('rework-limit: exhausted rework window is unavailable under the active contract');
            if (runtimeReworkWindowUsage(state, window.id, input.reviewRootId) < window.limit) {
                throw new Error('rework-limit: rework window is not exhausted under the active contract');
            }
            const evidenceRefs = [`rework-root:${input.reviewRootId}`, `rework-role:${input.role}`, `quality-window:${window.id}`];
            const current = state.runtime.currentByTarget.get(targetKey);
            if (current?.interruptionId) {
                const prior = state.runtime.interruptions.get(current.interruptionId);
                if (prior?.code === 'rework-limit' && prior.category === 'real-quality-failure'
                    && prior.target.kind === 'orchestration'
                    && runtimeTargetKey(prior.target) === targetKey
                    && evidenceRefs.every(ref => prior.evidenceRefs.includes(ref)))
                    return null;
                throw new Error('rework-limit: the current V2 orchestration attempt already has a different interruption');
            }
            const attempt = current?.attemptId
                ? [...state.runtime.attempts.values()].find(candidate => candidate.identity.attemptId === current.attemptId
                    && candidate.identity.roundId === current.roundId
                    && runtimeTargetKey(candidate.identity.target) === targetKey)
                : undefined;
            const identity = attempt?.identity;
            if (identity && (attempt?.status === 'active' || attempt?.status === 'reserved')) {
                const at = Date.now();
                return [
                    {
                        chainId: input.chainId, taskId: null, kind: 'runtime/attempt-ended',
                        payload: {
                            identity, outcome: 'failure',
                            failure: { code: 'rework-limit', category: 'real-quality-failure', detail: input.detail },
                            evidenceRefs,
                        },
                        author: 'system', at,
                    },
                    {
                        chainId: input.chainId, taskId: null, kind: 'runtime/interrupted',
                        payload: {
                            id: randomUUID(), identity, target, code: 'rework-limit', category: 'real-quality-failure',
                            source: 'gate', confidence: 'verified', detail: input.detail, evidenceRefs,
                        },
                        author: 'system', at,
                    },
                ];
            }
            if (identity && attempt?.status === 'settled') {
                return [{
                        chainId: input.chainId, taskId: null, kind: 'runtime/interrupted',
                        payload: {
                            id: randomUUID(), identity, target, code: 'rework-limit', category: 'real-quality-failure',
                            source: 'gate', confidence: 'verified', detail: input.detail, evidenceRefs,
                        },
                        author: 'system', at: Date.now(),
                    }];
            }
            // After a trusted rework-window continuation, V can create the next rework
            // cycle directly without starting a fresh model turn in the resumed round.
            // A second exhaustion is still a real gate on that resumed round, so record
            // it without fabricating an attempt; continuation re-verifies Host quiescence.
            const currentRound = current ? state.runtime.rounds.get(current.roundId) : undefined;
            const roundHasAttempt = current
                ? [...state.runtime.attempts.values()].some(value => runtimeTargetKey(value.identity.target) === targetKey
                    && value.identity.roundId === current.roundId)
                : true;
            const roundHasLaunch = current
                ? [...state.runtime.launches.values()].some(value => runtimeTargetKey(value.identity.target) === targetKey
                    && value.identity.roundId === current.roundId)
                : true;
            const openedByTrustedContinue = current
                ? [...state.runtime.continueReceipts.values()].some(receipt => receipt.roundId === current.roundId && runtimeTargetKey(receipt.target) === targetKey
                    && receipt.quiescence !== undefined)
                : false;
            if (current && current.attemptId === null && currentRound
                && !roundHasAttempt && !roundHasLaunch && openedByTrustedContinue) {
                return [{
                        chainId: input.chainId, taskId: null, kind: 'runtime/interrupted',
                        payload: {
                            id: randomUUID(), identity: null, target, code: 'rework-limit', category: 'real-quality-failure',
                            source: 'gate', confidence: 'verified', detail: input.detail, evidenceRefs,
                        },
                        author: 'system', at: Date.now(),
                    }];
            }
            throw new Error('rework-limit: the active V2 orchestration attempt is unavailable; refusing to claim a terminal review disposition');
        });
    }
    /** Commit a new recovery round only when a service-side control adapter proves its authority. */
    async continueRuntime(input, authority) {
        if (!this.runtimeControlVerifier?.(authority)) {
            return { ok: false, code: 'permission-denied', detail: 'runtime control authority was not verified' };
        }
        let target;
        try {
            target = validateRuntimeTarget(input.target);
        }
        catch (error) {
            return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
        }
        if (!input.requestId.trim() || !input.expectedInterruptionId.trim()
            || authority.action !== 'continue-runtime'
            || authority.controlId.trim().length === 0
            || runtimeTargetKey(authority.target) !== runtimeTargetKey(target)
            || authority.expectedInterruptionId !== input.expectedInterruptionId
            || !Array.isArray(authority.qualityScope)
            || authority.qualityScope.some(value => typeof value !== 'string' || value.trim().length === 0)) {
            return { ok: false, code: 'permission-denied', detail: 'runtime control does not match the requested target or action' };
        }
        const note = typeof input.continuationNote === 'string' && input.continuationNote.trim().length > 0
            ? input.continuationNote : undefined;
        let result = { ok: false, code: 'unavailable', detail: 'runtime continuation was not committed' };
        const roundId = randomUUID();
        await this.emitBatch((state) => {
            const chain = state.chains.get(target.chainId);
            if (!chain) {
                result = { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
                return null;
            }
            if (!state.runtime.adoptedChains.has(target.chainId)) {
                result = { ok: false, code: 'historical-target', detail: 'historical chains are read-only under the V2 runtime protocol' };
                return null;
            }
            if ((authority.origin === 'board' || authority.origin === 'main-user')
                && authority.ownerSessionId !== chain.ownerSessionId) {
                result = { ok: false, code: 'permission-denied', detail: 'control session is not the chain owner' };
                return null;
            }
            if ((authority.origin === 'role-user' || authority.origin === 'role-command') && target.kind !== 'task') {
                result = { ok: false, code: 'permission-denied', detail: 'card-local control is task-scoped only' };
                return null;
            }
            if ((authority.origin === 'role-user' || authority.origin === 'role-command') && target.kind === 'task') {
                const task = state.tasks.get(target.taskId);
                if (!task || (task.sessionId !== authority.ownerSessionId && task.resumeSessionId !== authority.ownerSessionId)) {
                    result = { ok: false, code: 'permission-denied', detail: 'card-local control session is not bound to the task' };
                    return null;
                }
            }
            if (authority.origin === 'role-command'
                && (typeof authority.commandId !== 'string' || !authority.commandId.trim())) {
                result = { ok: false, code: 'permission-denied', detail: 'role command continuation requires its host command id' };
                return null;
            }
            if (authority.origin === 'board' && authority.messageId !== input.requestId) {
                result = { ok: false, code: 'permission-denied', detail: 'board control requestId does not match its control message' };
                return null;
            }
            if ((authority.origin === 'main-user' || authority.origin === 'role-user')
                && (!authority.messageId || !authority.rpcId)) {
                result = { ok: false, code: 'permission-denied', detail: 'message control requires verified host message and rpc ids' };
                return null;
            }
            if (chain.status === 'blocked') {
                result = { ok: false, code: 'real-blocker', detail: 'the chain is blocked and requires its formal human disposition' };
                return null;
            }
            if (chain.status !== 'executing') {
                result = { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; runtime continuation is unavailable` };
                return null;
            }
            if (target.kind === 'orchestration' && !runtimeOrchestrationTargetIsCurrent(state, target)) {
                result = { ok: false, code: 'stale-interruption', detail: 'the requested orchestration stage is no longer current' };
                return null;
            }
            const request = state.runtime.continueReceipts.get(input.requestId);
            if (request) {
                if (runtimeTargetKey(request.target) !== runtimeTargetKey(target)
                    || request.expectedInterruptionId !== input.expectedInterruptionId
                    || request.controlRef !== authority.controlId
                    || (request.continuationNote ?? '') !== (note ?? '')) {
                    result = { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different continuation' };
                    return null;
                }
                if (request.roundId) {
                    result = { ok: true, roundId: request.roundId, delivery: 'already-active' };
                    return null;
                }
            }
            const targetKey = runtimeTargetKey(target);
            const current = state.runtime.currentByTarget.get(targetKey);
            if (target.kind === 'task') {
                const task = state.tasks.get(target.taskId);
                if (!task || task.chainId !== target.chainId) {
                    result = { ok: false, code: 'unavailable', detail: 'runtime task is unavailable' };
                    return null;
                }
                if (task.status === 'done' || task.status === 'archived') {
                    result = { ok: false, code: 'terminal-target', detail: `task is ${task.status}` };
                    return null;
                }
                if (task.status === 'blocked') {
                    result = { ok: false, code: 'real-blocker', detail: 'blocked tasks require a formal human disposition' };
                    return null;
                }
            }
            if (current?.roundId && current.interruptionId === null) {
                const activeContinue = [...state.runtime.continueReceipts.values()].find(receipt => runtimeTargetKey(receipt.target) === targetKey
                    && receipt.expectedInterruptionId === input.expectedInterruptionId
                    && receipt.roundId === current.roundId);
                if (activeContinue) {
                    result = { ok: false, code: 'stale-interruption', detail: 'this interruption already has an active continuation round' };
                    return null;
                }
            }
            if (!current || current.interruptionId !== input.expectedInterruptionId) {
                result = { ok: false, code: 'stale-interruption', detail: 'the requested interruption is no longer current' };
                return null;
            }
            const interruption = state.runtime.interruptions.get(input.expectedInterruptionId);
            if (!interruption || runtimeTargetKey(interruption.target) !== targetKey) {
                result = { ok: false, code: 'stale-interruption', detail: 'the persisted interruption does not match the requested target' };
                return null;
            }
            const limitGate = interruption.code === 'green-limit' || interruption.code === 'rework-limit'
                ? runtimeLimitGateState(state, target, interruption) : null;
            if (limitGate?.status === 'invalid') {
                result = { ok: false, code: 'stale-interruption', detail: 'the persisted quality limit has no valid finite-window continuation under the active contract' };
                return null;
            }
            const expectedQualityScope = limitGate
                ? limitGate.scope
                : this.runtimeQualityScopeForInterruption(target, input.expectedInterruptionId);
            const requestedQualityScope = [...authority.qualityScope].sort();
            if (JSON.stringify(expectedQualityScope) !== JSON.stringify(requestedQualityScope)
                || (requestedQualityScope.length > 0 && authority.origin !== 'board' && authority.origin !== 'main-user'
                    && authority.origin !== 'role-user' && authority.origin !== 'role-command')) {
                result = { ok: false, code: 'permission-denied', detail: 'quality continuation scope does not match the persisted exhausted GREEN obligations' };
                return null;
            }
            const quiescenceIssue = runtimeContinuationQuiescenceIssue(state, target, interruption, authority.quiescence);
            if (quiescenceIssue) {
                result = { ok: false, code: 'activity-unknown', detail: quiescenceIssue };
                return null;
            }
            if (target.kind === 'task') {
                const task = state.tasks.get(target.taskId);
                if (task.status !== 'interrupted') {
                    result = { ok: false, code: 'stale-interruption', detail: `task is ${task.status}, not interrupted` };
                    return null;
                }
            }
            const policySnapshot = state.runtime.adoptedChains.get(target.chainId);
            const sourceKind = authority.origin;
            const taskId = target.kind === 'task' ? target.taskId : null;
            const events = [{
                    chainId: target.chainId,
                    taskId,
                    kind: 'runtime/continue-requested',
                    payload: {
                        requestId: input.requestId,
                        target,
                        expectedInterruptionId: input.expectedInterruptionId,
                        controlRef: authority.controlId,
                        sourceKind,
                        qualityScope: [...authority.qualityScope],
                        quiescence: authority.quiescence,
                        ...(note === undefined ? {} : { continuationNote: note }),
                    },
                    author: 'system',
                    at: Date.now(),
                }, {
                    chainId: target.chainId,
                    taskId,
                    kind: 'runtime/round-opened',
                    payload: {
                        target,
                        roundId,
                        previousRoundId: current.roundId,
                        cause: 'continue',
                        controlRef: authority.controlId,
                        policySnapshot: copyRuntimePolicy(policySnapshot),
                    },
                    author: 'system',
                    at: Date.now(),
                }];
            if (requestedQualityScope.length > 0) {
                const contracts = state.contracts;
                const approved = activeRuntimeQualityContract(state, target.chainId);
                if (!contracts || !approved) {
                    result = { ok: false, code: 'unavailable', detail: 'the current approved contract is unavailable for a quality window' };
                    return null;
                }
                const { plan, policyRefKey, planRefKey } = approved;
                if (interruption.code === 'rework-limit') {
                    const rootRef = requestedQualityScope.find(ref => ref.startsWith('rework-root:'));
                    const roleRef = requestedQualityScope.find(ref => ref.startsWith('rework-role:'));
                    const reviewRootId = rootRef?.slice('rework-root:'.length);
                    const role = roleRef?.slice('rework-role:'.length);
                    const reworkTask = target.kind === 'task' ? state.tasks.get(target.taskId) : undefined;
                    const limit = role === 'pt' || role === 'dt' ? policySnapshot.maxReworksPerRole[role] : undefined;
                    const currentWindow = role === 'pt' || role === 'dt'
                        ? currentRuntimeReworkQualityWindow(state, target.chainId, role, reviewRootId ?? '') : undefined;
                    const used = currentWindow
                        ? runtimeReworkWindowUsage(state, currentWindow.id, reviewRootId) : 0;
                    const scopeMatchesTarget = role === 'pt' || role === 'dt'
                        ? target.kind === 'orchestration'
                            ? target.phase === role
                            : !!reworkTask && reworkTask.assignee === role
                                && reworkTask.mode === (role === 'pt' ? 'review-plan' : 'review-impl')
                        : false;
                    if (requestedQualityScope.length !== 2 || !reviewRootId || !scopeMatchesTarget
                        || !Number.isSafeInteger(limit) || limit <= 0
                        || !currentWindow || used < currentWindow.limit) {
                        result = { ok: false, code: 'stale-interruption', detail: 'the rework window is no longer exhausted under the current contract' };
                        return null;
                    }
                    const id = `rework-extension:${canonicalDigest([authority.controlId, target.chainId, planRefKey, role, reviewRootId])}`;
                    if (state.runtime.qualityWindows.has(id))
                        throw new Error('rework extension id already exists without a matching continuation receipt');
                    const startingSeq = (state.events.at(-1)?.seq ?? -1) + events.length + 1;
                    const window = {
                        id, chainId: target.chainId, scope: { kind: 'rework', role, reviewRootId },
                        grantRef: authority.controlId, policyRef: policyRefKey, planRef: planRefKey,
                        limit: limit, startingSeq, createdByControlId: authority.controlId,
                    };
                    events.push({
                        chainId: target.chainId, taskId, kind: 'runtime/quality-extension-granted',
                        payload: { window, controlRef: authority.controlId, expectedContractRefs: [policyRefKey, planRefKey] },
                        author: 'system', at: Date.now(),
                    });
                }
                else if (interruption.code === 'green-limit') {
                    const allowedObligations = new Set(plan.body.items.filter(item => item.method === 'automated')
                        .flatMap(item => item.obligationIds));
                    for (const obligationId of requestedQualityScope) {
                        if (!allowedObligations.has(obligationId)) {
                            result = { ok: false, code: 'permission-denied', detail: `obligation ${obligationId} is not in the current automated GREEN plan` };
                            return null;
                        }
                        const limit = contracts.budgetLimits.get(`${target.chainId}:${obligationId}`);
                        const currentWindow = currentRuntimeGreenQualityWindow(state, target.chainId, obligationId);
                        if (!Number.isSafeInteger(limit) || limit <= 0
                            || !currentWindow || currentWindow.limit !== limit
                            || countRuntimeGreenWindowFailures(state, currentWindow) < currentWindow.limit) {
                            result = { ok: false, code: 'stale-interruption', detail: `GREEN obligation ${obligationId} is no longer exhausted under the current contract` };
                            return null;
                        }
                        const id = `quality-extension:${canonicalDigest([authority.controlId, target.chainId, planRefKey, obligationId])}`;
                        if (state.runtime.qualityWindows.has(id))
                            throw new Error('quality extension id already exists without a matching continuation receipt');
                        const startingSeq = (state.events.at(-1)?.seq ?? -1) + events.length + 1;
                        const window = {
                            id, chainId: target.chainId, scope: { kind: 'green', obligationId },
                            grantRef: authority.controlId, policyRef: policyRefKey, planRef: planRefKey,
                            limit: limit, startingSeq, createdByControlId: authority.controlId,
                        };
                        events.push({
                            chainId: target.chainId, taskId, kind: 'runtime/quality-extension-granted',
                            payload: { window, controlRef: authority.controlId, expectedContractRefs: [policyRefKey, planRefKey] },
                            author: 'system', at: Date.now(),
                        });
                    }
                }
                else {
                    result = { ok: false, code: 'stale-interruption', detail: 'this interruption has no quality-window extension path' };
                    return null;
                }
            }
            result = { ok: true, roundId, delivery: 'dispatch' };
            return events;
        });
        return result;
    }
    /** Record a v2 role session only after the host creation and persistence flush succeed. */
    async recordSessionCreated(taskId, sessionId, actor, runtimeIdentityInput) {
        const runtimeIdentity = runtimeIdentityInput ? validateRuntimeIdentity(runtimeIdentityInput) : undefined;
        await this.emitBatch(state => {
            const task = state.tasks.get(taskId);
            const chain = task ? state.chains.get(task.chainId) : undefined;
            if (actor !== 'system' || !task || chain?.executionContractVersion !== 2
                || sessionId !== task.sessionId || task.resumeSessionId !== null) {
                throw new Error(runtimeIdentity ? 'invalid v2 runtime session creation receipt' : 'invalid v2 session creation receipt');
            }
            if (runtimeIdentity) {
                const target = runtimeIdentity.target;
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
                const attempt = state.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                const adopted = state.runtime.adoptedChains.get(task.chainId);
                const anchorRequired = adopted?.deliveryAnchorVersion === 1 && task.assignee === 'd' && task.mode === 'execute';
                const anchorIssue = anchorRequired ? deliveryAnchorSetIssue({
                    anchors: deliveryAnchorsForTask(state.runtime, taskId),
                    chainId: task.chainId, taskId,
                    approvedRepoDirs: resolveApprovedRepoBindings(state, task.chainId).map(binding => binding.repoDir),
                    target, sessionId: runtimeIdentity.sessionId,
                }) : null;
                if (target.kind !== 'task' || target.chainId !== task.chainId || target.taskId !== taskId
                    || runtimeIdentity.sessionId !== sessionId || current?.roundId !== runtimeIdentity.roundId
                    || current.attemptId !== runtimeIdentity.attemptId || attempt?.status !== 'reserved'
                    || task.status !== 'ready'
                    || (anchorRequired && anchorIssue !== null)) {
                    throw new Error('invalid v2 runtime session creation receipt'
                        + (anchorIssue?.code === 'anchor-missing-for-repo' ? `: ${anchorIssue.message}` : ''));
                }
            }
            else if (task.status !== 'running') {
                throw new Error('invalid v2 session creation receipt');
            }
            if (state.events.some((event) => event.taskId === taskId && event.kind === 'task/session-created'
                && isPlainRecord(event.payload) && event.payload['sessionId'] === sessionId)) {
                throw new Error('duplicate v2 session creation receipt');
            }
            return [{
                    chainId: task.chainId,
                    taskId,
                    kind: 'task/session-created',
                    payload: { sessionId, ...(runtimeIdentity ? { runtimeIdentity } : {}) },
                    author: actor,
                    at: Date.now(),
                }];
        });
    }
    /**
     * Confirmed rotation of a task to a fresh session incarnation.
     *
     * Human confirmation is the default. Automatic recovery may rotate only
     * through an explicit auto request after proving the old incarnation is gone.
     * The card identity, parents, phase receipt and delivery relations are
     * untouched: only the session binding advances to the next deterministic
     * incarnation. Old receipts and the old session id stay in the event log.
     */
    async rotateTaskSession(taskId, reasonInput, requestIdInput, actor) {
        const why = reasonInput.trim();
        if (!why)
            throw new Error('session rotation reason required');
        const requestId = requestIdInput.trim();
        if (!requestId)
            throw new Error('session rotation requestId required');
        if (actor !== 'human' && actor !== 'system') {
            throw new Error('permission denied: only a human or automatic recovery may rotate a task session');
        }
        if (actor === 'system' && (!requestId.startsWith('auto:') || !why.startsWith('auto-recovery:'))) {
            throw new Error('permission denied: system session rotation requires an automatic recovery request');
        }
        let result;
        await this.emitBatch(state => {
            const priorRotation = state.events.find(event => event.kind === 'task/session-rotated'
                && isPlainRecord(event.payload) && event.payload['requestId'] === requestId);
            if (priorRotation) {
                if (priorRotation.taskId !== taskId)
                    throw new Error('session rotation requestId is already bound to another task');
                result = state.tasks.get(taskId);
                return null;
            }
            const task = state.tasks.get(taskId);
            const chain = task ? state.chains.get(task.chainId) : undefined;
            if (!task || !chain || chain.executionContractVersion !== 2 || !state.runtime.adoptedChains.has(chain.id)) {
                throw new Error('session rotation requires an adopted V2 task');
            }
            if (task.resumeSessionId !== null)
                throw new Error('session rotation requires a task-owned session');
            if (task.status === 'done' || task.status === 'archived' || task.status === 'running') {
                throw new Error(`session rotation requires a stopped task, got: ${task.status}`);
            }
            const target = { kind: 'task', chainId: task.chainId, taskId: task.id };
            const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
            if (actor === 'system') {
                const interruption = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
                if (!interruption || interruption.code !== 'activity-unknown'
                    || interruption.category !== 'session-protocol'
                    || !interruption.detail.startsWith('session-missing:')
                    || !interruption.identity || interruption.identity.sessionId !== task.sessionId) {
                    throw new Error('system session rotation requires a session-missing interruption');
                }
            }
            const attempt = current?.attemptId
                ? [...state.runtime.attempts.values()].find(value => value.identity.attemptId === current.attemptId
                    && value.identity.roundId === current.roundId
                    && runtimeTargetKey(value.identity.target) === runtimeTargetKey(target))
                : undefined;
            if (current?.attemptId && (!attempt || attempt.status !== 'settled')) {
                throw new Error('session rotation requires the previous runtime attempt to be settled');
            }
            const toSessionId = nextRotatedSessionId(task);
            result = { ...task, sessionId: toSessionId, sessionRotations: (task.sessionRotations ?? 0) + 1 };
            return [{
                    chainId: task.chainId, taskId: task.id, kind: 'task/session-rotated',
                    payload: { fromSessionId: task.sessionId, toSessionId, reason: why, requestId },
                    author: actor, at: Date.now(),
                }];
        });
        if (!result)
            throw new Error('session rotation was not committed');
        return structuredClone(result);
    }
    async completeTask(taskId, handoff, actor, opts = {}) {
        if (this.completingTasks.has(taskId))
            throw new Error('task completion already in progress: ' + taskId);
        this.completingTasks.add(taskId);
        try {
            return await this.completeTaskOnce(taskId, handoff, actor, opts);
        }
        finally {
            this.completingTasks.delete(taskId);
        }
    }
    /**
     * Read-only completion preflight shared by the descriptor, dry-run and the
     * formal tool entry.
     *
     * It deliberately runs every layer instead of returning at the first error:
     * an open metadata object plus serial validation was the deadlock that made a
     * role spend its whole budget rediscovering one missing field at a time.
     * This method never advances task state; recording the rejection is audit
     * only and happens solely when the caller asks for it.
     */
    async preflightCompletion(taskId, handoff, actor, opts = {}) {
        const task = this.state.tasks.get(taskId);
        if (!task)
            throw new Error('unknown task: ' + taskId);
        if (!can('complete', actor, task, opts))
            throw new Error('permission denied');
        this.assertWritableChain(task.chainId);
        const restored = this.restoreTransportTypes(task, handoff);
        const replayed = replayTerminalCompletion(this.state, task, restored.handoff);
        if (replayed) {
            return {
                taskId: task.id, role: task.assignee, mode: task.mode, ok: true, errors: [],
                readiness: 'completed', checked: ['task-binding', 'terminal-receipt'],
                pendingChecks: [],
            };
        }
        const chain = this.state.chains.get(task.chainId);
        if (!chain)
            throw new Error('unknown chain: ' + task.chainId);
        // 传输层类型还原（2026-11-26 P 卡事故）：宿主会把数字与空数组字符串化，
        // 13 条预检错误里 11 条来自同一个传输事实。还原只按 schema 已声明的类型，
        // 不猜、不补值；还原记录作为可审计事实返回。
        const effectiveHandoff = restored.handoff;
        const metadata = effectiveHandoff.metadata ?? {};
        const errors = [];
        const reviewTargetError = this.reviewAttemptTargetError(task, effectiveHandoff);
        if (reviewTargetError) {
            errors.push({
                layer: 'descriptor', path: 'metadata.review_evidence.target',
                expected: 'the current review attempt target', actual: reviewTargetError,
                fix: 'Restart the review against the current target before completing.', owner: 'system',
            });
        }
        const deliveryLayer = 'delivery-keys';
        if (!effectiveHandoff.summary.trim()) {
            errors.push({
                layer: deliveryLayer, path: 'handoff.summary', expected: 'a non-empty completion summary',
                actual: 'empty', fix: 'Add summary to kanban_complete.', owner: task.assignee,
            });
        }
        const missing = missingDeliveryKeys(task.assignee, task.mode, effectiveHandoff, this.getKbUrlBase?.() ?? undefined);
        for (const entry of missing) {
            // entry 可能带括号说明；字段名与说明必须分开，否则会拼出不存在的字段路径。
            const key = deliveryFieldName(entry);
            if (task.assignee === 'w' && task.mode === 'kb' && chain.executionContractVersion === 2
                && ['publication', 'page_path', 'kb_url'].includes(key) && !this.state.contracts?.publications.has(task.id))
                continue;
            const detail = entry === key ? undefined : entry.slice(key.length).trim();
            const actual = metadata[key];
            errors.push({
                layer: deliveryLayer, path: `metadata.${key}`, expected: 'a required non-empty delivery value',
                actual: detail ? `${describePreflightValue(actual)} (${detail})` : describePreflightValue(actual),
                fix: `Add metadata.${key} at the top level of the completion metadata and retry.`,
                owner: task.assignee,
            });
        }
        if (task.assignee === 'p' && task.mode === 'openspec') {
            // `missingChecklistContractKeys` 返回的是**错误消息**，不是字段名。曾把它当 key
            // 拼路径，产出 `metadata.[checklist-contract] checklistContractVersion must be 1`
            // 这种不存在的字段，模型照着补永远补不上（2026-11-26 P 卡，唯一一次正式提交即
            // 卡死于此）。缺失只报缺失这一个事实，具体字段错误交给下面的校验器。
            const contractValue = metadata['checklist_contract'];
            if (contractValue === undefined) {
                errors.push({
                    layer: 'checklist-contract', path: 'metadata.checklist_contract',
                    expected: 'a checklist-v1 contract with absolute, safe artifactsPath and tasksPath',
                    actual: 'missing',
                    fix: 'Add metadata.checklist_contract using the checklist_contract skeleton in kanban_completion_descriptor.',
                    owner: 'p',
                });
            }
            else {
                const validated = validateOpenSpecChecklistContractV1(contractValue);
                if (!validated.ok) {
                    for (const error of validated.errors) {
                        errors.push({
                            layer: 'checklist-contract', path: 'metadata.checklist_contract',
                            expected: 'a checklist-v1 contract with absolute, safe artifactsPath and tasksPath',
                            actual: error,
                            fix: 'Correct metadata.checklist_contract using the descriptor skeleton.',
                            owner: 'p',
                        });
                    }
                }
            }
        }
        let checklistDigest;
        if (this.checklistLifecycleHook) {
            let verdict;
            try {
                verdict = await this.checklistLifecycleHook(task, effectiveHandoff, this.state);
                if (verdict && !verdict.ok)
                    checklistDigest = verdict.contentDigest;
            }
            catch (error) {
                verdict = { ok: false, reason: 'checklist lifecycle hook error: ' + String(error) };
            }
            if (verdict && !verdict.ok) {
                const systemFault = verdict.reason.startsWith('checklist lifecycle hook error:');
                const reviewRef = reviewCitationFailure.test(verdict.reason);
                const correction = systemFault ? 'Report the checklist reader failure and wait for the service to recover.'
                    : reviewRef ? reviewRefGuide
                        : task.assignee === 'd' && verdict.reason.startsWith('checklist-incomplete:')
                            ? completionAction('checklist-incomplete', verdict.reason.slice('checklist-incomplete:'.length).split(','))
                            : task.assignee !== 'p' ? 'Report the checklist mismatch to its owner; do not change the reviewed source.'
                                : /target-coverage-missing/.test(verdict.reason)
                                    ? 'Name every execution_plan target in a tasks.md section heading or in a dsh-task item body, then retry.'
                                    : 'Correct the checklist file or contract named in actual, then retry.';
                errors.push({
                    layer: 'checklist-lifecycle', path: reviewRef ? reviewCitationPath : 'checklist.tasks',
                    expected: reviewRef ? 'a logical ID from the approved checklist' : 'a valid tasks.md whose dsh-task items cover the declared targets',
                    actual: verdict.reason,
                    fix: correction,
                    owner: systemFault ? 'system' : task.assignee,
                });
            }
        }
        if (chain.executionContractVersion === 2 && task.assignee !== 'v') {
            try {
                if (task.assignee === 'p' && task.mode === 'openspec') {
                    const active = this.state.contracts?.active.get(task.chainId);
                    const policy = active ? this.state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
                    if (!active || !policy) {
                        errors.push({
                            layer: 'descriptor', path: 'contract.activePolicy', expected: 'the approved active policy',
                            actual: 'unavailable', fix: 'Repair the chain contract before completing P.', owner: 'system',
                        });
                    }
                    else {
                        const descriptorErrors = validatePDeliveryAgainstDescriptor(metadata, {
                            phase: 'p',
                            items: [],
                            featurePushRequired: policy.body.featurePushRequired,
                            currentPolicy: {
                                ref: active.policyRef,
                                approvedGapIds: policy.body.gaps.map(gap => gap.id),
                            },
                        });
                        errors.push(...descriptorErrors.map(raw => descriptorIssue('p', metadata, raw)));
                        const activePlan = active.planRef
                            ? this.state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`)
                            : null;
                        const proposal = active.planRef
                            ? this.state.contracts?.planProposals.get(`${active.planRef.id}:${active.planRef.revision}`)
                            : null;
                        const priorProposalRequiresPt = [...(this.state.contracts?.planProposals.values() ?? [])]
                            .some(value => value.chainId === task.chainId && value.producerTaskId !== task.id);
                        const hasPtCard = [...this.state.tasks.values()].some(candidate => candidate.chainId === task.chainId
                            && candidate.assignee === 'pt' && candidate.mode === 'review-plan');
                        const proposalDecision = evaluatePPlanProposal({
                            taskId: task.id,
                            policy,
                            policyRef: active.policyRef,
                            facts: {
                                policyRef: active.policyRef,
                                activePlanRef: active.planRef ?? null,
                                activePlanBody: activePlan?.body ?? null,
                                activePlanProducerTaskId: proposal?.producerTaskId ?? null,
                                priorProposalRequiresPt,
                                reworkRequiresPt: Boolean(task.reworkReviewTaskId),
                                hasPtCard,
                            },
                            metadata,
                        });
                        if (!proposalDecision.ok) {
                            for (const issue of proposalDecision.issues) {
                                errors.push(descriptorIssue('p', metadata, issue.message));
                            }
                        }
                    }
                }
                else if (task.assignee === 'd') {
                    const context = resolveDeliveryContractContext(this.state, task);
                    if (!context) {
                        errors.push({
                            layer: 'descriptor', path: 'contract.currentPlan', expected: 'the adopted current plan',
                            actual: 'unavailable', fix: 'Repair the active plan binding before completing D.', owner: 'system',
                        });
                    }
                    else {
                        // package_assessment is a system-generated soft view; the receiver
                        // excludes it from the hard descriptor just like the completion path.
                        const descriptorMetadata = { ...metadata };
                        delete descriptorMetadata['package_assessment'];
                        errors.push(...validateV2RoleDelivery('d', descriptorMetadata, context)
                            .map(raw => descriptorIssue('d', metadata, raw)));
                    }
                }
                else if (task.assignee === 'pt' || task.assignee === 'dt') {
                    const context = this.reviewContext(task, this.state);
                    if (!context) {
                        errors.push({
                            layer: 'descriptor', path: 'contract.currentReviewTarget', expected: 'the exact current review target',
                            actual: 'unavailable', fix: 'Repair the current review target before completing this review.', owner: 'system',
                        });
                    }
                    else {
                        if (task.assignee === 'dt' && !opts.recordRejection && !errors.length) {
                            const issue = await this.verifyReviewInputs(task);
                            if (issue)
                                errors.push({
                                    layer: 'descriptor', path: 'contract.currentReviewTarget',
                                    expected: 'the current verified delivery inputs', actual: issue.code,
                                    fix: issue.nextAction, owner: issue.kind === 'correctable' ? task.assignee : 'system',
                                });
                        }
                        const pending = pendingReviewIssue(task.assignee, metadata['review_evidence']);
                        if (pending)
                            errors.push(pending);
                        errors.push(...validateV2RoleDelivery(task.assignee, metadata, context)
                            .map(raw => descriptorIssue(task.assignee, metadata, raw)));
                        if (isPlainRecord(metadata['review_evidence'])) {
                            const refs = checkReviewReferenceIndex({ task, state: this.state, handoff: effectiveHandoff, context });
                            if (!refs.ok) {
                                for (const detail of refs.paths) {
                                    const field = detail.match(/^review[.](evidenceRefs|issues|gaps)/)?.[1];
                                    errors.push({
                                        layer: 'descriptor', path: 'metadata.review_evidence' + (field ? '.' + field : ''),
                                        expected: 'references in the current review index', actual: refs.code + ': ' + detail,
                                        fix: refs.code === 'invalid-review-references' ? reviewRefGuide : refs.nextAction,
                                        owner: refs.kind === 'correctable' || refs.code === 'command-review-evidence-missing' ? task.assignee : 'system',
                                    });
                                }
                            }
                        }
                    }
                }
                else if (task.assignee === 'w' && task.mode === 'kb') {
                    const phase = wPublicationPhase(this.state, task) === 'w3' ? 'w3' : 'w2';
                    const publication = this.state.contracts?.publications.get(task.id) ?? null;
                    if (!publication) {
                        errors.push({ layer: 'descriptor', path: 'contract.publication', expected: 'a recorded ' + phase + ' receipt',
                            actual: 'missing', owner: 'w',
                            fix: 'Follow kanban_completion_descriptor.systemFacts.publicationAction first. After publication, submit metadata {} without copying the receipt.' });
                    }
                    else {
                        errors.push(...validatePublicationDeliveryAgainstDescriptor(phase, metadata, publication, task.id)
                            .map(raw => descriptorIssue('w', metadata, raw)));
                    }
                }
            }
            catch (error) {
                errors.push({
                    layer: 'descriptor', path: 'contract.descriptor', expected: 'a resolvable role completion descriptor',
                    actual: String(error instanceof Error ? error.message : error),
                    fix: 'Repair the contract binding named in actual; do not guess fields around a missing descriptor.',
                    owner: 'system',
                });
            }
        }
        // 同一字段可能被多个校验层各报一次（例如 cwd 同时被 descriptor schema 与
        // plan 校验器拒绝）。同一个 layer+path 只保留第一条，避免同一事实重复刷屏。
        const deduped = [];
        const seen = new Set();
        for (const issue of errors) {
            const key = issue.layer + '\u0000' + issue.path;
            if (seen.has(key))
                continue;
            seen.add(key);
            deduped.push(issue);
        }
        // An open metadata object can produce one issue per unknown key. Keep the
        // structured contract readable: cap the list and say how many were dropped.
        const MAX_PREFLIGHT_ERRORS = 50;
        const bounded = deduped.length > MAX_PREFLIGHT_ERRORS ? deduped.slice(0, MAX_PREFLIGHT_ERRORS) : deduped;
        if (deduped.length > MAX_PREFLIGHT_ERRORS) {
            bounded.push({
                layer: 'descriptor', path: 'metadata',
                expected: 'metadata that matches the current role completion descriptor',
                actual: `${deduped.length - MAX_PREFLIGHT_ERRORS} further field errors omitted`,
                fix: 'Read kanban_completion_descriptor, replace the metadata with its skeleton, then run kanban_complete dryRun.',
                owner: task.assignee,
            });
        }
        const gaps = deduped.filter(issue => issue.layer === 'checklist-lifecycle' && issue.actual.startsWith('checklist-incomplete:'))
            .flatMap(issue => issue.actual.slice('checklist-incomplete:'.length).split(','));
        const activeContract = this.state.contracts?.active.get(task.chainId);
        const observedFingerprint = activeContract && checklistDigest
            ? failureFingerprint(task.id, 'checklist-incomplete', { activeContract, checklistDigest }, gaps) : null;
        const result = {
            ...(observedFingerprint ? { observedFingerprint } : {}),
            taskId: task.id, role: task.assignee, mode: task.mode, ok: deduped.length === 0, errors: bounded,
            readiness: deduped.length ? 'not-ready' : 'requires-execution',
            checked: ['task-binding', 'summary', 'delivery-keys'],
            pendingChecks: ['current-state', 'authoritative-gate',
                ...(task.assignee === 'w' ? ['publication-readback', 'source-freshness'] : []),
                ...(['d', 'dt'].includes(task.assignee) ? ['delivery-head', 'evidence-freshness'] : [])],
            ...(restored.coerced.length > 0 ? { coerced: restored.coerced } : {}),
        };
        if (bounded.length > 0 && task.status === 'running' && opts.recordRejection && !completionPreflightRequiresAuthoritativeGate(result)) {
            const fields = [...new Set(bounded.map(error => error.path))];
            const reason = formatCompletionPreflightReason(result);
            const priorRejections = this.state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected').length;
            const nextAction = bounded.find(issue => issue.owner === 'system')?.fix
                ?? bounded.find(issue => issue.layer === 'checklist-lifecycle')?.fix
                ?? bounded.find(issue => issue.path.startsWith('metadata.review_evidence.'))?.fix
                ?? 'Call kanban_completion_descriptor, correct every listed path, then run kanban_complete with dryRun before submitting.';
            const fact = { ...completionFailureFact(reason, 'completion-preflight-failed', fields), nextAction };
            await this.emit({
                chainId: task.chainId, taskId: task.id, kind: 'task/completion-rejected',
                payload: {
                    code: 'completion-preflight-failed', fields, reason, attempt: priorRejections + 1,
                    evidenceRefs: [], nextAction, failureFact: fact, errors: bounded,
                },
                author: 'system', at: Date.now(),
            });
        }
        return result;
    }
    /** Read-only role completion descriptor for the current task binding. */
    /**
     * Re-run the completion preflight of a blocked card without advancing it.
     *
     * This is the condition check for blockers that have no external probe: the
     * condition is resolved exactly when the same preflight that rejected the
     * card now passes on the same handoff facts. It never writes task state.
     */
    async recheckBlockedCompletion(taskId, handoff) {
        const task = this.state.tasks.get(taskId);
        if (!task)
            return { ok: false };
        if (task.status !== 'blocked')
            return { ok: false };
        // Only the checklist gate is re-run: the blocked reason names that gate,
        // and the other preflight layers depend on the delivery that was already
        // accepted by the rest of the completion flow.
        if (!this.checklistLifecycleHook)
            return { ok: false };
        try {
            const verdict = await this.checklistLifecycleHook(task, handoff, this.state);
            if (!verdict)
                return { ok: false };
            return { ok: verdict.ok };
        }
        catch {
            return { ok: false };
        }
    }
    /**
     * Persist the delivery recovered for a blocked card so the disposition and
     * its replay bind to the same facts instead of re-reading the session log.
     */
    async recordBlockedCompletionInput(taskId, handoff) {
        const task = this.state.tasks.get(taskId);
        if (!task)
            throw new Error('unknown task: ' + taskId);
        await this.emit({
            chainId: task.chainId, taskId, kind: 'task/blocked-completion-input',
            payload: { handoff: structuredClone(handoff) },
            author: 'system', at: Date.now(),
        });
    }
    /** The delivery recovered for a blocked card, if one was persisted. */
    blockedCompletionInput(taskId) {
        const event = [...this.state.events].reverse().find(value => value.taskId === taskId
            && value.kind === 'task/blocked-completion-input');
        const handoff = event?.payload?.['handoff'];
        if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff))
            return null;
        const record = handoff;
        if (typeof record.summary !== 'string' || !record.summary.trim())
            return null;
        if (typeof record.metadata !== 'object' || record.metadata === null)
            return null;
        if (typeof record.completedAt !== 'number' || !Number.isFinite(record.completedAt))
            return null;
        return record;
    }
    /**
     * Whether the runtime persisted that this attempt already settled as a
     * failure. A blocked card ends its attempt that way, so the Agent is gone
     * because the system stopped it, not because the host lost it.
     */
    isSettledFailureAttempt(identity) {
        const attempt = this.state.runtime.attempts.get(runtimeAttemptKey(identity));
        return attempt?.status === 'settled' && attempt.outcome === 'failure';
    }
    async completionDescriptor(taskId, actor, opts = {}) {
        const task = this.state.tasks.get(taskId);
        if (!task)
            throw new Error('unknown task: ' + taskId);
        if (!can('complete', actor, task, opts))
            throw new Error('permission denied');
        const resolved = resolveRoleContractView(this.state, task);
        if (!resolved.ok) {
            return {
                taskId: task.id, chainId: task.chainId, role: task.assignee, mode: task.mode,
                readyToComplete: false,
                contractError: { code: resolved.code, message: resolved.message, paths: resolved.paths },
            };
        }
        const view = resolved.view;
        const context = { ...view.deliveryContext, roleBindings: view.bindings };
        let descriptor;
        try {
            descriptor = describeRoleDelivery(view.role, context);
        }
        catch (error) {
            // A role contract that cannot render its own descriptor is a binding
            // problem, not a model field error; surface it structurally.
            return {
                taskId: task.id, chainId: task.chainId, role: task.assignee, mode: task.mode,
                readyToComplete: false,
                contractError: {
                    code: 'descriptor-unavailable',
                    message: String(error instanceof Error ? error.message : error),
                    paths: [],
                },
            };
        }
        const preflight = await this.preflightCompletion(task.id, { summary: 'descriptor preflight', metadata: {}, completedAt: Date.now() }, actor, {
            ...(opts.boundTaskId ? { boundTaskId: opts.boundTaskId } : {}),
            recordRejection: false,
        });
        const current = this.state.runtime.currentByTarget.get(runtimeTargetKey({ kind: 'task', chainId: task.chainId, taskId: task.id }));
        const attempt = current?.attemptId
            ? [...this.state.runtime.attempts.values()].find(candidate => candidate.identity.attemptId === current.attemptId
                && candidate.identity.roundId === current.roundId
                && runtimeTargetKey(candidate.identity.target) === runtimeTargetKey({ kind: 'task', chainId: task.chainId, taskId: task.id }))
            : undefined;
        const checklist = resolveChainChecklistContract(this.state, task.chainId);
        const publication = this.state.contracts?.publications.get(task.id) ?? null;
        const active = this.state.contracts?.active.get(task.chainId);
        const snapshot = this.reviewAttemptTarget(task);
        const boundReviewTarget = snapshot && sameReviewTarget(view.deliveryContext.currentTarget, snapshot);
        const reviewReferences = availableReviewReferences(this.state, task, context, 'pass');
        const properties = { ...descriptor.schema.properties };
        const skeleton = buildDeliverySkeleton(view.role, context, descriptor);
        if (boundReviewTarget && properties['review_evidence']) {
            properties['review_evidence'] = optionalReviewTarget(properties['review_evidence']);
            if (isPlainRecord(skeleton['review_evidence']))
                delete skeleton['review_evidence']['target'];
        }
        return {
            taskId: task.id,
            chainId: task.chainId,
            role: view.role,
            mode: task.mode,
            phase: view.role,
            scenario: view.scenario,
            contractVersion: view.contractVersion,
            mount: descriptor.mount,
            required: [...(descriptor.schema.required ?? [])].filter(key => view.role !== 'w2' && view.role !== 'w3' || !['page_path', 'kb_url', 'publication'].includes(key)),
            properties,
            deliveryRules: [...descriptor.ruleIds],
            skeleton,
            bindings: view.bindings,
            systemFacts: {
                ...(view.role === 'p' ? {
                    runnerConstraints: context.runnerConstraints ?? [],
                    planGuidance: 'Use skeleton as metadata. Do not copy systemFacts or policyRef. For each runnerConstraints entry fill execution_plan.constraintEvidence with its zero-based constraintIndex, real sourceRefs and explanation.',
                } : {}),
                policyRef: view.deliveryContext.currentPolicy?.ref ?? active?.policyRef ?? null,
                planRef: view.deliveryContext.currentTarget?.planRef ?? active?.planRef ?? null,
                currentTarget: view.deliveryContext.currentTarget ?? null,
                taskId: task.id,
                taskSessionId: task.sessionId,
                sessionId: attempt?.identity.sessionId ?? null,
                roundId: current?.roundId ?? null,
                attemptId: current?.attemptId ?? null,
                checklistContract: checklist.kind === 'v1' ? checklist.contract : null,
                ...(task.assignee === 'w' ? { publicationAction: view.bindings.find(b => b.name === 'publicationAction')?.value ?? null } : {}),
                publication: publication ? {
                    pagePath: publication.pagePath, contentDigest: publication.contentDigest,
                    sourceRefs: publication.sourceRefs, result: publication.result,
                } : null,
                // The legal reference values for this review. A reviewer names the
                // requirement it rejected; the run, assessment and artifact ids are
                // system facts. Without this index the model can only guess a format
                // and cannot correct itself after a rejection.
                ...(task.assignee === 'dt' || task.assignee === 'pt' ? { reviewGuidance: reviewRefGuide + ' needs-evidence is provisional and cannot complete a review. Never infer acceptance from the skeleton.' } : {}),
                reviewReferenceIndex: reviewReferences.ok ? {
                    evidenceRefs: [...reviewReferences.value.evidenceRefs],
                    requirementRefs: [...reviewReferences.value.requirementRefs],
                    approvedGapIds: [...reviewReferences.value.approvedGapIds],
                } : null,
                // Why this task was refused last time, as rule + next action. The
                // rejected role can only correct itself if the refusal it sees names
                // both the rule and the step that clears it.
                recentRejections: recentRejections(this.state.events, task.id),
            },
            preflight,
            contractReady: true,
            readyToComplete: preflight.ok,
        };
    }
    async completeTaskOnce(taskId, handoff, actor, opts) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        const contractChain = this.state.chains.get(t.chainId);
        this.assertWritableChain(t.chainId);
        if (!contractChain || contractChain.id !== t.chainId)
            throw new Error('unknown chain: ' + t.chainId);
        if (!can('complete', actor, t, opts))
            throw new Error('permission denied');
        // 正式完成走与预检同一条传输还原：否则 dryRun 通过而正式提交仍报同样的类型错
        // （2026-11-26 P 卡：预检报 11 条字符串化错误，正式路径会再报一遍）。
        handoff = this.restoreTransportTypes(t, handoff).handoff;
        const replayed = replayTerminalCompletion(this.state, t, handoff);
        if (replayed)
            return replayed;
        const reviewTargetError = this.reviewAttemptTargetError(t, handoff);
        if (reviewTargetError)
            throw new Error('contract-v2 review target: ' + reviewTargetError);
        transitionTask(t.status, 'task/completed');
        if (!handoff.summary.trim())
            throw new Error('handoff summary required');
        const checklistChain = this.state.chains.get(t.chainId);
        if (t.assignee === 'd' && t.mode === 'execute' && checklistChain?.checklistContractVersion === 1) {
            const worktreeDir = handoff.metadata?.['worktree_dir'];
            if (typeof worktreeDir !== 'string' || !worktreeDir || worktreeDir.trim() !== worktreeDir || !isAbsolute(worktreeDir)) {
                throw new Error('kanban_complete input error: metadata.worktree_dir is required for D(execute) on checklist-v1 chains and must be a non-empty absolute path string (example: /repo/.worktrees/feature). Put it inside metadata; a path written only in the task body is not used. Correct the argument and retry while the task is running; this validation error leaves status unchanged. If the task is already blocked, use kanban_comment with the original reason and required action, wait for human task-level unblock, then claim before retrying.');
            }
        }
        // D(execute) 完成必须带 git 产物证据（changed_files + commit/push 至少其一）——
        // 执行者语义硬校验；human 为信任锚（GUI 强制收尾）可豁免，但链完成门禁仍会拦截无证据链。
        // v2 的 no_code_change 交付证据由共享 descriptor 校验，此处只在无该证据时要求常规产物。
        if (t.assignee === 'd' && t.mode === 'execute' && actor !== 'human'
            && !hasDeliveryEvidence(handoff)
            && !noCodeChangeEvidence(handoff)) {
            throw new Error('delivery evidence required: D(execute) complete must carry changed_files + (commit_hash|push)');
        }
        // v2 D 的完整交付由共享 descriptor 校验；系统生成的 package_assessment 视图是软输入，
        // 所以该字段不参与硬拒收。自动 RED 引用另绑定真实持久 run/assessment。v1 保留 legacy delegation。
        {
            const metadata = handoff.metadata ?? {};
            if (t.assignee === 'd' && t.mode === 'execute' && actor !== 'human') {
                const delivery = this.v2DDeliveryErrors(t, handoff);
                if (delivery.redOrderUnproven) {
                    // Persist the current assessment, including an empty list to supersede
                    // a prior unproven result when the same D card supplies valid evidence.
                    // The record is bound to the active contract and exact delivery commit.
                    const active = this.state.contracts?.active.get(t.chainId);
                    await this.emit({
                        chainId: t.chainId, taskId: t.id, kind: 'task/tdd-order-assessed',
                        payload: {
                            unprovenItemIds: [...delivery.redOrderUnproven],
                            policyRef: active?.policyRef ?? null,
                            planRef: active?.planRef ?? null,
                            commitHash: typeof (handoff.metadata ?? {})['commit_hash'] === 'string'
                                ? (handoff.metadata ?? {})['commit_hash'] : null,
                            branch: typeof (handoff.metadata ?? {})['branch'] === 'string'
                                ? (handoff.metadata ?? {})['branch'] : null,
                            worktreeDir: typeof (handoff.metadata ?? {})['worktree_dir'] === 'string'
                                ? (handoff.metadata ?? {})['worktree_dir'] : null,
                        },
                        author: 'system', at: Date.now(),
                    });
                }
                if (delivery.errors.length > 0) {
                    const reason = 'D delivery invalid: ' + delivery.errors.join('; ');
                    if (delivery.category === 'correctable') {
                        await this.rejectCompletion(t, 'd-delivery-invalid', delivery.errors, reason);
                    }
                    await this.blockTask(t.id, reason, 'system', {
                        fact: signedFailureFact('runtime-assembly', 'd-delivery-context-unavailable', reason, 'Restore the active approved contract, plan, and policy, then retry this same D card.'),
                    });
                    throw new Error(reason);
                }
            }
            else if (metadata['delegation'] !== undefined) {
                const errs = this.v2DelegationErrors(t, metadata['delegation']);
                if (errs.length > 0) {
                    const reason = 'delegation invalid: ' + errs.join('; ');
                    await this.rejectCompletion(t, 'delegation-invalid', errs, reason);
                }
            }
        }
        // PT pass 建议转交闸（v2）：PT pass 留档的非阻塞建议必须由 D 原文完整复制进卡正文
        // 末尾的「评审遗留建议」节。权威原文来自已接受的 PT 评审记录，建议行由唯一渲染器
        // formatIssues 产出（提示词注入与此处校验读同一份文本），角色可自行取舍但不得改写转交形式。
        if (t.assignee === 'd' && t.mode === 'execute') {
            const adviceLines = formatIssues(extractPtPassSuggestions(this.state, t.chainId))
                .split('\n')
                .filter(line => line.trim().length > 0);
            const adviceErrors = adviceTransferErrors({ expectedLines: adviceLines, body: t.body ?? '' });
            if (adviceErrors.length > 0) {
                const reason = 'PT pass advice not transferred: ' + adviceErrors.join('; ');
                await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'pt-pass-advice-not-transferred', reason) });
                throw new Error(reason);
            }
        }
        // 评审证据闸：PT/DT 完成必须带机械校验合法的 review_evidence（缺证据拒绝 pass）。
        // human 为信任锚（GUI 强制收尾）可豁免。
        let preparedReview = null;
        if (t.assignee === 'pt' || t.assignee === 'dt') {
            if (t.assignee === 'dt' && t.mode === 'review-impl' && this.state.chains.get(t.chainId)?.checklistContractVersion === 1) {
                const resolved = resolveChainChecklistContract(this.state, t.chainId);
                if (resolved.kind === 'invalid') {
                    const reason = 'checklist contract invalid: ' + resolved.errors.join('; ');
                    await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'checklist-contract-invalid', reason) });
                    throw new Error(reason);
                }
            }
            // DT 一致性输入通道（C7）：D 声明的 tdd.runner 由 contract-v2 review context 携带，
            // 旧链的 parents 回溯只服务于已只读的 legacy 完成路径。
            const resolvedReviewContext = this.reviewContext(t, this.state);
            const effectiveReviewContext = resolvedReviewContext ?? resolveReviewDeliveryContext(this.state, t, t.assignee);
            if (t.assignee === 'pt' || t.assignee === 'dt') {
                const providerPreflight = t.assignee === 'dt'
                    ? await this.verifyReviewInputs(t) : await this.reviewCompletionPreflight?.(t);
                if (providerPreflight) {
                    throw new Error(`contract-v2 ${providerPreflight.kind}: ${providerPreflight.code} — ${providerPreflight.nextAction}`);
                }
                const prepared = await prepareContractReviewCompletion({
                    task: t,
                    state: this.state,
                    handoff,
                    artifacts: this.contractArtifacts,
                    resolveContext: () => effectiveReviewContext,
                    resolveTarget: () => effectiveReviewContext?.currentTarget
                        ? { target: {
                                kind: t.assignee === 'pt' ? 'plan' : 'delivery',
                                taskId: effectiveReviewContext.currentTarget.taskId,
                                policyRef: effectiveReviewContext.currentTarget.policyRef,
                                planRef: effectiveReviewContext.currentTarget.planRef,
                                ...(t.assignee === 'dt'
                                    ? { codeDigest: effectiveReviewContext.currentTarget.codeDigest }
                                    : {}),
                            } }
                        : { ok: false, paths: t.assignee === 'pt' ? ['planRef', 'taskId'] : ['taskId'] },
                });
                if (!prepared.ok) {
                    throw new Error(prepared.code + ': ' + prepared.paths.join('; ') + ' — ' + prepared.nextAction);
                }
                const preparedResult = prepared.value.review;
                const pending = pendingReviewIssue(t.assignee, preparedResult);
                if (pending)
                    throw new Error('contract-v2 needs-evidence: ' + pending.path + ' — ' + pending.fix);
                preparedReview = prepared.value;
            }
        }
        // 交付契约闸（上游对下游负责）：W/P 完成必须带其阶段交付物（W2-W3 kb_url+page_path /
        // P artifacts_path + pt_decision）。缺失交付物 → 直接 kanban_block（running→blocked 标在缺交付的「当前角色」卡上），
        // 而非仅报错留 running 等下游（如 D 读 W2 的 page_path）执行时才暴露断裂。blocked ≠ done，V 的
        // resolveTaskParents 只取 done/archived 父卡，故 V 永远不会拿该父卡推进建下游卡；task/blocked 事件
        // 同时唤醒 V 走其阻塞复核。与 D(execute)/PT/DT 证据闸不同：交付键是下游硬依赖的机械非空字符串，
        // 无「human 信任锚强制收尾」豁免——human 强制收尾同样必须补齐交付键，否则 W/P 卡直接 blocked，
        // 从源头杜绝 done-but-missing（上游未产出 page_path 就不会成为 done 父卡 → V 不会建 D 卡）。
        // v2：pt_decision 为 P 卡硬键（needed 布尔必填；needed=true 时 reason 必填），缺则 blocked。
        {
            const missing = missingDeliveryKeys(t.assignee, t.mode, handoff, this.getKbUrlBase?.() ?? undefined);
            if (missing.length > 0) {
                await this.rejectCompletion(t, 'delivery-required', missing, formatDeliveryRequiredReason(missing, handoff.metadata ?? {}));
            }
        }
        if (t.assignee === 'w' && t.mode === 'kb') {
            const publication = this.state.contracts?.publications.get(taskId) ?? null;
            const phase = wPublicationPhase(this.state, t) === 'w3' ? 'w3' : 'w2';
            const errors = validatePublicationDeliveryAgainstDescriptor(phase, handoff.metadata ?? {}, publication, taskId);
            if (errors.length > 0) {
                const reason = 'publication receipt invalid: ' + errors.join('; ');
                await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'publication-receipt-invalid', reason) });
                throw new Error(reason);
            }
        }
        if (t.assignee === 'p' && t.mode === 'openspec') {
            const chain = this.state.chains.get(t.chainId);
            if (!chain)
                throw new Error('unknown chain: ' + t.chainId);
            const missing = missingChecklistContractKeys(chain, handoff);
            if (chain.checklistContractVersion === 1 && missing.length > 0) {
                const reason = 'checklist_contract required: ' + missing.join(', ');
                await this.rejectCompletion(t, 'checklist-contract-required', missing, reason);
            }
        }
        let v2CompletionGuard = null;
        // The gate branches run before any completion write; a gate failure never degrades
        // into task/gate-skipped or task/completed. PT/DT share the trusted current-target
        // boundary.
        if (t.assignee === 'd' || t.assignee === 'dt') {
            const gateV2Hook = this.gateV2Hook;
            if (t.assignee === 'd') {
                const worktreeDir = String((handoff.metadata ?? {})['worktree_dir'] ?? '');
                const branch = String((handoff.metadata ?? {})['branch'] ?? '');
                const commitHash = String((handoff.metadata ?? {})['commit_hash'] ?? '');
                const active = this.state.contracts?.active.get(t.chainId);
                if (!gateV2Hook || !active || !active.planRef || typeof worktreeDir !== 'string' || !isAbsolute(worktreeDir)
                    || typeof branch !== 'string' || !branch.trim() || typeof commitHash !== 'string' || !commitHash.trim()) {
                    const reason = gateV2Hook
                        ? 'contract-v2 D completion lacks the adopted plan or verified worktree delivery binding'
                        : 'contract-v2 gate unavailable: verified v2 gate integration is not wired';
                    await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('runtime-assembly', 'contract-v2-gate-unavailable', reason) });
                    throw new Error(reason);
                }
                const tdd = (handoff.metadata ?? {})['tdd'];
                const items = tdd && typeof tdd === 'object' && Array.isArray(tdd['items'])
                    ? tdd.items : [];
                const selectedFiles = [...new Set(items.flatMap(item => Array.isArray(item['selectedFiles']) ? item['selectedFiles'].filter((value) => typeof value === 'string') : []))];
                const result = await gateV2Hook(t, handoff, {
                    protocol: 2, taskId: t.id, taskChainId: t.chainId, sessionId: t.sessionId,
                    policyRef: active.policyRef, planRef: active.planRef,
                    worktreeDir, branch, commitHash, selectedFiles,
                });
                if ('ok' in result.outcome) {
                    const reason = `contract-v2 ${result.outcome.kind}: ${result.outcome.code} — ${result.outcome.nextAction}`;
                    if (result.outcome.kind === 'correctable' && result.outcome.code === 'green-verification-required') {
                        const live = this.activeRuntimeAttempt(this.state, { kind: 'task', chainId: t.chainId, taskId: t.id });
                        if (!live || live.identity.sessionId !== t.sessionId || this.state.tasks.get(t.id)?.status !== 'running') {
                            throw new Error('Verification requires the current active D attempt. Reconcile the session before retrying.');
                        }
                        await this.rejectCompletion(t, result.outcome.code, result.outcome.paths, reason, result.outcome.evidenceRefs, result.outcome.nextAction);
                    }
                    if (result.outcome.kind === 'correctable') {
                        await this.rejectCompletion(t, `contract-v2-${result.outcome.kind}`, result.outcome.paths, reason, result.outcome.evidenceRefs, result.outcome.nextAction);
                    }
                    if (result.outcome.kind === 'needs-approval'
                        && result.outcome.code === 'green-failure-budget-exhausted'
                        && this.state.runtime.adoptedChains.has(t.chainId)) {
                        const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                        const live = this.activeRuntimeAttempt(this.state, target);
                        if (!live) {
                            throw new Error('green-failure-budget-exhausted: current V2 runtime attempt is unavailable; refusing to claim a successful or blocked disposition');
                        }
                        const failedObligations = new Set(result.outcome.paths);
                        const exhaustedWindows = runtimeExhaustedGreenWindows(this.state, t.chainId)
                            .filter(value => failedObligations.has(value.obligationId));
                        if (!exhaustedWindows.length) {
                            throw new Error('green-failure-budget-exhausted: no current exhausted GREEN window is bound to the active contract; refresh the contract window and retry');
                        }
                        const evidenceRefs = [...new Set([
                                ...result.outcome.evidenceRefs,
                                ...exhaustedWindows.flatMap(value => [
                                    `quality-obligation:${value.obligationId}`,
                                    `quality-window:${value.windowId}`,
                                ]),
                            ])];
                        await this.interruptRuntime(live.identity, {
                            id: randomUUID(), identity: live.identity, target, code: 'green-limit', category: 'real-quality-failure',
                            source: 'gate', confidence: 'verified', detail: reason, evidenceRefs,
                        });
                        throw new Error(reason);
                    }
                    if (result.outcome.kind === 'needs-evidence'
                        && result.outcome.code === 'runtime-green-run-slots-reserved'
                        && this.state.runtime.adoptedChains.has(t.chainId)) {
                        const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                        const live = this.activeRuntimeAttempt(this.state, target);
                        if (!live) {
                            throw new Error('runtime-green-run-slots-reserved: current V2 runtime attempt is unavailable; refusing to claim a successful or blocked disposition');
                        }
                        const identity = live.identity;
                        await this.interruptRuntime(identity, {
                            id: randomUUID(), identity, target, code: 'runtime-unavailable', category: 'runtime-assembly',
                            source: 'gate', confidence: 'verified', detail: reason, evidenceRefs: [],
                        });
                        throw new Error(reason);
                    }
                    const failureCategory = contractGateFailureCategory(result.outcome);
                    if (failureCategory === 'environment-unavailable' && this.state.runtime.adoptedChains.has(t.chainId)) {
                        const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                        const current = this.state.runtime.currentByTarget.get(runtimeTargetKey(target));
                        const live = this.activeRuntimeAttempt(this.state, target);
                        if (current?.interruptionId
                            || (current?.attemptId && !live)) {
                            throw new Error('contract-v2 runtime evidence cannot be relayed because the current attempt is unavailable');
                        }
                        await this.interruptRuntime(live?.identity ?? null, {
                            id: randomUUID(), identity: live?.identity ?? null, target,
                            code: 'runtime-unavailable', category: 'environment-unavailable',
                            source: 'gate', confidence: 'verified', detail: reason,
                            evidenceRefs: [...result.outcome.evidenceRefs],
                        });
                        throw new Error(reason);
                    }
                    await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact(failureCategory, `contract-v2-${result.outcome.kind}-${result.outcome.code}`, reason, result.outcome.nextAction) });
                    throw new Error(reason);
                }
                if (result.outcome.kind === 'true-failure') {
                    const trueFailure = result.outcome;
                    let alreadyBlocked = false;
                    const assessment = [...(this.state.contracts?.assessments.values() ?? [])]
                        .find(value => value.runId === trueFailure.runId);
                    if (assessment?.category === 'true-test-failure') {
                        const admissions = await this.recordContractFailures(trueFailure.runId, assessment.id, trueFailure.failures.map(failure => failure.obligationId));
                        alreadyBlocked = admissions.some(admission => admission.decision === 'human-decision-required');
                    }
                    const reason = 'contract-v2 true-failure: ' + result.outcome.failures.map(value => `${value.obligationId} ${value.count}/${value.limit}`).join(', ');
                    if (this.state.runtime.adoptedChains.has(t.chainId)) {
                        if (this.state.tasks.get(t.id)?.status === 'interrupted')
                            throw new Error(reason);
                        await this.rejectCompletion(t, 'contract-v2-true-failure', result.outcome.failures.map(value => value.obligationId), reason);
                    }
                    if (!alreadyBlocked)
                        await this.blockTask(t.id, reason, 'system', {
                            fact: signedFailureFact('real-quality-failure', 'contract-v2-true-failure', reason, 'Fix the real failure, rerun affected verification, and resubmit this same task; budget exhaustion requires a human decision.'),
                        });
                    throw new Error(reason);
                }
                // 一对一绑定的前提是 runRefs 本身无重复：先去重会把「同一个 GREEN run 被列两次」
                // 悄悄洗成合法输入，弱化一对一断言。原始列表长度必须与去重后一致。
                const rawRunRefs = result.outcome.runRefs;
                const runRefs = [...new Set(rawRunRefs)];
                if (runRefs.length !== rawRunRefs.length) {
                    const reason = 'contract-v2 GREEN run set repeats a run reference';
                    await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'contract-v2-green-run-set-repeats', reason) });
                    throw new Error(reason);
                }
                // A docs-only plan runs no command, so it has no GREEN run set. Its
                // evidence is the separate system-side verification record; the
                // automated path keeps the strict one-run-per-item binding.
                const docsVerificationIds = result.outcome.docsVerificationIds ?? [];
                const docsOnlyOutcome = runRefs.length === 0 && docsVerificationIds.length > 0;
                if (!docsOnlyOutcome && (!result.run || runRefs.length === 0
                    || !runRefs.includes(result.run.id))) {
                    const reason = 'contract-v2 ready outcome lacks a persisted GREEN run set';
                    await this.blockTask(t.id, reason, 'system', {
                        fact: signedFailureFact('runtime-assembly', 'contract-v2-ready-run-set-missing', reason, 'Restore the controlled GREEN verification path, then retry kanban_complete on this same card.'),
                    });
                    throw new Error(reason);
                }
                const latest = this.state.contracts?.active.get(t.chainId);
                if (!latest || canonicalDigest(latest.policyRef) !== canonicalDigest(active.policyRef)
                    || canonicalDigest(latest.planRef) !== canonicalDigest(active.planRef)
                    || runRefs.some(runRef => !this.state.contracts?.runs.has(runRef))) {
                    const reason = 'contract-v2 active references or GREEN evidence changed before completion';
                    await this.blockTask(t.id, reason, 'system', {
                        fact: signedFailureFact('contract-evidence-missing', 'contract-v2-active-evidence-changed', reason, 'Refresh the active contract and current GREEN evidence, then retry kanban_complete on this same card.'),
                    });
                    throw new Error(reason);
                }
                v2CompletionGuard = {
                    policyRef: active.policyRef,
                    planRef: active.planRef,
                    runRefs,
                    lintEvidenceRefs: result.outcome.lintEvidenceRefs ?? [],
                    docsVerificationIds,
                    verifyCurrent: result.outcome.completionGuard ?? null,
                };
                const activePlan = this.state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
                if (!activePlan) {
                    const reason = 'contract-v2 active plan record is unavailable';
                    await this.blockTask(t.id, reason, 'system', {
                        fact: signedFailureFact('runtime-assembly', 'contract-v2-active-plan-unavailable', reason, 'Restore the persisted active plan record, then retry kanban_complete on this same card.'),
                    });
                    throw new Error(reason);
                }
                const automatedItemIds = new Set(activePlan.body.items.filter(item => item.method === 'automated').map(item => item.id));
                const planItemIds = new Set(activePlan.body.items.map(item => item.id));
                const runsByItem = new Map();
                for (const runRef of runRefs) {
                    const run = this.state.contracts.runs.get(runRef);
                    if (run.chainId !== t.chainId || run.taskId !== t.id || run.origin !== 'd-gate'
                        || !automatedItemIds.has(run.itemId)
                        || canonicalDigest(run.policyRef) !== canonicalDigest(active.policyRef)
                        || canonicalDigest(run.planRef) !== canonicalDigest(active.planRef)
                        || runsByItem.has(run.itemId)) {
                        const reason = 'contract-v2 GREEN run set is not bound one-to-one to active automated items';
                        await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'contract-v2-green-run-set-not-bound', reason) });
                        throw new Error(reason);
                    }
                    runsByItem.set(run.itemId, runRef);
                }
                const tddItemIds = new Set(items
                    .map(item => typeof item['itemId'] === 'string' ? item['itemId'] : '')
                    .filter(itemId => itemId.length > 0));
                const docsVerificationItemIds = new Set(activePlan.body.items.filter(item => item.method === 'docs-only').map(item => item.id));
                const docsVerifiedItemIds = new Set(docsVerificationIds
                    .map(id => this.state.contracts?.docsVerifications.get(id)?.itemId ?? '')
                    .filter(itemId => itemId.length > 0));
                if ([...automatedItemIds].some(itemId => !runsByItem.has(itemId))
                    || [...automatedItemIds].some(itemId => !tddItemIds.has(itemId))
                    || [...docsVerificationItemIds].some(itemId => !docsVerifiedItemIds.has(itemId))
                    || [...planItemIds].some(itemId => !tddItemIds.has(itemId))
                    || [...tddItemIds].some(itemId => !planItemIds.has(itemId))) {
                    const reason = 'contract-v2 GREEN runs, docs verifications or TDD items do not cover the active plan';
                    await this.blockTask(t.id, reason, 'system', { fact: signedFailureFact('correctable-input', 'contract-v2-green-run-set-not-cover', reason) });
                    throw new Error(reason);
                }
                const conflicts = items.flatMap((item, index) => 'greenRunRef' in item
                    && item['greenRunRef'] !== runsByItem.get(String(item['itemId'])) ? [`tdd.items[${index}].greenRunRef`] : []);
                if (conflicts.length) {
                    await this.rejectCompletion(t, 'green-reference-mismatch', conflicts, 'Explicit greenRunRef does not match the verified run for its item.', runRefs, 'Omit greenRunRef or use the verified reference for each item, then resubmit on this card.');
                }
                if (requiresNoCodeVerification(handoff) && !await this.verifiedNoCodeChangeDelivery(handoff, t, runRefs)) {
                    await this.rejectCompletion(t, 'delivery-evidence-invalid', ['no_code_change'], `delivery evidence required: no_code_change must bind the current commit, approved targets and their verified GREEN runs; available run refs: ${runRefs.join(', ')}`);
                }
                const priorTdd = (handoff.metadata ?? {})['tdd'];
                const tddMetadata = priorTdd && typeof priorTdd === 'object' && !Array.isArray(priorTdd)
                    ? priorTdd : {};
                handoff = { ...handoff, metadata: { ...(handoff.metadata ?? {}), tdd: {
                            ...tddMetadata,
                            items: items.map(value => {
                                const itemId = typeof value['itemId'] === 'string' ? value['itemId'] : '';
                                const greenRunRef = runsByItem.get(itemId);
                                return greenRunRef ? { ...value, greenRunRef } : value;
                            }),
                        } } };
                await this.emit({ chainId: t.chainId, taskId, kind: 'task/gate-passed',
                    payload: {
                        protocol: 2, runRefs: result.outcome.runRefs,
                        semanticUnknowns: result.outcome.semanticUnknowns,
                        lintEvidenceRefs: [...(result.outcome.lintEvidenceRefs ?? [])],
                        docsVerificationIds: [...docsVerificationIds],
                    },
                    author: 'system', at: Date.now() });
            }
            else if (t.assignee === 'dt') {
                if (!preparedReview)
                    throw new Error('contract-v2 current review preparation is unavailable');
                v2CompletionGuard = {
                    policyRef: preparedReview.review.target.policyRef,
                    planRef: preparedReview.review.target.planRef,
                    runRefs: [],
                    verifyCurrent: async () => true,
                };
            }
            else {
                preparedReview = null;
            }
        }
        if (t.assignee === 'pt' && preparedReview) {
            v2CompletionGuard = {
                policyRef: preparedReview.review.target.policyRef,
                planRef: preparedReview.review.target.planRef,
                runRefs: [],
                verifyCurrent: async () => true,
            };
        }
        // PR2 评审证据核验（非阻塞，仅 DT）：结果发 review/evidence-check 汇总事件（先于 completed）。
        // hook 异常不阻断 complete；differs/could-not-replay 不改 verdict——转人工信号走事件流。
        if (this.evidenceCheckHook && t.assignee === 'dt') {
            try {
                const summary = await this.evidenceCheckHook(t, handoff);
                if (summary && summary.results.length > 0) {
                    await this.emit({ chainId: t.chainId, taskId, kind: 'review/evidence-check', payload: { results: summary.results }, author: 'system', at: Date.now() });
                }
            }
            catch (error) {
                console.error('[dsh-swarm] evidence check failed (non-blocking): ' + String(error));
            }
        }
        // OpenSpec checklist 生命周期闸（独立单槽，位于 gateHook / evidenceCheckHook 之后、completed 之前）：
        // D/DT/W3 complete 前只读核对真实 tasks.md。fail-closed：ok=false 或 hook 异常 → emit task/blocked 后
        // throw（不写 task/completed）；legacy → 兼容放行，链级 warning 按链去重最多留痕一次；null=阶段不适用。
        if (this.checklistLifecycleHook) {
            let verdict;
            try {
                verdict = await this.checklistLifecycleHook(t, handoff, this.state);
            }
            catch (error) {
                verdict = { ok: false, reason: 'checklist lifecycle hook error: ' + String(error) };
            }
            if (verdict) {
                if (!verdict.ok) {
                    if (t.assignee === 'd' && t.mode === 'execute'
                        && verdict.reason.startsWith('checklist-incomplete:')) {
                        const refs = verdict.reason.slice('checklist-incomplete:'.length)
                            .split(',').map(value => value.trim()).filter(Boolean);
                        await this.rejectCompletion(t, 'checklist-incomplete', refs, `${verdict.reason}; complete the listed items in the worktree tasks.md and resubmit this task`);
                    }
                    // A reviewer naming a ref absent from the approved checklist is a
                    // correctable citation error: return it to the same running card.
                    if (verdict.reason.startsWith('checklist-review-refs-invalid:')) {
                        await this.rejectCompletion(t, 'checklist-review-refs-out-of-scope', [reviewCitationPath], verdict.reason + ' — ' + reviewRefGuide);
                    }
                    if (/^checklist-review-refs-out-of-scope:/.test(verdict.reason)) {
                        await this.rejectCompletion(t, 'checklist-review-refs-out-of-scope', verdict.reason.slice('checklist-review-refs-out-of-scope:'.length).split(',').map(value => value.trim()), verdict.reason);
                    }
                    // The P checklist preflight reports a malformed checklist, an
                    // unreadable tasks file or an uncovered plan target. Those are
                    // correctable authoring fields on the P card itself: the task stays
                    // running so P can fix and resubmit, and nothing is blocked.
                    // A hook exception is not a correctable field: it stays fail-closed.
                    const correctablePReason = /^\[checklist-contract\]/.test(verdict.reason)
                        || /^checklist-(?:contract-invalid|tasks-invalid|tasks-unreadable|target-coverage-missing|contract-required):/.test(verdict.reason);
                    if (t.assignee === 'p' && t.mode === 'openspec' && correctablePReason) {
                        await this.rejectCompletion(t, 'checklist-preflight-invalid', [], verdict.reason);
                    }
                    // The completion was rejected by the checklist gate, so no handoff
                    // was persisted. The blocked card keeps the rejected delivery so a
                    // later blocked-disposition can re-run the same preflight against
                    // exactly these facts instead of guessing.
                    const checklistUnavailable = /^checklist lifecycle hook error:|^checklist baseline (?:unreadable|invalid)|^checklist commit diff unreadable/.test(verdict.reason);
                    if (checklistUnavailable) {
                        await this.blockTask(t.id, verdict.reason, 'system', {
                            fact: signedFailureFact('runtime-assembly', 'checklist-preflight-unavailable', verdict.reason, 'Restore checklist storage and Git read access, then retry kanban_complete on this same card.'),
                        });
                    }
                    else {
                        await this.rejectCompletion(t, 'checklist-preflight-invalid', [], verdict.reason + ' — correct the checklist or handoff fields and resubmit on this same card.');
                    }
                    throw new Error(verdict.reason);
                }
                else if (verdict.validator) {
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/checklist-validated', payload: { validator: verdict.validator }, author: 'system', at: Date.now() });
                }
            }
        }
        if (v2CompletionGuard) {
            const guard = v2CompletionGuard;
            try {
                let noCodeVerified = false;
                const completionPreflight = async () => {
                    const current = this.state;
                    const currentTask = current.tasks.get(t.id);
                    const currentActive = current.contracts?.active.get(t.chainId);
                    const currentRuns = guard.runRefs.map(runRef => current.contracts?.runs.get(runRef));
                    const currentDocsVerifications = (guard.docsVerificationIds ?? [])
                        .map(id => current.contracts?.docsVerifications.get(id));
                    if (!currentTask || currentTask.status !== 'running'
                        || t.assignee !== 'pt' && (!currentActive
                            || canonicalDigest(currentActive.policyRef) !== canonicalDigest(guard.policyRef)
                            || canonicalDigest(currentActive.planRef) !== canonicalDigest(guard.planRef))
                        || currentRuns.some(run => !run || run.chainId !== t.chainId
                            || (preparedReview ? false : run.taskId !== t.id))
                        || currentDocsVerifications.some(record => !record
                            || record.chainId !== t.chainId || record.taskId !== t.id
                            || record.category !== 'satisfied')) {
                        throw new Error('contract-v2 active references or GREEN evidence changed before completed');
                    }
                    if (t.assignee === 'd' && requiresNoCodeVerification(handoff)
                        && !await this.verifiedNoCodeChangeDelivery(handoff, t, guard.runRefs, current)) {
                        throw new Error('contract-v2 no-code evidence changed before completed');
                    }
                    noCodeVerified = true;
                    if (preparedReview) {
                        const currentContext = this.reviewContext(currentTask, current);
                        if (!currentContext || currentContext.phase !== t.assignee
                            || !sameReviewTarget(currentContext.currentTarget, preparedReview.review.target)) {
                            throw new Error('contract-v2 current review target changed before completed');
                        }
                    }
                    const verifyCurrent = guard.verifyCurrent ?? this.gateV2CompletionHook;
                    if (!verifyCurrent || !await boundedCompletionRead(signal => verifyCurrent({
                        signal,
                        chainId: t.chainId,
                        taskId: t.id,
                        worktreeDir: String((handoff.metadata ?? {})['worktree_dir'] ?? ''),
                        branch: String((handoff.metadata ?? {})['branch'] ?? ''),
                        commitHash: String((handoff.metadata ?? {})['commit_hash'] ?? ''),
                        policyRef: guard.policyRef,
                        planRef: guard.planRef,
                        runRefs: guard.runRefs,
                    }))) {
                        throw new Error('contract-v2 current input binding changed before completed');
                    }
                };
                const completionBuild = (state) => {
                    const unresolved = t.assignee === 'd' && state.contracts && unresolvedGreenRequests(state.contracts, t);
                    if (unresolved)
                        throw unresolved;
                    const active = state.contracts?.active.get(t.chainId);
                    const runs = guard.runRefs.map(runRef => state.contracts?.runs.get(runRef));
                    const docsVerifications = (guard.docsVerificationIds ?? [])
                        .map(id => state.contracts?.docsVerifications.get(id));
                    if (t.assignee !== 'pt' && (!active
                        || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                        || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef))
                        || runs.some(run => !run || run.chainId !== t.chainId || (preparedReview ? false : run.taskId !== t.id)
                            || run.origin !== 'd-gate'
                            || canonicalDigest(run.policyRef) !== canonicalDigest(guard.policyRef)
                            || canonicalDigest(run.planRef) !== canonicalDigest(guard.planRef))
                        || docsVerifications.some(record => !record
                            || record.chainId !== t.chainId || record.taskId !== t.id
                            || record.category !== 'satisfied'
                            || canonicalDigest(record.policyRef) !== canonicalDigest(guard.policyRef)
                            || canonicalDigest(record.planRef) !== canonicalDigest(guard.planRef))) {
                        throw new Error('contract-v2 active references or GREEN evidence changed before completed');
                    }
                    if (t.assignee === 'd' && requiresNoCodeVerification(handoff) && !noCodeVerified) {
                        throw new Error('contract-v2 no-code evidence changed before completed');
                    }
                    if (preparedReview) {
                        const currentContext = this.reviewContext(state.tasks.get(t.id), state);
                        if (!currentContext || currentContext.phase !== t.assignee
                            || !sameReviewTarget(currentContext.currentTarget, preparedReview.review.target)) {
                            throw new Error('contract-v2 current review target changed before completed');
                        }
                        const adoption = t.assignee === 'pt'
                            && preparedReview.record.reasonKind === 'accepted'
                            && preparedReview.review.target.kind === 'plan'
                            ? this.buildPlanAdoption(state, t.chainId, t.id, preparedReview.review.target)
                            : null;
                        // The terminal review event is the phase model's only signal that a
                        // review reached a conclusion. v2 previously recorded the contract
                        // review but never the terminal event, so a DT completion left the
                        // chain parked at the DT phase and W3 was unreachable. The target
                        // is the review-chain root (the same task the legacy review path
                        // names), so a re-review of a reworked delivery still binds to the
                        // root and the projection keeps one review status per root task.
                        const terminal = this.buildTerminalReviewEvent(state, t, preparedReview.record, preparedReview.review);
                        const closeout = this.runtimeCompletionCloseoutEvents(state, t, actor, closeoutContentRef);
                        return [
                            storedContractEvent({
                                type: 'contract/review-recorded',
                                chainId: t.chainId,
                                review: preparedReview.record,
                            }, t.id),
                            ...(adoption ? [storedContractEvent(adoption, null)] : []),
                            ...(terminal ? [terminal] : []),
                            ...closeout.before,
                            {
                                chainId: t.chainId, taskId, kind: 'task/completed',
                                payload: { ...handoff }, author: actor, at: Date.now(),
                            },
                            ...closeout.after,
                        ];
                    }
                    const closeout = this.runtimeCompletionCloseoutEvents(state, t, actor, closeoutContentRef);
                    return [...closeout.before, {
                            chainId: t.chainId, taskId, kind: 'task/completed',
                            payload: { ...handoff }, author: actor, at: Date.now(),
                        }, ...closeout.after];
                };
                // A new runtime completion intent needs a content-addressed artifact
                // archived and read back before the serialized completion batch. The
                // closeout boundary interrupts a live adopted-V2 attempt if it cannot
                // reference that artifact or reuse an already-persisted intent.
                const closeoutContentRef = this.contractArtifacts
                    ? await this.archiveCompletionIntent({
                        summary: handoff.summary, metadata: handoff.metadata ?? {},
                    })
                    : null;
                await this.emitBatchAfterPreflight(completionPreflight, completionBuild);
            }
            catch (error) {
                if (error instanceof UnresolvedGreen) {
                    return this.rejectCompletion(t, 'contract-v2-correctable', error.paths, `contract-v2 correctable: ${error.code} — ${error.nextAction}`, error.evidenceRefs, error.nextAction);
                }
                if (error instanceof CompletionGuardTimeout) {
                    return this.rejectCompletion(t, 'completion-guard-timeout', ['inputs'], 'contract-v2 needs-evidence: completion-guard-timeout — the final input read exceeded its deadline.', guard.runRefs.map(id => 'run:' + id), 'Check the worktree and current evidence with kanban_show and kanban_get_execution_contract. Retry the same running card after the read path recovers.');
                }
                const reason = 'contract-v2 active references or GREEN evidence changed before completed';
                if (error instanceof Error && error.message === 'contract-v2 completion intent artifact store unavailable') {
                    const target = { kind: 'task', chainId: t.chainId, taskId: t.id };
                    const live = this.activeRuntimeAttempt(this.state, target);
                    if (this.state.runtime.adoptedChains.has(t.chainId) && live) {
                        await this.interruptRuntime(live.identity, {
                            id: randomUUID(), identity: live.identity, target, code: 'runtime-unavailable', category: 'runtime-assembly',
                            source: 'gate', confidence: 'verified', detail: error.message, evidenceRefs: [],
                        });
                    }
                    throw error;
                }
                if (error instanceof Error && error.message.includes('current input binding changed before completed')) {
                    try {
                        await this.emitBatch(state => {
                            const runRefs = guard.runRefs;
                            const invalidated = runRefs.map(runRef => {
                                const run = state.contracts?.runs.get(runRef);
                                if (!run || run.chainId !== t.chainId || run.taskId !== t.id) {
                                    throw new Error('contract-v2 target run unavailable');
                                }
                                const assessment = {
                                    id: `stale-at-completion-${run.id}`,
                                    runId: run.id,
                                    category: 'stale',
                                    producer: 'system-adapter',
                                    failureObligationIds: [],
                                    authorTaskId: null,
                                    authorSessionId: run.sessionId,
                                    caseCount: null,
                                    observedFiles: run.after.inputs.map(input => input.path),
                                    evidenceRefs: [],
                                    explanation: 'Controlled inputs no longer matched the GREEN run at the serialized completion boundary.',
                                };
                                return storedContractEvent({ type: 'contract/run-assessed', chainId: run.chainId, assessment }, null);
                            });
                            return invalidated;
                        });
                    }
                    catch {
                        // The original completion error remains the authoritative fail-closed result.
                    }
                    return await this.rejectCompletion(t, 'contract-v2-input-binding-changed', ['run', 'inputs'], 'contract-v2 correctable: ' + error.message, guard.runRefs.map(runRef => `run:${runRef}`), 'Refresh the delivery commit and worktree metadata, obtain a new GREEN run, then resubmit this same task.');
                }
                if (error instanceof Error && [
                    reason,
                    'contract-v2 no-code evidence changed before completed',
                    'contract-v2 current review target changed before completed',
                ].includes(error.message) && this.snapshotSync().tasks.get(t.id)?.status === 'running') {
                    const message = error.message;
                    const code = message.includes('no-code')
                        ? 'contract-v2-no-code-evidence-changed'
                        : message.includes('review target')
                            ? 'contract-v2-current-review-target-changed'
                            : 'contract-v2-active-evidence-changed';
                    const fields = code === 'contract-v2-no-code-evidence-changed'
                        ? ['no_code_change']
                        : code === 'contract-v2-current-review-target-changed'
                            ? ['contract.currentReviewTarget']
                            : ['contract.currentRefs', 'greenRuns'];
                    return await this.rejectCompletion(t, code, fields, 'contract-v2 correctable: ' + message, guard.runRefs.map(runRef => 'run:' + runRef), code === 'contract-v2-no-code-evidence-changed'
                        ? 'Refresh no_code_change evidence against the current commit and verified runs, then resubmit.'
                        : code === 'contract-v2-current-review-target-changed'
                            ? 'Refresh the review context and current review target, then run kanban_complete dryRun before resubmitting.'
                            : 'Refresh the active contract and current GREEN evidence, then run kanban_complete dryRun before resubmitting.');
                }
                throw error;
            }
        }
        else if (t.assignee === 'p' && t.mode === 'openspec') {
            await this.emitBatch(state => {
                const current = state.tasks.get(taskId);
                if (!current || current.status !== 'running')
                    throw new Error('contract-v2 P task changed before completed');
                return [...this.proposePlanFromP(state, current, handoff),
                    { chainId: t.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author: actor, at: Date.now() }];
            });
        }
        else {
            const closeoutContentRef = this.contractArtifacts
                ? await this.archiveCompletionIntent({
                    summary: handoff.summary, metadata: handoff.metadata ?? {},
                })
                : null;
            await this.emitBatch(state => {
                const current = state.tasks.get(taskId);
                if (!current || current.status !== 'running')
                    throw new Error('contract-v2 task changed before completed');
                const closeout = this.runtimeCompletionCloseoutEvents(state, current, actor, closeoutContentRef);
                return [...closeout.before,
                    { chainId: t.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author: actor, at: Date.now() },
                    ...closeout.after];
            });
        }
        // W2/W3 完成 → 调度层互链登记（拿 page_path 机械写三方互链）。
        // The completion receipt is already durable; external linkage runs after the
        // receipt and settles its registered obligation instead of blocking the card.
        if (t.assignee === 'w' && t.mode === 'kb' && this.onTaskCompletedHook) {
            const hook = this.onTaskCompletedHook;
            void Promise.resolve().then(() => hook(taskId)).catch((error) => {
                console.error('[dsh-swarm] task completion linkage hook failed: ' + String(error));
            });
        }
        // W3 执行收尾规则：最后一个执行任务是 W3（w/kb），D(execute) 已 done 且交付证据满足，且无未终态任务时，
        // 先进入 awaiting-merge-confirm；实际合入由调度层的自动收尾执行，只有远端验证通过（或明确没有
        // D feature branch）后链才 completed。
        // 收紧判据：中间阶段（如 P done 后 W2 尚未创建）无未终态任务也不得误收链。
        // D(execute) 无产物证据 → 不进入合入请求或完成态（human 强制 complete 的 D 卡同样被拦截，防漂移被掩盖）。
        const terminal = ['done', 'archived'];
        const chain = this.state.chains.get(t.chainId);
        const chainTasks = [...this.state.tasks.values()].filter((x) => x.chainId === t.chainId);
        const openTasks = chainTasks.filter((x) => !terminal.includes(x.status));
        const dTask = openTasks.length === 0 && t.assignee === 'w' && t.mode === 'kb'
            ? this.closeoutDelivery(t.chainId, chainTasks) : undefined;
        const dDone = !!dTask;
        const dHandoff = dTask ? this.state.handoffs.get(dTask.id) : undefined;
        const dEvidenceOk = dTask ? (chain?.executionContractVersion === 2 && requiresNoCodeVerification(dHandoff)
            ? !!dHandoff && await this.verifiedNoCodeChangeDelivery(dHandoff, dTask, noCodeChangeEvidence(dHandoff)?.verificationRefs ?? [])
            : hasDeliveryEvidence(dHandoff)) : false;
        const completedEvents = this.state.events.filter((e) => e.chainId === t.chainId && e.kind === 'task/completed' && e.taskId);
        const lastTask = completedEvents.length ? this.state.tasks.get(completedEvents[completedEvents.length - 1].taskId) : undefined;
        const w3Done = !!lastTask && lastTask.assignee === 'w' && lastTask.mode === 'kb' && dDone && dEvidenceOk;
        if (chain && chain.status === 'executing' && openTasks.length === 0 && w3Done) {
            const doneHook = this.onChainExecutionDoneHook;
            if (doneHook) {
                void Promise.resolve().then(() => doneHook(t.chainId)).catch((error) => {
                    console.error('[dsh-swarm] chain execution-done hook failed: ' + String(error));
                });
            }
            // The merge request is a local durable fact; remote audit and merge run in
            // the background and remain observable through chain events.
            if (this.state.chains.get(t.chainId)?.status === 'executing') {
                try {
                    await this.requestChainMerge(t.chainId);
                }
                catch (error) {
                    // The card is completed and durable. A closeout failure is a
                    // chain-level fact that the recovery path owns; it must never turn
                    // an accepted delivery into a failed submission.
                    const detail = String(error instanceof Error ? error.message : error);
                    console.error('[dsh-swarm] chain closeout request failed chain=' + t.chainId + ': ' + detail);
                    await this.comment(t.id, '[closeout-pending] 链收尾未完成，将由恢复流程重试：' + detail, 'system');
                }
            }
        }
        return this.state.tasks.get(taskId);
    }
    /** A rework leaves more than one terminal delivery. Use the same accepted lineage as W3. */
    closeoutDelivery(chainId, tasks) {
        const deliveries = tasks.filter(task => task.assignee === 'd' && task.mode === 'execute' && task.status === 'done');
        if (deliveries.length <= 1)
            return deliveries[0];
        const published = tasks.filter(task => task.status === 'done' && task.assignee === 'w' && task.mode === 'kb'
            && this.state.contracts?.publications.get(task.id)?.phase === 'w3');
        if (published.length > 1)
            throw new Error('Ambiguous W3 publications; reconcile the final delivery before retrying closeout.');
        const selected = selectFinalDParent(this.state, chainId, published[0]?.parents ?? deliveries.map(task => task.id));
        if (!selected.ok)
            throw new Error('Closeout requires a unique reviewed delivery: ' + selected.reason + '; restore review evidence and retry.');
        return selected.finalD;
    }
    /** Request closeout for the reviewed delivery, never an earlier superseded commit. */
    async requestChainMerge(chainId) {
        const chain = await this.chainOf(chainId);
        if (chain.status !== 'executing') {
            // The merge request is a durable local fact. A concurrent closeout or a
            // replay after the request already landed must not fail the card that is
            // already completed, so the recorded request is returned instead.
            const recorded = [...this.state.events].reverse().find(event => event.chainId === chainId
                && (event.kind === 'chain/merge-requested' || event.kind === 'chain/completed'));
            if (recorded)
                return recorded;
            throw new Error('requestChainMerge requires executing chain, got: ' + chain.status);
        }
        const tasks = [...this.state.tasks.values()].filter((task) => task.chainId === chainId);
        if (tasks.some((task) => !['done', 'archived'].includes(task.status))) {
            throw new Error('requestChainMerge requires all chain tasks terminal');
        }
        const dTask = this.closeoutDelivery(chainId, tasks);
        const featureBranch = dTask ? String(this.state.handoffs.get(dTask.id)?.metadata['branch'] ?? '').trim() : '';
        if ((!dTask || !featureBranch) && resolveApprovedRepoBindings(this.state, chainId).length > 1) {
            throw new Error('Multi-repository closeout requires the completed D delivery branch; restore the approved handoff and retry.');
        }
        if (!dTask || !featureBranch) {
            if (dTask)
                await this.comment(dTask.id, '[merge-skip] no D feature branch is available; chain completed without merge', 'system');
            return this.emit({ chainId, taskId: null, kind: 'chain/completed', payload: { mergeSkipped: true }, author: 'system', at: Date.now() });
        }
        return this.emit({ chainId, taskId: null, kind: 'chain/merge-requested', payload: { dTaskId: dTask.id }, author: 'system', at: Date.now() });
    }
    /** 人工确认合入（reason 入事件流）；状态保持 awaiting，执行器成功后另发 chain/completed。 */
    async confirmMerge(chainId, reason, actor) {
        if (!can('audit-confirm', actor, null))
            throw new Error('permission denied');
        const chain = await this.chainOf(chainId);
        if (chain.status !== 'awaiting-merge-confirm')
            throw new Error('confirmMerge requires awaiting-merge-confirm chain, got: ' + chain.status);
        const detail = reason.trim();
        if (!detail)
            throw new Error('reason required');
        return this.emit({ chainId, taskId: null, kind: 'chain/merge-confirmed', payload: { reason: detail }, author: actor, at: Date.now() });
    }
    /** 合入已由 dispatcher 验证成功，完成等待确认的链。 */
    async completeChainMerge(chainId) {
        const chain = await this.chainOf(chainId);
        if (chain.status !== 'awaiting-merge-confirm')
            throw new Error('completeChainMerge requires awaiting-merge-confirm chain, got: ' + chain.status);
        const repos = resolveApprovedRepoBranchSemantics(this.state, chainId);
        const approved = resolveApprovedRepoBindings(this.state, chainId);
        if (approved.length > 1) {
            const request = [...this.state.events].reverse().find(e => e.chainId === chainId && e.kind === 'chain/merge-requested');
            const taskId = request?.payload['dTaskId'];
            const finalD = this.closeoutDelivery(chainId, [...this.state.tasks.values()].filter(task => task.chainId === chainId));
            if (!finalD || taskId !== finalD.id)
                throw new Error('Incomplete closeout: re-audit the final reviewed D delivery before retrying.');
            const active = this.state.contracts?.active.get(chainId);
            const policy = active && this.state.contracts?.policies.get(active.policyRef.id + ':' + active.policyRef.revision);
            for (const [index, repo] of approved.entries()) {
                const branches = repos[index];
                const anchor = typeof taskId === 'string' ? deliveryAnchorForRepo(this.state.runtime, taskId, repo.repoDir) : undefined;
                const mode = branches && anchor && closeoutMode(branches, anchor.worktreeDir !== anchor.repoDir);
                const stages = this.state.events.filter(e => e.chainId === chainId && e.taskId === taskId && e.author === 'system'
                    && e.kind === 'chain/closeout-stage' && e.payload['binding']?.repoDir === repo.repoDir);
                const terminal = mode === 'publish' && policy?.body.featurePushRequired ? 'remote-verified' : 'workspace-synced';
                const last = [...stages].reverse().find(e => e.payload['stage'] === terminal);
                const prior = (stage) => stages.some(e => last && e.seq < last.seq && e.payload['stage'] === stage
                    && canonicalDigest(e.payload['binding']) === canonicalDigest(last.payload['binding']));
                if (!policy || !mode || !branches || branches.repoDir !== repo.repoDir || !last || !prior('intent')
                    || !prior('audit-verified') || (mode === 'merge' && !prior('remote-verified'))) {
                    throw new Error('Incomplete closeout for ' + repo.repoDir + '; verify the delivery and retry repository closeout.');
                }
            }
        }
        return this.emit({ chainId, taskId: null, kind: 'chain/completed', payload: { mergeCompleted: true }, author: 'system', at: Date.now() });
    }
    async recordCloseoutStage(chainId, taskId, stage, binding, evidenceDigest) {
        const chain = await this.chainOf(chainId);
        const task = this.state.tasks.get(taskId);
        if (chain.status !== 'awaiting-merge-confirm' || chain.executionContractVersion !== 2
            || !task || task.chainId !== chainId || task.assignee !== 'd' || task.status !== 'done') {
            throw new Error('closeout stage requires a completed D on an awaiting V2 chain');
        }
        if (!binding.repoDir || !binding.targetBranch || !binding.worktreeDir
            || !/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(binding.deliveryCommit)
            || !/^[a-f0-9]{64}$/i.test(binding.originDigest)) {
            throw new Error('invalid closeout binding');
        }
        if (stage === 'audit-verified' && !/^[a-f0-9]{64}$/i.test(evidenceDigest ?? '')) {
            throw new Error('closeout audit requires an evidence digest');
        }
        const anchor = deliveryAnchorForRepo(this.state.runtime, taskId, binding.repoDir);
        const ordered = resolveApprovedRepoBranchSemantics(this.state, chainId);
        const index = ordered.findIndex(repo => repo.repoDir === binding.repoDir);
        const branches = ordered[index];
        const handoff = this.state.handoffs.get(taskId)?.metadata;
        const extra = handoff?.['additional_deliveries'];
        const entry = index === 0 ? handoff : Array.isArray(extra) ? extra[index - 1] : undefined;
        const metadata = entry && typeof entry === 'object' && !Array.isArray(entry)
            ? entry : undefined;
        if (ordered.length !== resolveApprovedRepoBindings(this.state, chainId).length || index < 0
            || (index > 0 && (metadata?.['repo'] !== binding.repoDir || !Array.isArray(extra) || extra.length !== ordered.length - 1))) {
            throw new Error('Closeout requires an approved repository in delivery order; restore the approved D handoff and retry.');
        }
        const branch = String(metadata?.['branch'] ?? '');
        const expected = branches ? closeoutBinding(binding.repoDir, binding.worktreeDir, binding.deliveryCommit, binding.originDigest, branches, branch) : null;
        if (!anchor || anchor.chainId !== chainId || anchor.repoDir !== binding.repoDir
            || anchor.worktreeDir !== binding.worktreeDir || anchor.branch !== branch
            || metadata?.['worktree_dir'] !== binding.worktreeDir || metadata?.['commit_hash'] !== binding.deliveryCommit
            || !expected || canonicalDigest(expected) !== canonicalDigest(binding)
            || (branches?.explicit && branch !== branches.targetBranch)) {
            throw new Error('closeout stage binding does not match the approved delivery');
        }
        if (stage === 'audit-verified' && ordered.length > 1) {
            const warning = this.state.auditWarnings.get(chainId);
            const previous = this.state.events.find(e => e.chainId === chainId && e.taskId === taskId
                && e.author === 'system' && e.kind === 'chain/closeout-stage' && e.payload['stage'] === stage
                && e.payload['evidenceDigest'] === evidenceDigest && canonicalDigest(e.payload['binding']) === canonicalDigest(binding));
            if (previous && (!warning || warning.resolvedAt !== null || warning.warnedSeq < previous.seq))
                return previous;
        }
        return this.emit({ chainId, taskId, kind: 'chain/closeout-stage', payload: { stage, binding, ...(evidenceDigest ? { evidenceDigest } : {}) }, author: 'system', at: Date.now() });
    }
    /** 链完成验收核对发警告（仅 system/dispatcher 可发）；只记录审计视图，不改变链状态。 */
    async auditWarning(chainId, evidence, actor) {
        if (actor !== 'system')
            throw new Error('permission denied: only dispatcher may raise audit warnings');
        await this.chainOf(chainId);
        return this.emit({ chainId, taskId: null, kind: 'chain/audit-warning', payload: { evidence }, author: actor, at: Date.now() });
    }
    /** 用户确认产物归属（仅 human，GUI confirm-audit action）；最终汇报仍须等 chain/completed。 */
    async confirmAudit(chainId, actor) {
        if (!can('audit-confirm', actor, null))
            throw new Error('permission denied');
        await this.chainOf(chainId);
        const audit = this.state.auditWarnings.get(chainId);
        if (!audit)
            throw new Error('no audit warning for chain: ' + chainId);
        return this.emit({ chainId, taskId: null, kind: 'chain/audit-confirmed', payload: {}, author: actor, at: Date.now() });
    }
    /** 链标题改名（仅 human，GUI）。发 chain/title-updated 事件（非状态转换）。 */
    async updateChainTitle(chainId, title, actor) {
        if (!can('update-title', actor, null))
            throw new Error('permission denied');
        const chain = await this.chainOf(chainId);
        const next = title.trim();
        if (!next)
            throw new Error('title required');
        if (next.length > 60)
            throw new Error('title too long');
        await this.emit({ chainId, taskId: chain.rootTaskId, kind: 'chain/title-updated', payload: { from: chain.title, to: next }, author: actor, at: Date.now() });
        return { ...chain, title: next };
    }
    /** 整链硬删除（含其下全部角色卡/规格卡事件；仅 human，GUI 二次确认）。物理 purge 事件行，不可恢复。 */
    async deleteChain(chainId, actor) {
        if (!can('delete-chain', actor, null))
            throw new Error('permission denied');
        if (!this.store.purge)
            throw new Error('event store does not support purge');
        const pending = this.emitQueue.then(() => this.withExclusiveWrite(async () => {
            this.state = this.snapshotSync();
            this.assertWritableChain(chainId);
            if (!this.state.chains.has(chainId))
                throw new Error('unknown chain: ' + chainId);
            await this.store.purge((ev) => ev.chainId === chainId);
            this.state = project(this.store.readAllSync());
            this.projectedOffset = this.store.consumedOffset?.() ?? 0;
        }));
        this.emitQueue = pending.catch(() => { });
        await pending;
    }
    async renameTask(taskId, title, actor) {
        if (!can('update-title', actor, null))
            throw new Error('permission denied');
        const task = await this.taskOf(taskId);
        const next = title.trim();
        if (!next)
            throw new Error('title required');
        if (next.length > 60)
            throw new Error('title too long');
        await this.emit({ chainId: task.chainId, taskId, kind: 'task/renamed', payload: { from: task.title, to: next }, author: actor, at: Date.now() });
        return { ...task, title: next };
    }
    async blockTask(taskId, reason, actor, opts = {}) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('block', actor, t, opts))
            throw new Error('permission denied');
        if (!reason.trim())
            throw new Error('block reason required');
        // A stale reclaim is only sound while the last heartbeat is also the newest
        // host-activity fact. A claim or attempt start that came after it proves the
        // card is running again, so the reclaim would kill a freshly started attempt.
        // The guard lives here rather than in the watchdog because a host may still
        // run an older watchdog build, and this invariant holds for every caller.
        if (actor === 'system' && STALE_RECLAIM_REASON.test(reason) && this.staleReclaimUnsound(taskId, t)) {
            return t;
        }
        // Without a signed fact the historical write path is preserved unchanged.
        // S2 migrates each write site to pass its own fact; nothing is backfilled.
        if (!opts.fact) {
            await this.emit(this.blockedEvent(t, reason, actor, undefined, opts.rejectedHandoff ? { rejectedHandoff: opts.rejectedHandoff } : undefined));
            return this.state.tasks.get(taskId);
        }
        const fact = opts.fact;
        const kind = failureEventKind(fact);
        // Legacy chains keep their historical write path: the new authority is
        // only wired into V2 adopted chains, and historical events are never
        // rewritten.
        if (kind === 'task/blocked') {
            await this.emit(this.blockedEvent(t, reason, actor, fact));
        }
        else if (kind === 'task/completion-rejected') {
            await this.emit({
                chainId: t.chainId, taskId, kind: 'task/completion-rejected',
                payload: {
                    code: fact.code, fields: [], reason, attempt: 0, evidenceRefs: [],
                    nextAction: fact.nextAction || 'Correct the listed fields and call kanban_complete again on this same task.',
                    failureFact: fact,
                },
                author: actor, at: Date.now(),
            });
        }
        else if (!this.state.runtime.adoptedChains.has(t.chainId)) {
            await this.emit(this.blockedEvent(t, reason, actor));
        }
        else {
            const target = { kind: 'task', chainId: t.chainId, taskId };
            const current = this.state.runtime.currentByTarget.get(runtimeTargetKey(target));
            const identity = current?.attemptId
                ? [...this.state.runtime.attempts.values()].find(value => value.identity.attemptId === current.attemptId
                    && value.identity.roundId === current.roundId
                    && runtimeTargetKey(value.identity.target) === runtimeTargetKey(target))?.identity ?? null
                : null;
            await this.interruptRuntime(identity, {
                id: randomUUID(), identity, target,
                code: interruptionCodeOf(fact), category: fact.category,
                source: interruptionSourceOf(fact), confidence: fact.confidence,
                detail: reason, evidenceRefs: [],
            });
        }
        return this.state.tasks.get(taskId);
    }
    /** Apply one authenticated blocked-task disposition after exact Host quiescence. */
    async applyBlockedDisposition(input, authority) {
        if (!this.runtimeBlockedDispositionVerifier?.(authority)) {
            return { ok: false, code: 'permission-denied', detail: 'verified V2 blocked-disposition control is required' };
        }
        let target;
        try {
            target = validateRuntimeTarget(authority.target);
        }
        catch (error) {
            return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
        }
        const reason = input.reason.trim();
        if (target.kind !== 'task' || target.taskId !== input.taskId || authority.taskId !== input.taskId
            || authority.requestId !== input.requestId || authority.expectedBlockEpochId !== input.expectedBlockEpochId
            || authority.disposition !== input.disposition || authority.reason.trim() !== reason
            || authority.controlRef !== `blocked-disposition:${input.requestId}` || !authority.peerId.trim()
            || !authority.ownerSessionId.trim() || !reason) {
            return { ok: false, code: 'permission-denied', detail: 'blocked-disposition authority does not match the request' };
        }
        if (input.disposition !== 'continue') {
            return { ok: false, code: 'condition-unverified', detail: `the ${input.disposition} disposition has no verified production condition adapter yet` };
        }
        const actionDigest = runtimeBlockedDispositionActionDigest({
            requestId: input.requestId, target, blockEpochId: input.expectedBlockEpochId,
            disposition: input.disposition, reason, peerId: authority.peerId,
        });
        if (authority.actionDigest !== actionDigest) {
            return { ok: false, code: 'permission-denied', detail: 'blocked-disposition action digest mismatch' };
        }
        let failure = null;
        let candidateRoundId = null;
        const emitted = await this.emitBatch(state => {
            const requestEvent = state.events.find(event => event.kind === 'task/unblocked'
                && isPlainRecord(event.payload['runtimeDisposition'])
                && event.payload['runtimeDisposition']['requestId'] === input.requestId);
            if (requestEvent && isPlainRecord(requestEvent.payload['runtimeDisposition'])) {
                const prior = requestEvent.payload['runtimeDisposition'];
                if (prior.actionDigest !== actionDigest || prior.blockEpochId !== input.expectedBlockEpochId
                    || prior.target.kind !== target.kind || prior.target.chainId !== target.chainId
                    || prior.target.kind !== 'task' || prior.target.taskId !== target.taskId) {
                    failure = { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different disposition' };
                    return null;
                }
                candidateRoundId = prior.roundId;
                return null;
            }
            const task = state.tasks.get(input.taskId);
            const chain = task ? state.chains.get(task.chainId) : undefined;
            const adopted = task ? state.runtime.adoptedChains.get(task.chainId) : undefined;
            if (!task || !chain || task.chainId !== target.chainId || chain.executionContractVersion !== 2
                || adopted?.blockedDispositionVersion !== 1 || task.status !== 'blocked') {
                failure = { ok: false, code: 'unavailable', detail: 'task is not a blocked new-protocol V2 target' };
                return null;
            }
            if (chain.status === 'blocked') {
                failure = {
                    ok: false, code: 'condition-unverified',
                    detail: 'the chain is blocked and requires its formal human disposition (reopen the chain first)',
                };
                return null;
            }
            if (chain.status !== 'executing') {
                failure = { ok: false, code: 'unavailable', detail: `chain is ${chain.status}; blocked disposition is unavailable` };
                return null;
            }
            if (authority.ownerSessionId !== chain.ownerSessionId) {
                failure = { ok: false, code: 'permission-denied', detail: 'blocked-disposition owner does not match the chain' };
                return null;
            }
            const blockEvent = [...state.events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
            const epoch = blockEvent && isPlainRecord(blockEvent.payload['blockEpoch']) ? blockEvent.payload['blockEpoch'] : undefined;
            if (!blockEvent || !epoch || epoch['id'] !== input.expectedBlockEpochId || authority.blockEpochId !== epoch['id']) {
                failure = { ok: false, code: 'stale-block', detail: 'the task has a different current blocked epoch' };
                return null;
            }
            const pendingRevisionId = pendingRevision(state, task);
            if (pendingRevisionId) {
                failure = {
                    ok: false, code: 'condition-unverified',
                    detail: `Revision ${pendingRevisionId} awaits Ask Me approval in the owning top-level session`
                        + (chain.ownerSessionId ? ` (${chain.ownerSessionId})` : '')
                        + `. Ordinary continuation cannot approve it; call kanban_approve_tdd_revision(${pendingRevisionId}) `
                        + 'in that session to approve or decline the amendment, or leave the D card blocked.',
                };
                return null;
            }
            const permittedKind = recoveryAdapter(state, task, blockEvent);
            const expectedConditionKind = permittedKind === 'runtime-environment-continue-requested'
                ? 'runtime-environment-continue-requested'
                : permittedKind === 'runtime-stale-reclaimed'
                    ? 'runtime-stale-reclaimed'
                    : permittedKind === 'runtime-checklist-recheck-resolved'
                        ? 'runtime-checklist-recheck-resolved'
                        : permittedKind === 'runtime-review-conclusion-void'
                            ? 'runtime-review-conclusion-void'
                            : permittedKind === 'runtime-budget-window-release'
                                ? 'runtime-budget-window-release'
                                : permittedKind === 'runtime-author-disposition-release'
                                    ? 'runtime-author-disposition-release'
                                    : permittedKind === 'ocr-preflight-available'
                                        ? 'ocr-preflight-available'
                                        : null;
            if (!expectedConditionKind || authority.condition?.kind !== expectedConditionKind) {
                failure = { ok: false, code: 'condition-unverified', detail: 'the blocked condition proof does not match the signed recovery adapter' };
                return null;
            }
            const conditionValid = authority.condition
                ? authority.condition.kind === 'ocr-preflight-available'
                    ? matchesPersistedOcrCondition(state, task, blockEvent, authority.condition)
                    : authority.condition.kind === 'runtime-environment-continue-requested'
                        ? matchesPersistedEnvironmentCondition(task, blockEvent, authority.condition)
                        : authority.condition.kind === 'runtime-checklist-recheck-resolved'
                            ? matchesPersistedChecklistCondition(state, task, blockEvent, authority.condition)
                            : authority.condition.kind === 'runtime-review-conclusion-void'
                                ? matchesPersistedReviewConclusionCondition(task, blockEvent, authority.condition)
                                : authority.condition.kind === 'runtime-author-disposition-release'
                                    ? matchesPersistedAuthorDispositionCondition(task, blockEvent, authority.condition)
                                    : authority.condition.kind === 'runtime-budget-window-release'
                                        ? matchesPersistedBudgetWindowCondition(task, blockEvent, authority.condition)
                                        : matchesPersistedStaleReclaimCondition(state, task, blockEvent, authority.condition)
                : false;
            if (!conditionValid || !this.runtimeBlockedDispositionVerifier?.(authority, state)) {
                failure = { ok: false, code: 'condition-unverified', detail: 'the blocked condition proof is missing or no longer current' };
                return null;
            }
            const epochIdentity = epoch['identity'] === null ? null : validateRuntimeIdentity(epoch['identity']);
            if ((authority.previousIdentity === null) !== (epochIdentity === null)
                || (epochIdentity && (!authority.previousIdentity
                    || runtimeAttemptKey(authority.previousIdentity) !== runtimeAttemptKey(epochIdentity)))) {
                failure = { ok: false, code: 'stale-block', detail: 'the blocked epoch owner changed' };
                return null;
            }
            const targetKey = runtimeTargetKey(target);
            const current = state.runtime.currentByTarget.get(targetKey);
            const previousRoundId = current?.roundId ?? null;
            let attempt;
            if (epochIdentity) {
                attempt = state.runtime.attempts.get(runtimeAttemptKey(epochIdentity));
                if (!current || current.roundId !== epochIdentity.roundId || current.attemptId !== epochIdentity.attemptId || !attempt) {
                    failure = { ok: false, code: 'stale-block', detail: 'the blocked runtime owner is no longer current' };
                    return null;
                }
                if (authority.quiescence.kind !== 'host-agent'
                    || authority.quiescence.evidence.sessionId !== epochIdentity.sessionId
                    || authority.quiescence.evidence.agentId !== epochIdentity.sessionId
                    || authority.quiescence.evidence.liveDescendantAgentIds.length > 0) {
                    failure = { ok: false, code: 'activity-unknown', detail: 'the exact blocked runtime owner has no verified quiescence evidence' };
                    return null;
                }
            }
            else {
                if (authority.quiescence.kind !== 'never-launched' || authority.quiescence.sessionId !== task.sessionId
                    || hasTaskRuntimeHistory(state, task)) {
                    failure = { ok: false, code: 'activity-unknown', detail: 'absence of a runtime attempt does not prove that the Host never launched this task' };
                    return null;
                }
            }
            const roundId = nid('r');
            candidateRoundId = roundId;
            const receipt = {
                ...authority,
                target,
                blockEpochId: String(epoch['id']),
                blockedSeq: blockEvent.seq,
                previousRoundId,
                roundId,
                reasonDigest: canonicalDigest(reason),
                quiescenceDigest: runtimeBlockedDispositionQuiescenceDigest(authority.quiescence),
            };
            const events = [];
            if (attempt && (attempt.status === 'reserved' || attempt.status === 'active')) {
                events.push({
                    chainId: task.chainId,
                    taskId: task.id,
                    kind: 'runtime/attempt-ended',
                    payload: {
                        identity: epochIdentity, outcome: 'cancelled',
                        failure: { code: 'blocked-disposition', category: 'environment-unavailable', detail: 'Host activity was quiesced for a human continuation.' },
                        evidenceRefs: [`blocked-epoch:${epoch['id']}`, `host-agent:${authority.quiescence.kind === 'host-agent' ? authority.quiescence.evidence.agentId : ''}`],
                    },
                    author: 'system', at: Date.now(),
                });
            }
            events.push({
                chainId: task.chainId,
                taskId: task.id,
                kind: 'task/unblocked',
                payload: {
                    reason, disposition: input.disposition, blockedSeq: blockEvent.seq, blockEpochId: epoch['id'],
                    runtimeDisposition: receipt,
                },
                author: 'system', at: Date.now(),
            });
            events.push({
                chainId: task.chainId,
                taskId: task.id,
                kind: 'runtime/round-opened',
                payload: {
                    target, roundId, previousRoundId,
                    cause: previousRoundId === null ? 'initial' : 'blocked-disposition',
                    controlRef: authority.controlRef, policySnapshot: copyRuntimePolicy(adopted),
                },
                author: 'system', at: Date.now(),
            });
            return events;
        });
        if (failure)
            return failure;
        if (candidateRoundId)
            return { ok: true, roundId: candidateRoundId, disposition: input.disposition };
        if (emitted)
            return { ok: false, code: 'unavailable', detail: 'blocked-disposition transaction did not resolve its round' };
        return { ok: false, code: 'unavailable', detail: 'blocked-disposition transaction did not produce a round' };
    }
    async unblockTask(taskId, input, actor) {
        // String callers are retained for direct service/test compatibility only.
        // Production entries (HTTP and kanban_unblock) require an explicit disposition.
        return this.unblockTaskWithDisposition(taskId, typeof input === 'string' ? { disposition: 'continue', reason: input } : input, actor);
    }
    /** Human release of a blocked task. Disposition states what the human changed;
     *  the reason remains the audit note. Block count has no automatic threshold. */
    async unblockTaskWithDisposition(taskId, input, actor) {
        const request = input;
        if (typeof request === 'string')
            input = { disposition: 'continue', reason: request };
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('unblock', actor, t))
            throw new Error('permission denied');
        if (this.state.chains.get(t.chainId)?.executionContractVersion === 2
            && this.state.runtime.adoptedChains.get(t.chainId)?.deliveryAnchorVersion === 1) {
            throw new Error('verified V2 blocked disposition control is unavailable');
        }
        if (t.status !== 'blocked')
            throw new Error(`task is ${t.status}; only a blocked task can be released`);
        if (!['continue', 'external-fixed', 'redirect'].includes(input.disposition))
            throw new Error('unsupported disposition');
        const why = input.reason.trim();
        if (!why)
            throw new Error('reason required');
        const block = [...this.state.events].reverse().find(event => event.taskId === taskId && event.kind === 'task/blocked');
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/unblocked', payload: {
                reason: why, disposition: input.disposition,
                ...(block ? { blockedSeq: block.seq, blockReason: String(block.payload['reason'] ?? '') } : {}),
            }, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
    }
    /** Explicit human replacement of an abandoned blocked task. The source task is
     *  archived and points at its one replacement; retries return the same link. */
    async replaceBlockedTask(taskId, reason, actor) {
        if (actor !== 'human')
            throw new Error('permission denied');
        const why = reason.trim();
        if (!why)
            throw new Error('replacement reason required');
        const source = this.state.tasks.get(taskId);
        if (!source)
            throw new Error('unknown task: ' + taskId);
        if (this.state.chains.get(source.chainId)?.executionContractVersion === 2
            && this.state.runtime.adoptedChains.get(source.chainId)?.deliveryAnchorVersion === 1) {
            throw new Error('verified V2 blocked disposition control is unavailable');
        }
        if (source.replacedByTaskId) {
            const existing = this.state.tasks.get(source.replacedByTaskId);
            if (existing)
                return existing;
        }
        const existingReplacement = [...this.state.tasks.values()].find(task => task.replacementOfTaskId === source.id);
        if (existingReplacement)
            return existingReplacement;
        if (source.status !== 'blocked')
            throw new Error(`task is ${source.status}; only a blocked task can be abandoned and rebuilt`);
        const block = [...this.state.events].reverse().find(event => event.taskId === source.id && event.kind === 'task/blocked');
        if (!block)
            throw new Error('replaceBlockedTask requires a currently blocked task');
        const replacement = {
            id: nid('t'), chainId: source.chainId, title: source.title,
            body: [source.body, '', '## 重建来源',
                `原卡 ${source.id} 已由人工放弃并归档。重建原因：${why}`,
                '继续承担同一父任务与合同；不得改动原卡的已批准范围。'].join('\n'),
            assignee: source.assignee, status: 'todo', mode: source.mode, priority: source.priority,
            parents: [...source.parents], children: [], createdBy: 'auto', attempts: 0, heartbeats: [],
            sessionId: '', reworkOfTaskId: source.reworkOfTaskId ?? null,
            reworkReviewTaskId: source.reworkReviewTaskId,
            resumeSessionId: null, reviewAttempt: source.reviewAttempt, reviewStatus: source.reviewStatus,
            capabilities: source.capabilities ?? null, replacementOfTaskId: source.id,
        };
        replacement.sessionId = 'kbn-' + replacement.id;
        // The duplicate check and write run inside the serialized event queue. A
        // double click therefore returns the first replacement instead of creating
        // a second card.
        const emitted = await this.emitBatch(state => {
            const current = state.tasks.get(taskId);
            if (!current)
                return null;
            if (current.replacedByTaskId)
                return null;
            if (current.status !== 'blocked')
                return null;
            return [
                this.abandonedArchiveEvent(current, replacement.id, why, block, actor),
                { chainId: current.chainId, taskId: replacement.id, kind: 'task/created', payload: { ...replacement }, author: actor, at: Date.now() },
            ];
        });
        if (!emitted) {
            const concurrent = [...this.state.tasks.values()].find(task => task.replacementOfTaskId === taskId);
            if (concurrent)
                return concurrent;
            throw new Error('replacement batch was not written');
        }
        return this.state.tasks.get(replacement.id);
    }
    async heartbeat(taskId, actor, opts = {}) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('heartbeat', actor, t, opts))
            throw new Error('permission denied');
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/heartbeat', payload: {}, author: actor, at: Date.now() });
        return structuredClone(this.state.tasks.get(taskId));
    }
    /** 标记任务失败（runner 异常/心跳超时回收）；投影递增 attempts（infra 瞬时错误不计数）。重试由调度器重派。 */
    async failTask(taskId, reason, actor, opts = {}) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (actor !== 'system')
            throw new Error('permission denied: only dispatcher may fail tasks');
        if (!reason.trim())
            throw new Error('fail reason required');
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/failed', payload: { reason, infra: opts.infra ?? false }, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
    }
    async comment(taskId, body, actor, opts = {}) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('comment', actor, t, opts))
            throw new Error('permission denied');
        return this.emit({ chainId: t.chainId, taskId, kind: 'task/commented', payload: { body }, author: actor, at: Date.now() });
    }
    async archiveTask(taskId, actor) {
        const initial = this.state.tasks.get(taskId);
        if (!initial)
            throw new Error('unknown task: ' + taskId);
        if (!can('archive', actor, initial))
            throw new Error('permission denied');
        await this.emitBatch(state => {
            const current = state.tasks.get(taskId);
            if (!current)
                throw new Error('unknown task: ' + taskId);
            if (!can('archive', actor, current))
                throw new Error('permission denied');
            // A blocked card has an explicit human disposition protocol. Archiving it
            // through the generic path would silently bypass the replacement and audit.
            if (current.status === 'blocked') {
                throw new Error('a blocked task must be released through its disposition; choose abandon to archive and rebuild');
            }
            if (runtimeTerminalReviewGate(state, current)) {
                throw new Error('review card carries the current rework-limit phase gate; continue that gate before archiving');
            }
            return [{ chainId: current.chainId, taskId, kind: 'task/archived', payload: {}, author: actor, at: Date.now() }];
        });
        return this.state.tasks.get(taskId);
    }
    /** 仅 draft 规格卡可挂附件（V 挂清单附件（/openspec: 建链）/ human GUI 上传）。 */
    async addSpecCardAttachment(cardId, attachment, actor, idempotencyKey) {
        const card = this.state.specCards.get(cardId);
        if (!card)
            throw new Error('unknown spec card: ' + cardId);
        if (!can('spec-attach', actor, null))
            throw new Error('permission denied');
        if (idempotencyKey) {
            await this.emitBatch((state) => {
                const current = state.specCards.get(cardId);
                const chain = current ? state.chains.get(current.chainId) : undefined;
                if (!current || !chain || !this.matchesPlanningCardWrite(state, chain, idempotencyKey)) {
                    throw new Error('v2 acceptance attachment idempotency key does not match its chain');
                }
                if (current.attachments.some(existing => canonicalDigest(existing) === canonicalDigest(attachment)))
                    return null;
                if (current.status !== 'draft')
                    throw new Error('spec card not editable');
                const updated = { ...current, attachments: [...current.attachments, attachment] };
                return [{ chainId: current.chainId, taskId: null, kind: 'spec-card/edited', payload: { ...updated }, author: actor, at: Date.now() }];
            });
            return structuredClone(this.state.specCards.get(cardId));
        }
        if (card.status !== 'draft')
            throw new Error('spec card not editable');
        const updated = { ...card, attachments: [...card.attachments, attachment] };
        await this.emit({ chainId: card.chainId, taskId: null, kind: 'spec-card/edited', payload: { ...updated }, author: actor, at: Date.now() });
        return updated;
    }
    /** 评审事件（交付质量链）：recordReview 记录评审卡结论并更新被评审任务 reviewStatus。
     *  actor 必须 system（V/角色不可伪造评审结论）；verdict=pass → review/passed，否则 review/failed。
     *  投影（projection.ts）据事件更新 target.reviewStatus（passed/failed）。 */
    async recordReview(reviewTaskId, targetTaskId, evidence, actor) {
        if (actor !== 'system')
            throw new Error('permission denied: only dispatcher may record review');
        const t = this.state.tasks.get(targetTaskId);
        if (!t)
            throw new Error('unknown target task: ' + targetTaskId);
        const kind = evidence.verdict === 'pass' ? 'review/passed' : 'review/failed';
        return this.emit({ chainId: t.chainId, taskId: reviewTaskId, kind, payload: { reviewTaskId, targetTaskId, evidence }, author: actor, at: Date.now() });
    }
    /** 评审超限放弃：review/gave-up（含证据链信息）。仅 system。 */
    async reviewGaveUp(reviewTaskId, targetTaskId, reason, actor) {
        if (actor !== 'system')
            throw new Error('permission denied: only dispatcher may give up review');
        const t = this.state.tasks.get(targetTaskId);
        if (!t)
            throw new Error('unknown target task: ' + targetTaskId);
        return this.emit({ chainId: t.chainId, taskId: reviewTaskId, kind: 'review/gave-up', payload: { reviewTaskId, targetTaskId, reason }, author: actor, at: Date.now() });
    }
    /** 人工恢复被 blocked 的链（2026-09-15 恢复能力）：仅 human；fail-closed 只接受 blocked。
     *  发 chain/reopened（状态机 blocked → executing），并向链末锚点卡写 [recovery] 审计评论（禁止静默恢复）。 */
    async reopenChain(chainId, reason, actor) {
        if (!can('reopen-chain', actor, null))
            throw new Error('permission denied: only human may reopen chain');
        const chain = await this.chainOf(chainId);
        if (chain.status !== 'blocked')
            throw new Error('reopenChain requires blocked chain, got: ' + chain.status);
        if (!reason || !reason.trim())
            throw new Error('reason required');
        const ev = await this.emit({ chainId, taskId: null, kind: 'chain/reopened', payload: { reason }, author: actor, at: Date.now() });
        const anchor = [...this.state.tasks.values()].filter((t) => t.chainId === chainId).at(-1);
        if (anchor)
            await this.comment(anchor.id, `[recovery] 人工恢复：链 ${chainId} 由 blocked 恢复为 executing（reason: ${reason}）`, actor);
        return ev;
    }
    /**
     * Open the chain-level human acceptance for a DT-accepted delivery.
     *
     * The chain enters `awaiting-human-acceptance`, which is a planned state
     * and not a blocked task. The candidate binds the acceptance to the exact
     * final D delivery and the DT review that accepted it, so a later candidate
     * change invalidates the acceptance.
     */
    async requestHumanAcceptance(input, actor) {
        if (!can('request-acceptance', actor, null)) {
            throw new Error('permission denied: only the dispatcher may request a human acceptance');
        }
        const candidate = structuredClone(input.candidate);
        if (candidate.chainId !== input.chainId) {
            throw new Error('acceptance candidate chain mismatch');
        }
        if (!candidate.scenarios.length) {
            throw new Error('acceptance request requires at least one scenario');
        }
        if (canonicalDigest(candidate.scenarios)
            !== canonicalDigest(this.expectedAcceptanceScenarios(this.state, input.chainId))) {
            throw new Error('acceptance candidate scenarios do not match the approved human scenarios');
        }
        // The candidate must name a delivery that really is the current final D
        // and was really accepted by the DT review. A candidate for a card that
        // is still running, or for a delivery no DT accepted, is refused.
        const finalD = this.state.tasks.get(candidate.finalDTaskId);
        if (!finalD || finalD.chainId !== input.chainId
            || finalD.assignee !== 'd' || finalD.mode !== 'execute') {
            throw new Error('acceptance candidate must name a D delivery of this chain');
        }
        if (finalD.status !== 'done' && finalD.status !== 'archived') {
            throw new Error('acceptance candidate must name a completed D delivery');
        }
        const activeRefs = this.state.contracts?.active.get(input.chainId);
        const acceptedReviews = [...(this.state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted'
            && review.target.kind === 'delivery'
            && review.target.taskId === candidate.finalDTaskId
            && canonicalDigest(review.target.policyRef) === canonicalDigest(activeRefs?.policyRef)
            && canonicalDigest(review.target.planRef) === canonicalDigest(activeRefs?.planRef));
        if (acceptedReviews.length !== 1 || acceptedReviews[0]?.reviewTaskId !== candidate.dtReviewTaskId) {
            throw new Error('acceptance candidate must name a DT review that accepted the delivery');
        }
        const acceptedReview = acceptedReviews[0];
        if (acceptedReview.target.kind !== 'delivery' || !candidate.codeDigest
            || candidate.codeDigest !== acceptedReview.target.codeDigest) {
            throw new Error('acceptance candidate code digest does not match the accepted DT delivery');
        }
        if (!activeRefs?.planRef || candidate.candidateDigest !== canonicalDigest({
            finalDTaskId: candidate.finalDTaskId,
            dtReviewTaskId: candidate.dtReviewTaskId,
            codeDigest: candidate.codeDigest,
            policyRef: activeRefs.policyRef,
            planRef: activeRefs.planRef,
        })) {
            throw new Error('acceptance candidate digest does not bind its DT-reviewed code and active contract');
        }
        let replay;
        const events = await this.emitBatch(state => {
            const previousCandidate = state.acceptances?.candidates.get(input.chainId);
            if (previousCandidate && candidate.round <= previousCandidate.round) {
                if (canonicalDigest(candidate) === canonicalDigest(previousCandidate)) {
                    replay = [...state.events].reverse().find(event => event.chainId === input.chainId
                        && event.kind === 'acceptance/requested'
                        && canonicalDigest(event.payload['candidate']) === canonicalDigest(candidate));
                    if (replay)
                        return null;
                }
                throw new Error('acceptance candidate round must advance beyond the current round');
            }
            const currentDelivery = state.tasks.get(candidate.finalDTaskId);
            if (!currentDelivery || currentDelivery.chainId !== input.chainId
                || currentDelivery.assignee !== 'd' || currentDelivery.mode !== 'execute'
                || (currentDelivery.status !== 'done' && currentDelivery.status !== 'archived')) {
                throw new Error('acceptance candidate delivery changed before request commit');
            }
            const currentRefs = state.contracts?.active.get(input.chainId);
            const currentReviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted' && review.target.kind === 'delivery'
                && review.target.taskId === candidate.finalDTaskId
                && canonicalDigest(review.target.policyRef) === canonicalDigest(currentRefs?.policyRef)
                && canonicalDigest(review.target.planRef) === canonicalDigest(currentRefs?.planRef));
            if (currentReviews.length !== 1 || currentReviews[0]?.reviewTaskId !== candidate.dtReviewTaskId
                || currentReviews[0]?.target.kind !== 'delivery'
                || currentReviews[0].target.codeDigest !== candidate.codeDigest) {
                throw new Error('acceptance candidate became stale or ambiguous before request commit');
            }
            const currentDigest = currentRefs?.planRef ? canonicalDigest({
                finalDTaskId: candidate.finalDTaskId, dtReviewTaskId: candidate.dtReviewTaskId,
                codeDigest: candidate.codeDigest, policyRef: currentRefs.policyRef, planRef: currentRefs.planRef,
            }) : '';
            if (currentDigest !== candidate.candidateDigest) {
                throw new Error('acceptance candidate contract or scenarios changed before request commit');
            }
            if (canonicalDigest(candidate.scenarios)
                !== canonicalDigest(this.expectedAcceptanceScenarios(state, input.chainId))) {
                throw new Error('acceptance candidate scenarios changed before request commit');
            }
            const batch = [];
            const openBatch = (state.acceptances?.batches.get(input.chainId) ?? []).find(value => value.round < candidate.round && (value.closedAt === undefined || value.closedAt === null));
            if (openBatch) {
                let lineage = currentDelivery;
                const visited = new Set();
                while (lineage && !visited.has(lineage.id) && lineage.id !== openBatch.reworkTaskId) {
                    visited.add(lineage.id);
                    lineage = lineage.reworkOfTaskId ? state.tasks.get(lineage.reworkOfTaskId) : undefined;
                }
                if (lineage?.id !== openBatch.reworkTaskId) {
                    throw new Error('acceptance request cannot close an open issue batch before its rework delivery is DT-accepted');
                }
                batch.push({
                    chainId: input.chainId, taskId: null, kind: 'acceptance/batch-closed',
                    payload: { batchId: openBatch.batchId, chainId: input.chainId, closedAt: Date.now() },
                    author: actor, at: Date.now(),
                });
            }
            if (hasDeliverySuccessor(state, input.chainId, currentDelivery)) {
                throw new Error('acceptance candidate must name the current final D delivery');
            }
            batch.push({
                chainId: input.chainId, taskId: null, kind: 'acceptance/requested',
                payload: { candidate }, author: actor, at: Date.now(),
            });
            return batch;
        });
        if (!events?.length) {
            if (replay)
                return replay;
            throw new Error('acceptance request was not committed');
        }
        return events[events.length - 1];
    }
    w3AdmissionBlockerOf(state, task) {
        if (state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion !== 1
            || task.assignee !== 'w' || task.mode !== 'kb')
            return null;
        if (state.chains.get(task.chainId)?.status !== 'executing')
            return 'W3 chain is not executing';
        const receipts = [...state.runtime.phaseCards.values()].filter(receipt => receipt.target.chainId === task.chainId && receipt.taskId === task.id
            && receipt.assignee === 'w' && receipt.mode === 'kb');
        if (receipts.length !== 1)
            return 'W3 admission receipt is unavailable or ambiguous';
        const receipt = receipts[0];
        if (receipt.target.phase === 'w2')
            return null;
        if (receipt.target.phase !== 'w3')
            return 'W3 admission receipt has an invalid phase';
        if (task.parents.length !== 1)
            return 'W3 task does not identify one final delivery parent';
        const blocker = this.checkHumanAcceptanceForW3(task.chainId, task.parents[0], state);
        if (blocker)
            return blocker;
        const candidate = state.acceptances?.candidates.get(task.chainId);
        const acceptance = state.acceptances?.acceptances.get(task.chainId);
        const applies = candidate && acceptance && acceptanceAppliesTo(acceptance, candidate);
        if (receipt.acceptanceCandidateDigest !== (applies ? candidate.candidateDigest : null)
            || receipt.acceptanceRound !== (applies ? acceptance.round : null)) {
            return 'W3 acceptance changed since the card was admitted';
        }
        return null;
    }
    /**
     * Check whether W3 may be created for this chain.
     *
     * A chain without mandatory human scenarios has no gate at all and is
     * admitted by the approved contract alone. A chain with scenarios needs a
     * recorded acceptance that still applies to the current candidate.
     */
    checkHumanAcceptanceForW3(chainId, finalDTaskId, state = this.state) {
        // The human scenarios come from the approved contract, not from whether a
        // candidate happens to have been requested. A chain whose contract leaves
        // mandatory work to a person is gated even before the candidate is opened,
        // so W3 can never be created ahead of the human.
        const contractScenarios = this.expectedAcceptanceScenarios(state, chainId);
        if (contractScenarios.length === 0)
            return null;
        const index = state.acceptances;
        const candidate = index?.candidates.get(chainId);
        if (!candidate) {
            return 'the approved contract has mandatory human scenarios, so the chain must wait for a human acceptance before W3 may be created';
        }
        if (canonicalDigest(candidate.scenarios)
            !== canonicalDigest(this.expectedAcceptanceScenarios(state, chainId))) {
            return 'the acceptance candidate does not cover every approved human scenario';
        }
        const acceptance = index?.acceptances.get(chainId);
        if (!acceptance) {
            return 'the chain is awaiting human acceptance before W3 may be created';
        }
        if (!acceptanceAppliesTo(acceptance, candidate)) {
            return 'the recorded human acceptance does not apply to the current candidate';
        }
        if (state.runtime.adoptedChains.has(chainId)
            && !validAcceptanceHumanSource(acceptance.source, 'pass', acceptancePassActionDigest({
                chainId, round: acceptance.round, candidateDigest: acceptance.candidateDigest,
                results: acceptance.results,
            }))) {
            return 'the recorded human acceptance has no authenticated source bound to its results';
        }
        if (candidate.finalDTaskId !== finalDTaskId) {
            return 'the recorded human acceptance belongs to a different final delivery';
        }
        if (!candidate.codeDigest)
            return 'the acceptance candidate has no DT-reviewed code digest';
        const active = state.contracts?.active.get(chainId);
        const acceptedReviews = [...(state.contracts?.reviews.values() ?? [])].filter(review => review.reasonKind === 'accepted'
            && review.target.kind === 'delivery' && review.target.taskId === candidate.finalDTaskId
            && review.target.codeDigest === candidate.codeDigest
            && canonicalDigest(review.target.policyRef) === canonicalDigest(active?.policyRef)
            && canonicalDigest(review.target.planRef) === canonicalDigest(active?.planRef));
        if (acceptedReviews.length !== 1 || acceptedReviews[0]?.reviewTaskId !== candidate.dtReviewTaskId) {
            return 'the acceptance candidate no longer matches the unique current DT-reviewed code and contract';
        }
        if (!active?.planRef || candidate.candidateDigest !== canonicalDigest({
            finalDTaskId: candidate.finalDTaskId,
            dtReviewTaskId: candidate.dtReviewTaskId,
            codeDigest: candidate.codeDigest,
            policyRef: active.policyRef,
            planRef: active.planRef,
        }))
            return 'the acceptance candidate digest does not bind the current DT-reviewed code and contract';
        return null;
    }
    /** A candidate cannot be accepted while any submitted issue batch is awaiting its rework review. */
    assertNoOpenAcceptanceIssueBatch(state, chainId) {
        const open = (state.acceptances?.batches.get(chainId) ?? []).find(batch => batch.closedAt === undefined || batch.closedAt === null);
        if (open) {
            throw new Error(`acceptance rejected: issue batch ${open.batchId} is still open pending rework and DT review`);
        }
    }
    /**
     * The approved mandatory targets that no automated verification covers.
     *
     * A mandatory target the adopted plan verifies with an automated item is
     * proven by the system GREEN run and needs no human confirmation.
     */
    humanAcceptanceScenariosOf(chainId) {
        return this.expectedAcceptanceScenarios(this.snapshotSync(), chainId);
    }
    expectedAcceptanceScenarios(state, chainId) {
        const chain = state.chains.get(chainId);
        if (!chain || chain.executionContractVersion !== 2)
            return [];
        const active = state.contracts?.active.get(chainId);
        if (!active || !active.planRef)
            return [];
        const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        const plan = state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
        if (!policy || !plan)
            return [];
        return humanAcceptanceScenariosOf({ policy, plan }).map(scenario => ({
            ...scenario,
            operation: `按批准预期验证 ${scenario.ref}`,
            mandatory: true,
        }));
    }
    /**
     * Save an acceptance draft.
     *
     * A draft is a discussion record only: it never advances the chain state
     * and never creates a card.
     */
    async saveAcceptanceDraft(input, actor) {
        if (!can('draft-acceptance', actor, null)) {
            throw new Error('permission denied: only a human may draft an acceptance');
        }
        // The per-scenario results are normalized against the persisted candidate:
        // a ref the approved candidate does not contain is dropped, and a scenario
        // the human did not judge keeps its pending status. The draft therefore
        // records exactly the human's own per-item judgement.
        const events = await this.emitBatch(state => {
            const candidate = state.acceptances?.candidates.get(input.chainId);
            if (!candidate || candidate.round !== input.round || candidate.candidateDigest !== input.candidateDigest
                || state.chains.get(input.chainId)?.status !== 'awaiting-human-acceptance') {
                throw new Error('acceptance draft does not match the current candidate');
            }
            const results = normalizeAcceptanceResults(candidate.scenarios, input.results);
            const draft = {
                chainId: input.chainId, round: input.round, candidateDigest: input.candidateDigest,
                notes: [...input.notes],
                issues: (input.issues ?? []).map(issue => ({ ref: issue.ref, detail: issue.detail })),
                results, updatedAt: Date.now(),
            };
            return [{
                    chainId: input.chainId, taskId: null, kind: 'acceptance/draft-saved',
                    payload: { draft }, author: actor, at: Date.now(),
                }];
        });
        if (!events?.length)
            throw new Error('acceptance draft was not committed');
        return events[0];
    }
    /**
     * Submit one explicit issue batch.
     *
     * The batch creates exactly one rework D card and one DT re-review card in
     * the same atomic batch, keyed by the batch id, so a repeated submission or
     * a crash between the two writes cannot create a second pair.
     */
    async submitAcceptanceIssues(input, actor, source) {
        if (!can('submit-acceptance', actor, null)) {
            throw new Error('permission denied: only a human may submit acceptance issues');
        }
        input = { ...input, issues: input.issues.map(issue => ({ ...issue })) };
        const actionDigest = acceptanceIssuesActionDigest(input);
        const chainVersion = this.state.chains.get(input.chainId)?.executionContractVersion;
        if (chainVersion === 2 && !validAcceptanceHumanSource(source, 'issues', actionDigest)) {
            throw new Error('acceptance issue batch requires an authenticated human source bound to its contents');
        }
        const issueContext = input.issues.map(issue => `${issue.ref}: ${issue.detail}`).join('\n');
        const bodyWithIssueContext = (body) => {
            if (chainVersion === 2)
                return issueContext;
            return body.trim();
        };
        const batchId = acceptanceBatchId({
            chainId: input.chainId, round: input.round,
            candidateDigest: input.candidateDigest, issues: input.issues,
        });
        let resultBatch;
        const events = await this.emitBatch(state => {
            const candidate = state.acceptances?.candidates.get(input.chainId);
            if (!candidate)
                throw new Error('acceptance submission requires a requested candidate');
            if (candidate.round !== input.round || candidate.candidateDigest !== input.candidateDigest) {
                throw new Error('acceptance submission does not match the current candidate');
            }
            if (state.chains.get(input.chainId)?.executionContractVersion === 2
                && !validAcceptanceHumanSource(source, 'issues', acceptanceIssuesActionDigest(input))) {
                throw new Error('acceptance issue batch human source became invalid before commit');
            }
            const validation = validateIssueSubmission({
                chainId: input.chainId, round: input.round, candidateDigest: input.candidateDigest,
                issues: input.issues, scenarioRefs: candidate.scenarios.map(scenario => scenario.ref),
            });
            if (!validation.ok)
                throw new Error(validation.reason);
            if (!input.issues.length) {
                throw new Error('acceptance submission with no issues is not a failure batch');
            }
            const live = state.acceptances?.batches.get(input.chainId) ?? [];
            const existing = live.find(value => value.batchId === batchId);
            if (existing) {
                resultBatch = existing;
                return null;
            }
            const openRound = live.find(batch => batch.round === input.round
                && (batch.closedAt === undefined || batch.closedAt === null));
            if (openRound) {
                throw new Error(`acceptance submission rejected: round ${input.round} already has an open issue batch (${openRound.batchId}); `
                    + 'submit every problem of this round as one batch');
            }
            if (state.chains.get(input.chainId)?.status !== 'awaiting-human-acceptance') {
                throw new Error('acceptance submission requires a chain awaiting human acceptance');
            }
            const reworkTaskId = nid('t');
            const reReviewTaskId = nid('t');
            const batch = {
                batchId, chainId: input.chainId, round: input.round,
                candidateDigest: input.candidateDigest,
                issues: input.issues.map(issue => ({ ref: issue.ref, detail: issue.detail })),
                reworkTaskId, reReviewTaskId, submittedBy: actor, submittedAt: Date.now(),
                ...(source ? { source: structuredClone(source) } : {}),
            };
            resultBatch = { ...batch, closedAt: null };
            // The rework D is a real rework of the accepted final D: it joins that
            // delivery's lineage, inherits its parents so it receives the same
            // implementation context, and the original D becomes its predecessor.
            // Without that lineage the two D cards would be siblings and the W3
            // parent selection could not tell which delivery is final.
            const finalD = state.tasks.get(candidate.finalDTaskId);
            if (!finalD || finalD.chainId !== input.chainId) {
                throw new Error('acceptance batch requires the accepted final delivery of this chain');
            }
            const rework = {
                id: reworkTaskId, chainId: input.chainId,
                title: chainVersion === 2 ? 'D 返工（人工验收问题）' : input.reworkTitle,
                body: bodyWithIssueContext(input.reworkBody), assignee: 'd', status: 'todo', mode: 'execute',
                priority: 1, parents: [...finalD.parents], children: [], createdBy: actor === 'human' ? 'human' : 'v',
                attempts: 0, heartbeats: [], sessionId: 'kbn-' + reworkTaskId,
                reworkOfTaskId: finalD.id, reworkReviewTaskId: reReviewTaskId, resumeSessionId: null,
                reviewAttempt: finalD.reviewAttempt + 1,
                reviewStatus: 'not-required', capabilities: null,
            };
            const reReview = {
                id: reReviewTaskId, chainId: input.chainId,
                title: chainVersion === 2 ? 'DT 复审（人工验收问题）' : input.dtTitle,
                body: bodyWithIssueContext(input.dtBody), assignee: 'dt', status: 'todo', mode: 'review-impl',
                priority: 1, parents: [reworkTaskId], children: [], createdBy: actor === 'human' ? 'human' : 'v',
                attempts: 0, heartbeats: [], sessionId: 'kbn-' + reReviewTaskId,
                reworkOfTaskId: reworkTaskId, resumeSessionId: null, reviewAttempt: 1,
                reviewStatus: 'not-required', capabilities: null,
            };
            return [
                {
                    chainId: input.chainId, taskId: reworkTaskId, kind: 'task/created',
                    payload: { ...rework }, author: actor, at: Date.now(),
                },
                {
                    chainId: input.chainId, taskId: reReviewTaskId, kind: 'task/created',
                    payload: { ...reReview }, author: actor, at: Date.now(),
                },
                {
                    chainId: input.chainId, taskId: null, kind: 'acceptance/failed',
                    payload: { batch }, author: actor, at: Date.now(),
                },
            ];
        });
        return { batch: structuredClone(resultBatch), events: events ?? [] };
    }
    /**
     * Record the human acceptance of every mandatory scenario.
     *
     * The acceptance is bound to the current candidate; a candidate change
     * invalidates it, and the chain returns to `executing` so the W3 admission
     * can be issued.
     */
    async recordHumanAcceptance(input, actor) {
        if (!can('submit-acceptance', actor, null)) {
            throw new Error('permission denied: only a human may accept a delivery');
        }
        const candidate = this.state.acceptances?.candidates.get(input.chainId);
        if (!candidate)
            throw new Error('acceptance requires a requested candidate');
        if (candidate.round !== input.round
            || candidate.candidateDigest !== input.candidateDigest) {
            throw new Error('acceptance does not match the current candidate');
        }
        // The human source has to be proven. A confirmation token is issued by
        // the trusted human channel for one exact candidate; the constant actor
        // string alone is not a proof that a real person answered.
        const presented = typeof input.confirmation === 'string' ? input.confirmation.trim() : '';
        if (!presented) {
            throw new Error('acceptance requires a human confirmation for the current candidate');
        }
        const normalizedResults = normalizeAcceptanceResults(candidate.scenarios, input.results);
        const actionDigest = acceptancePassActionDigest({
            chainId: input.chainId, round: input.round,
            candidateDigest: input.candidateDigest, results: input.results,
        });
        // The confirmation has to have been **issued** by the human channel: the
        // board may not compute it from the public candidate identity.
        const grant = this.state.events.find(event => event.chainId === input.chainId && event.kind === 'acceptance/confirmation-granted'
            && event.payload['round'] === candidate.round
            && event.payload['candidateDigest'] === candidate.candidateDigest
            && event.payload['resultsDigest'] === acceptanceResultsDigest(normalizedResults)
            && event.payload['confirmation'] === presented
            && isHumanAcceptanceActor(event.author));
        const source = grant?.payload['source'];
        const newV2 = this.state.chains.get(input.chainId)?.executionContractVersion === 2
            && this.state.runtime.adoptedChains.has(input.chainId);
        const validSource = validAcceptanceHumanSource(source, 'pass', actionDigest);
        if (!grant || (newV2 && !validSource)) {
            throw new Error('acceptance confirmation does not match the current candidate');
        }
        const outcome = decideAcceptanceOutcome({
            candidate, results: input.results, actor, at: Date.now(),
        });
        if (outcome.kind !== 'accepted') {
            if (outcome.kind === 'rejected') {
                throw new Error('acceptance rejected: ' + outcome.reason);
            }
            throw new Error('acceptance is not complete: ' + outcome.reason);
        }
        const accepted = {
            ...outcome.acceptance,
            ...(validSource ? { source: structuredClone(source) } : {}),
        };
        let replay;
        const events = await this.emitBatch(state => {
            const currentCandidate = state.acceptances?.candidates.get(input.chainId);
            if (!currentCandidate || currentCandidate.round !== input.round
                || currentCandidate.candidateDigest !== input.candidateDigest) {
                throw new Error('acceptance does not match the current candidate');
            }
            this.assertNoOpenAcceptanceIssueBatch(state, input.chainId);
            const priorAcceptance = state.acceptances?.acceptances.get(input.chainId);
            if (priorAcceptance && acceptanceAppliesTo(priorAcceptance, currentCandidate)) {
                if (priorAcceptance.acceptedBy !== actor
                    || acceptanceResultsDigest(priorAcceptance.results) !== acceptanceResultsDigest(accepted.results)) {
                    throw new Error('acceptance already exists for this candidate with different results');
                }
                replay = [...state.events].reverse().find(event => {
                    const accepted = event.payload['acceptance'];
                    return event.chainId === input.chainId && event.kind === 'acceptance/passed'
                        && typeof accepted === 'object' && accepted !== null && !Array.isArray(accepted)
                        && accepted['round'] === input.round
                        && accepted['candidateDigest'] === input.candidateDigest;
                });
                if (!replay)
                    throw new Error('acceptance projection has no matching persisted pass event');
                return null;
            }
            if (state.chains.get(input.chainId)?.status !== 'awaiting-human-acceptance') {
                throw new Error('acceptance requires a chain awaiting human acceptance');
            }
            const currentGrant = state.events.find(event => event.chainId === input.chainId
                && event.kind === 'acceptance/confirmation-granted'
                && event.payload['round'] === currentCandidate.round
                && event.payload['candidateDigest'] === currentCandidate.candidateDigest
                && event.payload['resultsDigest'] === acceptanceResultsDigest(normalizedResults)
                && event.payload['confirmation'] === presented
                && isHumanAcceptanceActor(event.author));
            const currentSource = currentGrant?.payload['source'];
            const currentNewV2 = state.chains.get(input.chainId)?.executionContractVersion === 2
                && state.runtime.adoptedChains.has(input.chainId);
            if (!currentGrant || (currentNewV2
                && !validAcceptanceHumanSource(currentSource, 'pass', actionDigest))) {
                throw new Error('acceptance confirmation does not match the current candidate');
            }
            return [{
                    chainId: input.chainId, taskId: null, kind: 'acceptance/passed',
                    payload: { acceptance: accepted }, author: actor, at: Date.now(),
                }];
        });
        if (replay)
            return replay;
        if (!events?.length)
            throw new Error('acceptance was not committed');
        return events[0];
    }
    /**
     * The confirmation a human channel has to present for this candidate.
     *
     * It is derived from the candidate identity, so it is bound to one exact
     * delivery and one exact round: a confirmation for an older candidate does
     * not release a newer one.
     */
    acceptanceConfirmationOf(candidate, results) {
        return canonicalDigest({
            chainId: candidate.chainId, round: candidate.round,
            candidateDigest: candidate.candidateDigest,
            resultsDigest: acceptanceResultsDigest(results),
        });
    }
    /**
     * Issue the human confirmation for the current candidate.
     *
     * Only the trusted human channel calls this, after the real user answered.
     * The grant is bound to one exact candidate: it does not release a newer
     * delivery, and the board has to present it back.
     */
    async grantAcceptanceConfirmation(input, actor) {
        if (!isHumanAcceptanceActor(actor)) {
            throw new Error('permission denied: only the human channel may issue an acceptance confirmation');
        }
        let confirmation = '';
        await this.emitBatch(state => {
            const candidate = state.acceptances?.candidates.get(input.chainId);
            if (!candidate)
                throw new Error('acceptance confirmation requires a requested candidate');
            if (candidate.round !== input.round || candidate.candidateDigest !== input.candidateDigest) {
                throw new Error('acceptance confirmation does not match the current candidate');
            }
            this.assertNoOpenAcceptanceIssueBatch(state, input.chainId);
            const results = normalizeAcceptanceResults(candidate.scenarios, input.results);
            const actionDigest = acceptancePassActionDigest({
                chainId: input.chainId, round: input.round,
                candidateDigest: input.candidateDigest, results: input.results,
            });
            const chain = state.chains.get(input.chainId);
            if (chain?.executionContractVersion === 2
                && !validAcceptanceHumanSource(input.source, 'pass', actionDigest)) {
                throw new Error('acceptance confirmation requires an authenticated human source bound to its results');
            }
            const resultsDigest = acceptanceResultsDigest(results);
            confirmation = this.acceptanceConfirmationOf(candidate, results);
            const passOutcome = decideAcceptanceOutcome({ candidate, results, actor, at: Date.now() });
            if (passOutcome.kind !== 'accepted') {
                if (passOutcome.kind === 'rejected') {
                    throw new Error('acceptance rejected: ' + passOutcome.reason);
                }
                throw new Error('acceptance is not complete: ' + passOutcome.reason);
            }
            const existingAcceptance = state.acceptances?.acceptances.get(input.chainId);
            if (existingAcceptance && acceptanceAppliesTo(existingAcceptance, candidate)) {
                if (existingAcceptance.acceptedBy !== actor
                    || acceptanceResultsDigest(existingAcceptance.results) !== resultsDigest) {
                    throw new Error('acceptance already exists for this candidate with different results');
                }
                const acceptedGrant = state.events.find(event => event.chainId === input.chainId
                    && event.kind === 'acceptance/confirmation-granted'
                    && event.payload['round'] === candidate.round
                    && event.payload['candidateDigest'] === candidate.candidateDigest
                    && event.payload['resultsDigest'] === resultsDigest
                    && event.payload['confirmation'] === confirmation
                    && isHumanAcceptanceActor(event.author)
                    && (chain?.executionContractVersion !== 2
                        || validAcceptanceHumanSource(event.payload['source'], 'pass', actionDigest)));
                if (!acceptedGrant) {
                    throw new Error('accepted candidate has no matching persisted human confirmation');
                }
                return null;
            }
            if (chain?.status !== 'awaiting-human-acceptance') {
                throw new Error('acceptance confirmation requires a chain awaiting human acceptance');
            }
            const prior = state.events.find(event => event.chainId === input.chainId
                && event.kind === 'acceptance/confirmation-granted'
                && event.payload['round'] === candidate.round
                && event.payload['candidateDigest'] === candidate.candidateDigest
                && event.payload['resultsDigest'] === resultsDigest
                && event.payload['confirmation'] === confirmation
                && isHumanAcceptanceActor(event.author)
                && (chain?.executionContractVersion !== 2
                    || validAcceptanceHumanSource(event.payload['source'], 'pass', actionDigest)));
            if (prior)
                return null;
            return [{
                    chainId: input.chainId, taskId: null, kind: 'acceptance/confirmation-granted',
                    payload: {
                        chainId: input.chainId, round: input.round,
                        candidateDigest: input.candidateDigest, resultsDigest, confirmation,
                        ...(input.source ? { source: structuredClone(input.source) } : {}),
                    },
                    author: actor, at: Date.now(),
                }];
        });
        if (!confirmation)
            throw new Error('acceptance confirmation was not issued');
        return confirmation;
    }
    /** 人工评审豁免（2026-09-15 恢复能力）：仅 human；要求目标 reviewStatus ∈ {failed, gave-up}（防误豁免 passed/pending）。
     *  先记 review/waived，再在同一持久化批次中关闭该评审创建的返工卡。
     *  当该评审阶段仍有 rework-limit 门禁时，豁免必须附带服务端验证的门禁释放凭证：
     *  同一批次里为该阶段开一个新 round（保留已结算 attempt 的历史，不伪造 attempt），
     *  释放只认这一条 lineage 的 rework-limit 中断，绝不顺带清掉同阶段的其它中断。 */
    async waiveReview(reviewTaskId, targetTaskId, reason, actor, authority) {
        if (!can('waive-review', actor, null))
            throw new Error('permission denied: only human may waive review');
        const why = reason.trim();
        if (!why)
            throw new Error('reason required');
        const events = await this.emitBatch((state) => {
            const reviewTask = state.tasks.get(reviewTaskId);
            if (!reviewTask)
                throw new Error('unknown review task: ' + reviewTaskId);
            if (reviewTask.mode !== 'review-plan' && reviewTask.mode !== 'review-impl')
                throw new Error('waiveReview requires a review task');
            const resolved = resolveReviewTarget(state, reviewTask, reviewTask.chainId);
            if (!resolved)
                throw new Error('review target not resolvable for ' + reviewTaskId);
            if (resolved.root.id !== targetTaskId)
                throw new Error('waiveReview target does not match review root');
            const target = state.tasks.get(targetTaskId);
            if (!target)
                throw new Error('unknown target task: ' + targetTaskId);
            if (target.reviewStatus !== 'failed' && target.reviewStatus !== 'gave-up') {
                throw new Error('waiveReview requires target reviewStatus failed|gave-up, got: ' + target.reviewStatus);
            }
            const latestRootReview = [...state.events].reverse().find((event) => {
                if (event.kind !== 'review/passed' && event.kind !== 'review/failed'
                    && event.kind !== 'review/gave-up' && event.kind !== 'review/waived')
                    return false;
                if (!event.taskId)
                    return false;
                const candidate = state.tasks.get(event.taskId);
                if (!candidate || (candidate.mode !== 'review-plan' && candidate.mode !== 'review-impl'))
                    return false;
                return resolveReviewTarget(state, candidate, candidate.chainId)?.root.id === resolved.root.id;
            });
            if (latestRootReview?.taskId !== reviewTaskId
                || (latestRootReview.kind !== 'review/failed' && latestRootReview.kind !== 'review/gave-up')) {
                throw new Error('waiveReview requires the latest terminal review for the root to be failed or gave-up');
            }
            const linked = [...state.tasks.values()].filter((task) => task.reworkReviewTaskId === reviewTaskId);
            let rework;
            if (latestRootReview.kind === 'review/failed') {
                const createdByTask = new Map(state.events
                    .filter((event) => event.kind === 'task/created')
                    .map((event) => [event.taskId, event]));
                const matchesFailedCycle = (task) => {
                    const created = createdByTask.get(task.id);
                    return task.chainId === reviewTask.chainId
                        && task.reworkOfTaskId === resolved.currentTarget.id
                        && task.reviewAttempt === resolved.currentTarget.reviewAttempt + 1
                        && created !== undefined && created.seq > latestRootReview.seq;
                };
                if (linked.some((task) => !matchesFailedCycle(task))) {
                    throw new Error('waiveReview rework does not match the reviewed task');
                }
                const candidates = [...state.tasks.values()].filter((task) => (task.reworkReviewTaskId === reviewTaskId || !task.reworkReviewTaskId) && matchesFailedCycle(task));
                if (candidates.length > 1)
                    throw new Error('waiveReview found multiple rework tasks for review: ' + reviewTaskId);
                rework = candidates[0];
            }
            else {
                if (linked.length > 1)
                    throw new Error('waiveReview found multiple rework tasks for review: ' + reviewTaskId);
                rework = linked[0];
            }
            if (rework && (rework.reworkOfTaskId !== resolved.currentTarget.id || rework.chainId !== reviewTask.chainId)) {
                throw new Error('waiveReview rework does not match the reviewed task');
            }
            const followups = rework
                ? [...state.tasks.values()].filter((task) => task.parents.includes(rework.id)
                    && task.chainId === rework.chainId
                    && task.assignee === (rework.assignee === 'p' ? 'pt' : 'dt')
                    && task.mode === (rework.assignee === 'p' ? 'review-plan' : 'review-impl')
                    && task.reviewAttempt === rework.reviewAttempt)
                : [];
            if (followups.length > 1)
                throw new Error('waiveReview found multiple follow-up reviews for rework: ' + rework.id);
            const batch = [
                { chainId: reviewTask.chainId, taskId: reviewTaskId, kind: 'review/waived', payload: {
                        reviewTaskId, targetTaskId, reason: why,
                        ...(rework ? { reworkTaskId: rework.id } : {}),
                        ...(followups[0] ? { followupReviewTaskId: followups[0].id } : {}),
                    }, author: actor, at: Date.now() },
                { chainId: target.chainId, taskId: targetTaskId, kind: 'task/commented', payload: { body: `[recovery] 评审豁免：${reviewTaskId} → ${targetTaskId} 由人工豁免（reason: ${why}）` }, author: actor, at: Date.now() },
            ];
            const appendClose = (task) => {
                if (task.status === 'triage')
                    throw new Error('waiveReview cannot close a triage task');
                if (!['todo', 'ready', 'failed', 'blocked', 'running'].includes(task.status))
                    return;
                if (task.status === 'running') {
                    batch.push(this.blockedEvent(task, 'waived-rework-closed', 'system', signedFailureFact('permission-denied', 'waived-rework-closed', 'review waived; rework closed by human disposition', 'No action: this rework card is archived in the same batch.')));
                }
                batch.push({ chainId: task.chainId, taskId: task.id, kind: 'task/archived', payload: {}, author: 'human', at: Date.now() });
            };
            // The follow-up review only exists for this rework. Closing it keeps V from waiting on an orphan latest review card.
            if (followups[0])
                appendClose(followups[0]);
            if (rework && ['todo', 'ready', 'failed', 'blocked', 'running'].includes(rework.status)) {
                appendClose(rework);
                batch.push({ chainId: rework.chainId, taskId: rework.id, kind: 'task/commented', payload: { body: '[waived-rework-closed] 人工豁免评审，返工取消' }, author: 'system', at: Date.now() });
            }
            else if (rework && rework.status === 'triage') {
                throw new Error('waiveReview cannot close a triage rework task');
            }
            batch.push(...this.waiverGateReleaseEvents(state, reviewTask, targetTaskId, authority));
            return batch;
        });
        if (!events?.length)
            throw new Error('waiveReview batch was not committed');
        return events[0];
    }
    /**
     * The runtime release a review waiver owns, as part of the same batch.
     *
     * The waiver is a human disposition of one review lineage and never grants a
     * new quality window. Releasing the phase gate opens a fresh round so the
     * next V turn can bind a new attempt; the settled attempt of the interrupted
     * round stays in the audit history and is never rewritten.
     */
    waiverGateReleaseEvents(state, reviewTask, reviewRootId, authority) {
        const phase = reviewTask.assignee === 'pt' && reviewTask.mode === 'review-plan' ? 'pt'
            : reviewTask.assignee === 'dt' && reviewTask.mode === 'review-impl' ? 'dt'
                : null;
        const target = phase
            ? { kind: 'orchestration', chainId: reviewTask.chainId, phase }
            : null;
        const gate = target ? runtimeWaiverReleaseGate(state, target, phase, reviewRootId) : null;
        if (!gate) {
            // A stale authority must never be silently dropped: the gate it named is
            // not the one the waiver would release.
            if (authority) {
                throw new Error('waiver release authority does not match the current phase gate; '
                    + 're-read the board and retry the waiver against the current gate');
            }
            return [];
        }
        if (!authority || !this.runtimeControlVerifier?.(authority)) {
            throw new Error('waiver release requires a verified runtime gate authority');
        }
        if (authority.action !== 'release-waived-gate'
            || runtimeTargetKey(authority.target) !== runtimeTargetKey(gate.target)
            || authority.expectedInterruptionId !== gate.interruption.id
            || authority.qualityScope.length > 0
            || !authority.quiescence) {
            throw new Error('waiver release authority does not match the current phase gate; '
                + 're-read the board and retry the waiver against the current gate');
        }
        const quiescenceIssue = runtimeContinuationQuiescenceIssue(state, gate.target, gate.interruption, authority.quiescence);
        if (quiescenceIssue)
            throw new Error('waiver release is held fail-closed: ' + quiescenceIssue);
        const policySnapshot = state.runtime.adoptedChains.get(reviewTask.chainId);
        if (!policySnapshot)
            throw new Error('waiver release requires an adopted V2 chain');
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(gate.target));
        if (!current)
            throw new Error('waiver release requires the current phase round');
        const requestId = authority.requestId ?? authority.messageId ?? authority.commandId;
        if (!requestId)
            throw new Error('waiver release authority is missing its request id');
        const roundId = randomUUID();
        const at = Date.now();
        return [
            {
                chainId: reviewTask.chainId, taskId: null, kind: 'runtime/continue-requested',
                payload: {
                    requestId,
                    target: gate.target,
                    expectedInterruptionId: gate.interruption.id,
                    controlRef: authority.controlId,
                    sourceKind: 'board',
                    qualityScope: [],
                    quiescence: authority.quiescence,
                },
                author: 'system', at,
            },
            {
                chainId: reviewTask.chainId, taskId: null, kind: 'runtime/round-opened',
                payload: {
                    target: gate.target,
                    roundId,
                    previousRoundId: current.roundId,
                    cause: 'continue',
                    controlRef: authority.controlId,
                    policySnapshot: copyRuntimePolicy(policySnapshot),
                },
                author: 'system', at,
            },
        ];
    }
    /** 评审失败返工卡创建（评审失败闭环）：原任务保持 done（不可变），新建返工卡继承 rework 字段。
     *  仅 system（can('create-rework-task')=system）；V 建执行卡、system 建返工卡。
     *  语义（2026-09-07 修正）：返工=该卡自己的独立会话——resumeSessionId 不继承源卡会话（置 null），
     *  首跑由 runTask create `kbn-<reworkId>`，卡自身失败重试再 resume 该会话；reworkOfTaskId 保留溯源。
     *  旧实现继承 source.sessionId 造成三方错位：runTask 首跑不消费它（hasRunHistory=false→create 新会话）、
     *  UI（BoardCard resumeSessionId??sessionId）却跳到源卡会话 → 「返工在后台跑但哪都找不到它」。 */
    makeReworkTask(source, reviewTaskId, issues, reason = '', state = this.state, note) {
        const metadata = state.handoffs.get(source.id)?.metadata ?? {};
        const chain = state.chains.get(source.chainId);
        const spec = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
        const marker = (key) => {
            if (key === 'TARGET_REPO') {
                const matches = [...source.body.matchAll(/^[\t ]*TARGET_REPO[\t ]*=[\t ]*([^\r\n]*)[\t ]*$/gm)];
                return matches.length === 1 ? matches[0][1].trim() || undefined : undefined;
            }
            return source.body.match(/^[\t ]*TARGET_BRANCH[\t ]*=[\t ]*(\S+)/m)?.[1];
        };
        const environment = source.assignee === 'd'
            ? { TARGET_REPO: marker('TARGET_REPO'),
                // v2 执行合同只有一个分支权威（已批准 policy）。返工卡写进 body 的环境声明
                // 会成为模型的上下文，必须与实际合入目标一致。v2 权威不可得时如实留缺失，
                // 不用规格卡规划期字段或模型自报的 body 文本兜底。
                TARGET_BRANCH: chain?.executionContractVersion === 2
                    ? this.v2PolicyBranchOf(state, source.chainId)
                    : (spec?.status === 'approved' ? spec.targetBranch ?? marker('TARGET_BRANCH') : marker('TARGET_BRANCH')),
                branch: metadata['branch'], worktree_dir: metadata['worktree_dir'] }
            : { artifacts_path: metadata['artifacts_path'], page_path: metadata['page_path'] };
        const facts = source.assignee === 'd' ? ['changed_files', 'commit_hash', 'push', 'tdd'] : ['artifacts_path', 'pt_decision', 'checklist_contract'];
        const advice = source.assignee === 'd' && source.body.includes('PT pass 留档的非阻塞建议')
            ? undefined
            : reviewAdviceSection(source.body);
        const adviceFence = '`'.repeat(Math.max(3, ...[...(advice ?? '').matchAll(/`+/g)].map(match => match[0].length + 1)));
        const previousReview = [...state.events].reverse().find(e => e.taskId === reviewTaskId && e.kind === 'review/failed');
        const body = [
            '## 返工性质',
            '仅修复 issues/refs 指定问题；不得重跑源卡原有全流程。不得加载与本轮修复无关的 skill/KB，不得修改与修复无关的文件；refs 是 checklist 项而非文件路径白名单。保留角色所需工作流、测试、构建、提交与交付义务。',
            source.assignee === 'd' ? 'D 仍为唯一执行者：遵守角色合同，按 TDD 先 RED 后 GREEN；完成修复验证、构建、feature 分支提交与交付。complete metadata 必须有 changed_files、commit_hash 或 push、tdd；仅文档/配置允许 tdd.skipped.reason。' : 'P 只修计划产物；complete 仍须 artifacts_path、pt_decision 与 v1 checklist_contract。',
            '## 环境声明',
            ...Object.entries(environment).map(([key, value]) => `${key}=${typeof value === 'string' && value ? value : '(缺失)'}`),
            '凭据由系统在会话装配期注入',
            '## 源卡关键事实摘要',
            `source=${source.id} status=${source.status}`,
            ...(source.assignee === 'p' ? [] : [`已完成项: ${state.handoffs.get(source.id)?.summary ?? '(缺失)'}`]),
            ...facts.filter(key => metadata[key] !== undefined).map(key => `${key}=${JSON.stringify(metadata[key])}`),
            `上轮被拒原因: ${reason || (previousReview ? 'review/failed seq=' + previousReview.seq : '(缺失)')}`,
            ...(note ? ['## 本轮附加要求', note] : []),
            ...(advice ? [adviceFence + 'markdown', advice, adviceFence] : []),
        ].join('\n');
        const task = {
            id: nid('t'), chainId: source.chainId, title: `[返工] ${source.title}`, body: body + reworkChecklistSection(issues),
            assignee: source.assignee, status: 'todo', mode: source.mode, priority: 1,
            parents: [...source.parents], children: [], createdBy: 'auto',
            attempts: 0, heartbeats: [], sessionId: '', reworkOfTaskId: source.id,
            reworkReviewTaskId: reviewTaskId, resumeSessionId: null,
            reviewAttempt: source.reviewAttempt + 1, reviewStatus: 'pending',
        };
        task.sessionId = 'kbn-' + task.id;
        return task;
    }
    async createReworkTask(input, actor) {
        if (!can('create-rework-task', actor, null))
            throw new Error('permission denied');
        const source = this.state.tasks.get(input.sourceTaskId);
        if (!source)
            throw new Error('unknown source task: ' + input.sourceTaskId);
        if (this.state.chains.get(source.chainId)?.executionContractVersion === 2) {
            throw new Error('createReworkTask rejected: V2 rework must use the paired createReworkCycle service');
        }
        if (source.status !== 'done')
            throw new Error('rework source must be done: ' + source.status);
        const task = this.makeReworkTask(source, input.reviewTaskId, input.issues, input.reason);
        await this.emit({ chainId: source.chainId, taskId: task.id, kind: 'task/created', payload: { ...task }, author: actor, at: Date.now() });
        return task;
    }
    async createReworkCycle(input, actor) {
        if (!can('create-rework-task', actor, null))
            throw new Error('permission denied');
        let result = null;
        const events = await this.emitBatch((state) => {
            const source = state.tasks.get(input.sourceTaskId);
            if (!source)
                throw new Error('unknown source task: ' + input.sourceTaskId);
            if (source.status !== 'done')
                throw new Error('rework source must be done: ' + source.status);
            const reviewTask = state.tasks.get(input.reviewTaskId);
            if (!reviewTask)
                throw new Error('unknown review task: ' + input.reviewTaskId);
            const lastReview = [...state.events].reverse().find((event) => event.taskId === reviewTask.id
                && (event.kind === 'review/passed' || event.kind === 'review/failed' || event.kind === 'review/gave-up' || event.kind === 'review/waived'));
            if (lastReview?.kind !== 'review/failed')
                return null;
            const resolved = resolveReviewTarget(state, reviewTask, reviewTask.chainId);
            if (!resolved || resolved.currentTarget.id !== source.id || resolved.root.id !== String(lastReview.payload['targetTaskId'] ?? '')) {
                throw new Error('createReworkCycle review target mismatch');
            }
            const existing = [...state.tasks.values()].find((task) => task.reworkReviewTaskId === reviewTask.id);
            if (existing) {
                const review = [...state.tasks.values()].find((task) => task.parents.includes(existing.id)
                    && task.assignee === input.followup.assignee && task.mode === input.followup.mode);
                if (review) {
                    result = { rework: existing, review };
                    return [];
                }
                const binding = state.runtime.reworkBindings.get(existing.id);
                const diagnostic = 'incomplete rework cycle: rework=' + existing.id
                    + ' review=' + reviewTask.id
                    + ' status=' + existing.status
                    + (binding ? ' bound-window=' + binding.windowId : ' unbound');
                const created = [{
                        chainId: existing.chainId, taskId: existing.id, kind: 'task/completion-rejected',
                        payload: {
                            code: 'rework-cycle-incomplete', fields: ['followup'],
                            reason: diagnostic, attempt: 1,
                            nextAction: 'Create the matching PT/DT follow-up through the controlled rework path or apply a human disposition.',
                        },
                        author: 'system', at: Date.now(),
                    }];
                return created;
            }
            const rework = this.makeReworkTask(source, reviewTask.id, input.issues, input.reason, state, input.note);
            const followup = {
                id: nid('t'), chainId: source.chainId, title: input.followup.title, body: input.followup.body,
                assignee: input.followup.assignee, status: 'todo', mode: input.followup.mode, priority: 1,
                parents: [rework.id], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: '',
                reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: rework.reviewAttempt, reviewStatus: 'not-required',
            };
            followup.sessionId = 'kbn-' + followup.id;
            result = { rework, review: followup };
            const created = [
                { chainId: rework.chainId, taskId: rework.id, kind: 'task/created', payload: { ...rework }, author: 'system', at: Date.now() },
                { chainId: followup.chainId, taskId: followup.id, kind: 'task/created', payload: { ...followup }, author: 'v', at: Date.now() },
            ];
            // A failed PT re-review of a not-yet-adopted proposal is part of ordinary planning.
            // V2 rework budgeting starts only for a runtime-adopted chain with an active plan.
            const adopted = state.runtime.adoptedChains.has(rework.chainId);
            const active = state.contracts?.active.get(rework.chainId);
            if (!adopted || !active?.planRef)
                return created;
            // An adopted V2 chain reserves the rework window in the same batch as the rework card,
            // so the lineage budget cannot be spent twice by concurrent review completions.
            const role = input.followup.assignee;
            const policySnapshot = state.runtime.adoptedChains.get(rework.chainId);
            const contract = activeRuntimeQualityContract(state, rework.chainId);
            if (!contract)
                throw new Error('rework window requires the active approved plan');
            const limit = policySnapshot.maxReworksPerRole[role];
            const existingWindow = currentRuntimeReworkQualityWindow(state, rework.chainId, role, resolved.root.id);
            const initialWindowId = `rework-initial:${canonicalDigest([
                rework.chainId, contract.policyRefKey, contract.planRefKey, role, resolved.root.id,
            ])}`;
            const windowId = existingWindow?.id ?? initialWindowId;
            const effectiveLimit = existingWindow?.limit ?? limit;
            const used = existingWindow
                ? runtimeReworkWindowUsage(state, windowId, resolved.root.id) : 0;
            if (used >= effectiveLimit) {
                throw new Error('rework-limit: review lineage ' + resolved.root.id + ' already used ' + used + ' reworks');
            }
            const policyRef = contract.policyRefKey;
            const planRef = contract.planRefKey;
            const lastSeq = state.events.at(-1)?.seq ?? -1;
            // Reuse the active finite window; a trusted continuation installs the next
            // one only after the current lineage window is exhausted.
            if (!existingWindow) {
                created.push({
                    chainId: rework.chainId, taskId: null, kind: 'runtime/quality-extension-granted',
                    payload: {
                        window: {
                            id: windowId, chainId: rework.chainId,
                            scope: { kind: 'rework', role, reviewRootId: resolved.root.id },
                            grantRef: 'review-failed:' + reviewTask.id,
                            policyRef, planRef, limit,
                            startingSeq: lastSeq + created.length + 1,
                            createdByControlId: 'review-failed:' + reviewTask.id,
                        },
                        controlRef: 'review-failed:' + reviewTask.id,
                        expectedContractRefs: [policyRef, planRef],
                    },
                    author: 'system', at: Date.now(),
                });
            }
            created.push({
                chainId: rework.chainId, taskId: rework.id, kind: 'runtime/rework-bound',
                payload: { reworkTaskId: rework.id, windowId, reviewRootId: resolved.root.id },
                author: 'system', at: Date.now(),
            });
            return created;
        });
        return events ? result : null;
    }
    async snapshot() {
        return this.snapshotSync();
    }
    async listTasks(opts = {}) {
        return [...this.state.tasks.values()].filter((t) => (opts.assignee === undefined || t.assignee === opts.assignee) &&
            (opts.status === undefined || t.status === opts.status));
    }
}
/** Read the current projection without cloning when a read-only view is available. */
export function readBoardSnapshot(service) {
    return typeof service.snapshotRef === 'function' ? service.snapshotRef() : service.snapshotSync();
}
/** Async variant for callers whose test doubles only expose snapshot(). */
export function readBoardSnapshotAsync(service) {
    return typeof service.snapshotRef === 'function' ? Promise.resolve(service.snapshotRef()) : service.snapshot();
}
