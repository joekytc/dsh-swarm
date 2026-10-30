// src/domain/kanban-service.ts
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { project, applyTo } from './projection.js';
import { transitionTask } from './state-machine.js';
import { can } from './permissions.js';
import { hasDeliveryEvidence, hasTddDeclaration } from './delivery-evidence.js';
import { validateDelegation } from './delegation.js';
import { missingDeliveryKeys, missingChecklistContractKeys } from './delivery-contract.js';
import { adviceTransferErrors, extractAdviceSection } from './advice-transfer.js';
import { validateReviewEvidence } from './review-evidence.js';
import { resolveChainChecklistContract } from './openspec-checklist.js';
import { resolveTaskParents, nonTerminalSemanticParents } from './task-parents.js';
import { selectFinalDParent } from './w3-parent-selection.js';
import { resolveReviewTarget } from './review-target.js';
import { resolveDeliveryContractContext, resolveReviewDeliveryContext } from '../dispatcher/contract-view.js';
import { extractPtPassSuggestions, formatIssues } from '../dispatcher/phase-model.js';
import { isSafeBranchName } from './gate-policy.js';
import { validateTddPlan, tddPlanSha256 } from './tdd-plan.js';
import { canonicalDigest, isDeliveryReviewResult, isPlanReviewResult } from './execution-contract.js';
import { prepareContractReviewCompletion } from './review-completion.js';
import { countTrueGreenFailures, greenBudgetDecision } from './contract-budget.js';
import { evaluatePtRisk, resolveChainTargetBranch, validatePlan, validatePolicy } from './contract-policy.js';
import { decideV2Admission, executionContractModeOf, isV2AcceptanceBinding, isTrustedV2AdmissionContext, V2_ACCEPTANCE_TTL_MS, v2AcceptanceRequestId, } from './execution-contract-version.js';
import { planningScopeKey, projectPlanningJournal, projectPlanningFactsJournal, projectV2AcceptanceJournal } from './planning-journal.js';
import { readPlanningFactsArtifact } from './planning-facts.js';
import { validatePDeliveryAgainstDescriptor, validatePublicationDeliveryAgainstDescriptor, validateV2RoleDelivery } from './role-contract.js';
let seqCounter = 0;
const nid = (p) => `${p}_${(++seqCounter).toString(36)}_${Date.now().toString(36)}`;
/** 首句：trim 后按首个换行或「。？！ 」截断；超长兜底 40 字（需求标题规范化）。 */
export function firstSentence(text) {
    const t = text.trim();
    const cut = t.search(/[\n。？！]/);
    const s = cut === -1 ? t : t.slice(0, cut);
    return s.trim().slice(0, 40);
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
function withoutSystemGreenRefs(handoff) {
    const metadata = handoff.metadata ?? {};
    const tdd = metadata['tdd'];
    if (!tdd || typeof tdd !== 'object' || Array.isArray(tdd))
        return { ...handoff, metadata };
    const record = tdd;
    const items = Array.isArray(record['items'])
        ? record['items'].map(value => {
            if (!value || typeof value !== 'object' || Array.isArray(value))
                return value;
            const { greenRunRef: _greenRunRef, ...rest } = value;
            return rest;
        })
        : record['items'];
    return {
        ...handoff,
        metadata: { ...metadata, tdd: { ...record, items } },
    };
}
function sameV2CompletionRequest(left, right, ignoreSystemGreenRefs = true) {
    const normalize = (handoff) => {
        const value = (ignoreSystemGreenRefs ? withoutSystemGreenRefs(handoff) : handoff);
        const { completedAt: _completedAt, ...rest } = value;
        return rest;
    };
    return canonicalDigest(normalize(left)) === canonicalDigest(normalize(right));
}
function sameReviewTarget(current, expected) {
    if (!current || canonicalDigest(current.policyRef) !== canonicalDigest(expected.policyRef)
        || canonicalDigest(current.planRef) !== canonicalDigest(expected.planRef)
        || current.taskId !== expected.taskId)
        return false;
    return expected.kind === 'plan' || current.codeDigest === expected.codeDigest;
}
/** 每个 TDD 计划版本独立计算执行闸打回次数；当前版本达到上限后 blockTask 转人工。
 * gate fail 不走 failTask、attempts 不递增，故按带 tddPlanRevision 的 gate-failed 事件计数。
 * 旧事件没有 revision 时按版本 0 兼容；环境类失败走 task/gate-skipped，不消耗预算。 */
export const MAX_GATE_BOUNCES = 3;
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
export class KanbanService {
    state;
    store;
    reviewContextResolver;
    contractArtifacts = null;
    // kb_url host 前缀硬校验基准（config.wikiVault.baseUrl）。null = 不校验前缀（兼容测试/旧调用）。
    // 配置面板热生效：改为 getter，每次校验时取最新值——改 baseUrl 无需重建服务。
    getKbUrlBase;
    emitQueue = Promise.resolve();
    completingTasks = new Set();
    listeners = new Set();
    // W3 收尾钩子（dispatcher 注入：先审计产物归属，再请求人工合入确认）。
    onChainExecutionDoneHook = null;
    // W2/W3 完成互链登记钩子（dispatcher 注入：拿 page_path → 机械写三方互链，失败不阻塞完成）
    onTaskCompletedHook = null;
    // 执行闸钩子（装配层注入：gate-policy 派生前置门 + 宿主 ShellExecutor 真执行 + 日志闸降级留痕 + 分支核对）。
    // 三态（PR1 互证 → 2026-10-17 执行闸 v2）：null=不适用（静默零事件，行为不变）；{skipped,reason}=警报放行
    //（含环境类失败，**不计入 bounces 预算**）；{ok,detail}=执行闸裁决（ok=false → gate-failed + throw 打回，同会话修复重交）。
    // **无 actor 参数——human 无豁免**（2026-09-02 决议收紧）。
    gateHook = null;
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
        if (planningStore)
            projectPlanningJournal(planningStore.readAllSync());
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
    async emit(ev) {
        let emitted;
        const pending = this.emitQueue.then(async () => {
            const candidate = applyTo(this.state, { ...ev, seq: -1 });
            const full = await this.store.append(ev);
            this.state = { ...candidate, events: [...candidate.events.slice(0, -1), full] };
            emitted = full;
            this.publish(full);
        });
        this.emitQueue = pending.catch(() => { });
        await pending;
        return emitted;
    }
    /** A correctable completion rejection is feedback on the same round. It must not
     *  terminalize the task: the role keeps ownership and can resubmit immediately. */
    async rejectCompletion(task, code, fields, reason) {
        const priorRejections = this.state.events.filter(event => event.taskId === task.id && event.kind === 'task/completion-rejected').length;
        await this.emit({
            chainId: task.chainId, taskId: task.id, kind: 'task/completion-rejected',
            payload: {
                code, fields: [...fields], reason, attempt: priorRejections + 1,
                nextAction: 'Correct the listed fields and call kanban_complete again on this same task.',
            },
            author: 'system', at: Date.now(),
        });
        throw new Error(reason);
    }
    /** Human-facing classification. Unknown reasons stay unknown instead of being guessed. */
    blockDiagnosis(taskId, reason) {
        const previousBlocks = this.state.events.filter(event => event.taskId === taskId && event.kind === 'task/blocked');
        const previousRejections = this.state.events.filter(event => event.taskId === taskId && event.kind === 'task/completion-rejected');
        const classify = () => {
            if (/^tdd-plan-review-required:/.test(reason)) {
                return { category: 'plan-revision-required', owner: 'human-decision' };
            }
            if (/^contract-v2 method-revision-required:/.test(reason)) {
                return { category: 'plan-revision-required', owner: 'human-decision' };
            }
            if (/^(retry-exhausted|gave_up|infra-retry-exhausted):/.test(reason) || /gate bounced/.test(reason)) {
                return { category: 'guard-exhausted', owner: 'human-decision' };
            }
            if (/^(model-unavailable|workspace-unknown|target-repo-|review-tool-unavailable|runner-interrupted):/.test(reason)
                || /^kb-(unreachable|insufficient)/.test(reason)) {
                return { category: 'environment', owner: 'human-env' };
            }
            if (/^(delivery required|D delivery invalid|delegation invalid|PT pass advice not transferred|checklist|checklist_contract|review evidence required|publication receipt invalid|contract-v2 (correctable|needs-evidence))/.test(reason)) {
                return { category: 'correctable-exhausted', owner: 'agent' };
            }
            return { category: 'unknown', owner: 'unknown' };
        };
        const { category, owner } = classify();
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
    blockedEvent(task, reason, author = 'system') {
        return {
            chainId: task.chainId, taskId: task.id, kind: 'task/blocked',
            payload: { reason, ...this.blockDiagnosis(task.id, reason) }, author, at: Date.now(),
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
    /** Execution guards require a synchronous read of persisted task state. */
    snapshotSync() {
        return project(this.store.readAllSync());
    }
    async emitBatch(build) {
        return this.emitBatchAfterPreflight(null, build);
    }
    async emitBatchAfterPreflight(preflight, build) {
        let emitted = null;
        const pending = this.emitQueue.then(async () => {
            if (preflight)
                await preflight();
            const events = typeof build === 'function' ? build(this.state) : build;
            if (events === null)
                return;
            let candidate = this.state;
            for (const event of events)
                candidate = applyTo(candidate, { ...event, seq: -1 });
            const full = await this.store.appendBatch([...events]);
            const priorEvents = candidate.events.slice(0, candidate.events.length - events.length);
            this.state = { ...candidate, events: [...priorEvents, ...full] };
            emitted = full;
            for (const event of full)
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
    /** 注入实测闸钩子（由装配层设置；null=关闭实测闸，行为与旧版逐字节一致）。 */
    setGateHook(hook) {
        this.gateHook = hook;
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
        }
        return { errors, category: errors.length > 0 ? 'blocked' : 'correctable' };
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
        let admission;
        await this.emitBatch((state) => {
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
            const assessment = contracts.assessments.get(assessmentId);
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
            if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(run.policyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(run.planRef)) {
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
            if (!binding || binding.itemId !== run.itemId || !binding.basisRefs.length
                || !binding.obligationIds.includes(obligationId)
                || !run.obligationIds.includes(obligationId)) {
                reject('obligation is not part of the persisted plan binding');
            }
            if (assessment.category !== 'true-test-failure' || assessment.caseCount === 0
                || assessment.failureObligationIds.length === 0
                || new Set(assessment.failureObligationIds).size !== assessment.failureObligationIds.length
                || !assessment.failureObligationIds.includes(obligationId)) {
                reject('assessment does not establish a true failure for this obligation');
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
            const limit = contracts.budgetLimits.get(`${run.chainId}:${obligationId}`);
            if (!Number.isSafeInteger(limit) || limit <= 0)
                reject('frozen obligation budget limit is missing or invalid');
            const duplicate = [...contracts.failureLedger.values()].find((entry) => entry.action === 'debit'
                && entry.chainId === run.chainId && entry.obligationId === obligationId && entry.runId === run.id);
            if (duplicate) {
                if (duplicate.assessmentId !== assessment.id
                    || canonicalDigest(duplicate.basisRefs) !== canonicalDigest(basisRefs)) {
                    reject('run already has a different failure debit for this obligation');
                }
                const count = countTrueGreenFailures([...contracts.failureLedger.values()], run.chainId, obligationId);
                admission = { entry: duplicate, count, limit: limit, decision: greenBudgetDecision(count, limit) };
                return null;
            }
            if (task.status !== 'running')
                reject('only the active running D task may record a new failure');
            const entry = {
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
            const count = countTrueGreenFailures([...contracts.failureLedger.values(), entry], run.chainId, obligationId);
            const decision = greenBudgetDecision(count, limit);
            admission = { entry, count, limit: limit, decision };
            const events = [
                storedContractEvent({ type: 'contract/run-assessed', chainId: run.chainId, assessment: assessment }, assessment.producer === 'system-adapter' ? null : assessment.authorTaskId),
                storedContractEvent({ type: 'contract/failure-ledger-recorded', chainId: run.chainId, entry }, run.taskId),
            ];
            if (decision === 'human-decision-required') {
                const task = this.state.tasks.get(run.taskId);
                if (!task)
                    throw new Error('contract failure admission task is unavailable');
                events.push(this.blockedEvent(task, `contract true-green failure budget exhausted: ${count}/${limit} for ${obligationId}`));
            }
            return events;
        });
        if (!admission)
            throw new Error('contract failure admission did not produce a result');
        return admission;
    }
    /** Provider-internal reader for the contract execution adapter. */
    contractIndexSnapshot() {
        return this.snapshotSync().contracts;
    }
    /** Provider-internal atomic contract-event append; reducer enforces immutable associations. */
    async appendContractEvent(event, taskId) {
        const systemAssessment = event.type === 'contract/run-assessed'
            && event.assessment.producer === 'system-adapter';
        await this.emit(storedContractEvent(event, systemAssessment ? null : taskId));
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
        const rawPlan = metadata['execution_plan'];
        const candidate = rawPlan && typeof rawPlan === 'object' && !Array.isArray(rawPlan)
            ? rawPlan : null;
        if (candidate?.['policyRef'] !== undefined
            && canonicalDigest(candidate['policyRef']) !== canonicalDigest(active.policyRef)) {
            throw new Error('contract-v2 P delivery policy reference does not match the active policy');
        }
        const validated = validatePlan(candidate ? { ...candidate, policyRef: active.policyRef } : rawPlan, policy);
        if (!validated.ok) {
            throw new Error('contract-v2 P delivery plan is invalid: ' + validated.paths.join('; '));
        }
        const body = validated.value;
        const activePlan = active.planRef
            ? contracts.plans.get(`${active.planRef.id}:${active.planRef.revision}`)
            : null;
        if (activePlan) {
            const proposal = contracts.planProposals.get(`${active.planRef.id}:${active.planRef.revision}`);
            if (proposal?.producerTaskId === task.id
                && canonicalDigest(body) === canonicalDigest(activePlan.body))
                return [];
            throw new Error('contract-v2 P delivery cannot replace the effective plan; a revised plan must be adopted through the controlled amendment path');
        }
        const planRef = {
            id: 'plan-' + task.id,
            revision: 1,
            digest: canonicalDigest(body),
        };
        const rawRisk = metadata['pt_risk'];
        if (!rawRisk || typeof rawRisk !== 'object' || Array.isArray(rawRisk)) {
            throw new Error('contract-v2 P delivery requires a pt_risk declaration');
        }
        const riskRecord = rawRisk;
        for (const [key, expected] of [['policyRef', active.policyRef], ['planRef', planRef]]) {
            if (riskRecord[key] !== undefined && canonicalDigest(riskRecord[key]) !== canonicalDigest(expected)) {
                throw new Error(`contract-v2 P risk ${key} does not match the trusted reference`);
            }
        }
        const risk = evaluatePtRisk({
            ...riskRecord,
            policyRef: active.policyRef,
            planRef,
        });
        if (!risk.ok) {
            throw new Error('contract-v2 P delivery risk declaration is invalid: ' + risk.paths.join('; '));
        }
        const declared = metadata['pt_decision'];
        if (!declared || typeof declared.needed !== 'boolean'
            || typeof declared.reason !== 'string' || !declared.reason.trim()) {
            throw new Error('contract-v2 P delivery requires a valid pt_decision');
        }
        if (declared.needed !== risk.value.needed) {
            throw new Error('contract-v2 P delivery pt_decision contradicts the declared risk assessment');
        }
        const sourceRefs = Array.from(new Set([
            ...body.items.flatMap(item => item.sourceRefs),
            ...body.constraintEvidence.flatMap(entry => entry.sourceRefs),
        ]));
        if (sourceRefs.length === 0) {
            throw new Error('contract-v2 P delivery plan requires source references');
        }
        const plan = { ref: planRef, body, previous: null, sourceRefs };
        const priorProposalRequiresPt = [...(contracts.planProposals.values())].some(proposal => proposal.chainId === task.chainId && proposal.producerTaskId !== task.id);
        if (!risk.value.needed && (priorProposalRequiresPt || task.reworkReviewTaskId
            || [...state.tasks.values()].some(candidate => candidate.chainId === task.chainId
                && candidate.assignee === 'pt' && candidate.mode === 'review-plan'))) {
            throw new Error('contract-v2 P rework requires the existing PT re-review');
        }
        if (!risk.value.needed) {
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
            const codeDigests = new Set([...contracts.runs.values()]
                .filter(run => run.taskId === request.taskId)
                .map(run => run.after.inputDigest));
            if (codeDigests.size !== 1 || !codeDigests.has(request.codeDigest)) {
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
     * v2 D method revision approval (master plan v1.1 T08, §4.10).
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
        await this.emitBatch([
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
                expectedPolicyRef: policyRef,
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
            // §4.10: the task rebind belongs to the same self-consistent batch as
            // the approval. The task becomes claimable again here; the host still
            // has to activate it, and the real claim remains the only authority for
            // a running task.
            {
                chainId: request.chainId, taskId: request.taskId, kind: 'task/unblocked',
                payload: { reason: `contract-v2 revision approved: ${input.approval.id}` },
                author: 'human', at: Date.now(),
            },
            storedContractEvent({
                type: 'contract/recovery-checkpoint',
                chainId: request.chainId,
                checkpoint: {
                    requestId, taskId: request.taskId, step: 'rebound',
                    candidateRef: candidate.ref, errorRef: null,
                },
            }, request.taskId),
        ]);
        return true;
    }
    /**
     * v2 D method revision request (master plan v1.1 T08).
     *
     * The D task proposes a replacement method, the system persists the exact
     * candidate together with a `task/blocked` in one batch, and the task waits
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
        await this.emitBatch([
            storedContractEvent({
                type: 'contract/revision-requested',
                chainId: t.chainId,
                taskId: t.id,
                candidate: input.candidate,
                oldRefs: { policyRef: active.policyRef, planRef: active.planRef },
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
            this.blockedEvent(t, input.reason, actor),
        ]);
        return input.candidate;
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
     * completion), and `method-revision-required` is handled by its own
     * controlled disposition, so only conclusive verdicts produce a terminal
     * event. The target is the review-chain root, matching the legacy
     * `recordReview` semantics: a re-review of a reworked delivery still names
     * the root task so the projection keeps a single review status per root.
     */
    buildTerminalReviewEvent(state, task, record, review) {
        const accepted = record.reasonKind === 'accepted';
        const failed = record.reasonKind === 'plan-failure'
            || record.reasonKind === 'implementation-failure';
        if (!accepted && !failed)
            return null;
        const resolved = resolveReviewTarget(state, task, task.chainId);
        const targetTaskId = resolved?.root.id
            ?? (review.target.kind === 'plan' ? review.target.taskId : review.target.taskId);
        return {
            chainId: task.chainId,
            taskId: task.id,
            kind: accepted ? 'review/passed' : 'review/failed',
            payload: { reviewTaskId: task.id, targetTaskId },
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
        if (input.executionContractVersion === 2) {
            if (!isTrustedV2AdmissionContext(input.v2Admission)) {
                throw new Error('execution-contract-v2-admission-untrusted');
            }
            if (!input.approvedPolicy) {
                throw new Error('execution-contract-v2 policy approval is required with chain creation');
            }
            const { policy, approval, approvalRef, artifactIdentity } = input.approvedPolicy;
            const expectedIdentity = canonicalDigest({ approvalRef, policyRef: policy.ref });
            if (!input.workspaceDir || input.workspaceDir !== input.v2Admission.expectedRepoDir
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
                || policy.body.repo.repoDir !== input.v2Admission.expectedRepoDir) {
                throw new Error('execution-contract-v2 policy approval does not match the trusted admission context');
            }
            const acceptance = input.v2Admission.acceptance;
            if (acceptance) {
                if (!isV2AcceptanceBinding(acceptance)
                    || acceptance.sessionId !== input.ownerSessionId
                    || acceptance.repoDir !== input.workspaceDir || acceptance.workspaceDir !== input.workspaceDir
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
        }
        else if (input.approvedPolicy) {
            throw new Error('policy approval is only valid for an execution-contract-v2 chain');
        }
        const chain = {
            id: nid('ch'),
            title: input.title,
            status: 'planning',
            rootTaskId: null,
            specCardId: null,
            ownerSessionId: input.ownerSessionId,
            workspaceDir: input.workspaceDir ?? null,
            checklistContractVersion: input.checklistContractVersion === 1 ? 1 : null,
            executionContractVersion: input.executionContractVersion === 2 ? 2 : null,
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
            }, (state) => {
                if (chain.v2Acceptance) {
                    const prior = [...state.chains.values()].find(existing => existing.v2Acceptance?.requestId === chain.v2Acceptance.requestId);
                    if (prior) {
                        if (canonicalDigest(prior.v2Acceptance) !== canonicalDigest(chain.v2Acceptance)) {
                            throw new Error('execution-contract-v2 acceptance request was already consumed with a different binding');
                        }
                        result = prior;
                        return null;
                    }
                }
                return [
                    {
                        chainId: chain.id, taskId: null, kind: 'chain/created',
                        payload: { ...chain }, author: actor, at: Date.now(),
                    },
                    storedContractEvent({
                        type: 'contract/policy-approved',
                        chainId: chain.id,
                        policy,
                        approval,
                    }, null),
                ];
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
                if (!chain || chain.v2Acceptance?.requestId !== idempotencyKey) {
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
                if (!card || !chain || chain.v2Acceptance?.requestId !== idempotencyKey) {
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
     *  非 executing 调用即抛（fail-closed）；人工恢复=GUI 删链重跑（blocked 无出边）。 */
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
    /** 链缺能力快照留痕（仅 system 机械记账）：旧链/手工建链无 preflight，按 local 继续。 */
    async noteCapabilityMissing(chainId) {
        await this.chainOf(chainId);
        return this.emit({ chainId, taskId: null, kind: 'chain/capability-missing', payload: { reason: 'alarm-skip:capabilities-missing' }, author: 'system', at: Date.now() });
    }
    async createTask(input, actor) {
        if (!can('create-task', actor, null))
            throw new Error('permission denied');
        // 工具边界硬拦：provided must be legal——空标题卡不得入库（GUI 曾现空标题链/卡）
        if (!input.title || !input.title.trim())
            throw new Error('title required');
        const chain = await this.chainOf(input.chainId);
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
    /** Record a v2 role session only after the host creation and persistence flush succeed. */
    async recordSessionCreated(taskId, sessionId, actor) {
        const task = this.state.tasks.get(taskId);
        if (actor !== 'system' || !task || task.status !== 'running'
            || this.state.chains.get(task.chainId)?.executionContractVersion !== 2
            || sessionId !== task.sessionId || task.resumeSessionId !== null) {
            throw new Error('invalid v2 session creation receipt');
        }
        if (this.state.events.some((event) => event.taskId === taskId && event.kind === 'task/session-created')) {
            throw new Error('duplicate v2 session creation receipt');
        }
        await this.emit({ chainId: task.chainId, taskId, kind: 'task/session-created', payload: { sessionId }, author: actor, at: Date.now() });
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
    async completeTaskOnce(taskId, handoff, actor, opts) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        const contractChain = this.state.chains.get(t.chainId);
        if (!contractChain || contractChain.id !== t.chainId)
            throw new Error('unknown chain: ' + t.chainId);
        const executionContractMode = executionContractModeOf(contractChain.executionContractVersion);
        if (!can('complete', actor, t, opts))
            throw new Error('permission denied');
        if (executionContractMode === 'v2' && ((t.assignee === 'd' && t.mode === 'execute') || (t.assignee === 'p' && t.mode === 'openspec')) && t.status === 'done') {
            const stored = this.state.handoffs.get(taskId);
            if (stored && sameV2CompletionRequest(handoff, stored, t.assignee !== 'p'))
                return t;
            throw new Error('task already completed with a different delivery request: ' + taskId);
        }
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
        if (t.assignee === 'd' && t.mode === 'execute' && actor !== 'human' && !hasDeliveryEvidence(handoff)) {
            throw new Error('delivery evidence required: D(execute) complete must carry changed_files + (commit_hash|push)');
        }
        // TDD 声明闸（2026-08-26）：D(execute) 完成必须带 tdd 声明（test_files 非空 或 skipped.reason 非空），
        // 否则抛错——防止 D 完全不声明测试；顺序真伪由 DT 评审闸兜底。human 信任锚可豁免（同上）。
        if (executionContractMode !== 'v2' && t.assignee === 'd' && t.mode === 'execute'
            && actor !== 'human' && !hasTddDeclaration(handoff)) {
            throw new Error('tdd declaration required: D(execute) complete must carry tdd = { test_files: [...] } or tdd = { skipped: { reason } }');
        }
        // v2 D 的完整交付由共享 descriptor 校验；系统生成的 package_assessment 视图是软输入，
        // 所以该字段不参与硬拒收。自动 RED 引用另绑定真实持久 run/assessment。v1 保留 legacy delegation。
        {
            const metadata = handoff.metadata ?? {};
            if (executionContractMode === 'v2' && t.assignee === 'd' && t.mode === 'execute' && actor !== 'human') {
                const delivery = this.v2DDeliveryErrors(t, handoff);
                if (delivery.errors.length > 0) {
                    const reason = 'D delivery invalid: ' + delivery.errors.join('; ');
                    if (delivery.category === 'correctable') {
                        await this.rejectCompletion(t, 'd-delivery-invalid', delivery.errors, reason);
                    }
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
            }
            else if (metadata['delegation'] !== undefined) {
                const errs = executionContractMode === 'v2'
                    ? this.v2DelegationErrors(t, metadata['delegation'])
                    : validateDelegation(metadata['delegation']);
                if (errs.length > 0) {
                    const reason = 'delegation invalid: ' + errs.join('; ');
                    await this.rejectCompletion(t, 'delegation-invalid', errs, reason);
                }
            }
        }
        // PT pass 建议转交闸（v2）：PT pass 留档的非阻塞建议必须由 D 原文完整复制进卡正文
        // 末尾的「评审遗留建议」节。权威原文来自已接受的 PT 评审记录，建议行由唯一渲染器
        // formatIssues 产出（提示词注入与此处校验读同一份文本），角色可自行取舍但不得改写转交形式。
        if (executionContractMode === 'v2' && t.assignee === 'd' && t.mode === 'execute') {
            const adviceLines = formatIssues(extractPtPassSuggestions(this.state, t.chainId))
                .split('\n')
                .filter(line => line.trim().length > 0);
            const adviceErrors = adviceTransferErrors({ expectedLines: adviceLines, body: t.body ?? '' });
            if (adviceErrors.length > 0) {
                const reason = 'PT pass advice not transferred: ' + adviceErrors.join('; ');
                await this.emit(this.blockedEvent(t, reason));
                throw new Error(reason);
            }
        }
        // 评审证据闸：PT/DT 完成必须带机械校验合法的 review_evidence（缺证据拒绝 pass）。
        // human 为信任锚（GUI 强制收尾）可豁免。
        const executionContractV2 = executionContractMode === 'v2';
        let preparedReview = null;
        if ((t.assignee === 'pt' || t.assignee === 'dt') && (executionContractV2 || actor !== 'human')) {
            if (t.assignee === 'dt' && t.mode === 'review-impl' && this.state.chains.get(t.chainId)?.checklistContractVersion === 1) {
                const resolved = resolveChainChecklistContract(this.state, t.chainId);
                if (resolved.kind === 'invalid') {
                    const reason = 'checklist contract invalid: ' + resolved.errors.join('; ');
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
            }
            // DT 一致性输入通道（C7）：从 DT 卡 parents（D 交卡/返工卡，返工缺声明时沿 reworkOfTaskId 回溯原 D 卡）解析 D 声明的 tdd.runner。
            const dRunner = t.assignee === 'dt' ? resolveDeclaredRunner(t.parents, this.state.handoffs, this.state.tasks) : null;
            const specCardId = this.state.chains.get(t.chainId)?.specCardId;
            const unavailablePlan = t.assignee === 'dt'
                && (specCardId ? this.state.specCards.get(specCardId)?.tddPlan?.mode : undefined) === 'unavailable';
            const resolvedReviewContext = executionContractV2
                ? this.reviewContext(t, this.state)
                : null;
            const reviewValidationOptions = executionContractV2
                ? resolvedReviewContext
                    ? { executionContractVersion: 2, context: resolvedReviewContext }
                    : null
                : { executionContractVersion: 1 };
            const effectiveReviewContext = resolvedReviewContext ?? (t.assignee === 'pt' || t.assignee === 'dt'
                ? resolveReviewDeliveryContext(this.state, t, t.assignee)
                : null);
            if (executionContractV2 && (t.assignee === 'pt' || t.assignee === 'dt')) {
                const providerPreflight = await this.reviewCompletionPreflight?.(t) ?? null;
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
                    throw new Error(prepared.code + ': ' + prepared.paths.join('; '));
                }
                const preparedResult = prepared.value.review;
                const needsEvidence = isPlanReviewResult(preparedResult)
                    ? preparedResult.verdict === 'needs-evidence'
                    : preparedResult.acceptance === 'needs-evidence';
                if (needsEvidence) {
                    throw new Error('contract-v2 needs-evidence: collect the requested evidence and re-submit the review without completing the task');
                }
                if (isDeliveryReviewResult(preparedResult)
                    && preparedResult.acceptance === 'method-revision-required') {
                    const reason = 'contract-v2 method-revision-required: preserve the accepted result and request a formal method revision through the controlled D path';
                    await this.emitBatch([
                        storedContractEvent({
                            type: 'contract/review-recorded',
                            chainId: t.chainId,
                            review: prepared.value.record,
                        }, t.id),
                        this.blockedEvent(t, reason),
                    ]);
                    throw new Error(reason);
                }
                preparedReview = prepared.value;
            }
            else {
                const missing = validateReviewEvidence(t.assignee === 'pt' ? 'pt' : 'dt', handoff, t.assignee === 'dt' && this.state.chains.get(t.chainId)?.checklistContractVersion === 1, dRunner, unavailablePlan, reviewValidationOptions ?? {
                    executionContractVersion: 2,
                    contextUnavailableReason: 'review-target-unavailable',
                });
                if (missing.length > 0) {
                    throw new Error('review evidence required: ' + missing.join(', '));
                }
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
                await this.rejectCompletion(t, 'delivery-required', missing, 'delivery required: ' + missing.join(', '));
            }
        }
        if (executionContractMode === 'v2' && t.assignee === 'w' && t.mode === 'kb') {
            const publication = this.state.contracts?.publications.get(taskId) ?? null;
            const phase = t.parents.some(parentId => this.state.tasks.get(parentId)?.assignee === 'd') ? 'w3' : 'w2';
            const errors = validatePublicationDeliveryAgainstDescriptor(phase, handoff.metadata ?? {}, publication, taskId);
            if (errors.length > 0) {
                const reason = 'publication receipt invalid: ' + errors.join('; ');
                await this.emit(this.blockedEvent(t, reason));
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
            if (chain.checklistContractVersion !== 1 && !this.state.events.some((event) => event.chainId === t.chainId && event.kind === 'chain/checklist-legacy')) {
                await this.emit({ chainId: t.chainId, taskId, kind: 'chain/checklist-legacy', payload: {}, author: 'system', at: Date.now() });
            }
        }
        let v2CompletionGuard = null;
        // Contract-v2 branches before the legacy verdict path; a v2 failure never degrades into
        // task/gate-skipped or task/completed. PT/DT share the trusted current-target boundary.
        if (executionContractMode === 'v2' && (t.assignee === 'd' || t.assignee === 'dt')) {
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
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
            }
            if (t.assignee === 'd') {
                if (!gateV2Hook) {
                    const reason = 'contract-v2 gate unavailable: verified v2 gate integration is not wired';
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                const worktreeDir = String((handoff.metadata ?? {})['worktree_dir'] ?? '');
                const branch = String((handoff.metadata ?? {})['branch'] ?? '');
                const commitHash = String((handoff.metadata ?? {})['commit_hash'] ?? '');
                const active = this.state.contracts.active.get(t.chainId);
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
                    if (result.outcome.kind === 'correctable') {
                        await this.rejectCompletion(t, `contract-v2-${result.outcome.kind}`, result.outcome.paths, reason);
                    }
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                if (result.outcome.kind === 'true-failure') {
                    const trueFailure = result.outcome;
                    let alreadyBlocked = false;
                    for (const failure of trueFailure.failures) {
                        const assessment = [...(this.state.contracts?.assessments.values() ?? [])]
                            .find(value => value.runId === trueFailure.runId);
                        if (assessment && assessment.category === 'true-test-failure') {
                            const admission = await this.recordContractFailure(trueFailure.runId, assessment.id, failure.obligationId);
                            if (admission.decision === 'human-decision-required')
                                alreadyBlocked = true;
                        }
                    }
                    const reason = 'contract-v2 true-failure: ' + result.outcome.failures.map(value => `${value.obligationId} ${value.count}/${value.limit}`).join(', ');
                    if (!alreadyBlocked)
                        await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                // 一对一绑定的前提是 runRefs 本身无重复：先去重会把「同一个 GREEN run 被列两次」
                // 悄悄洗成合法输入，弱化一对一断言。原始列表长度必须与去重后一致。
                const rawRunRefs = result.outcome.runRefs;
                const runRefs = [...new Set(rawRunRefs)];
                if (runRefs.length !== rawRunRefs.length) {
                    const reason = 'contract-v2 GREEN run set repeats a run reference';
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                if (!result.run || runRefs.length === 0
                    || !runRefs.includes(result.run.id)) {
                    const reason = 'contract-v2 ready outcome lacks a persisted GREEN run set';
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                const latest = this.state.contracts?.active.get(t.chainId);
                if (!latest || canonicalDigest(latest.policyRef) !== canonicalDigest(active.policyRef)
                    || canonicalDigest(latest.planRef) !== canonicalDigest(active.planRef)
                    || runRefs.some(runRef => !this.state.contracts?.runs.has(runRef))) {
                    const reason = 'contract-v2 active references or GREEN evidence changed before completion';
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
                }
                v2CompletionGuard = {
                    policyRef: active.policyRef,
                    planRef: active.planRef,
                    runRefs,
                    verifyCurrent: result.outcome.completionGuard ?? null,
                };
                const activePlan = this.state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
                if (!activePlan) {
                    const reason = 'contract-v2 active plan record is unavailable';
                    await this.emit(this.blockedEvent(t, reason));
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
                        await this.emit(this.blockedEvent(t, reason));
                        throw new Error(reason);
                    }
                    runsByItem.set(run.itemId, runRef);
                }
                const tddItemIds = new Set(items
                    .map(item => typeof item['itemId'] === 'string' ? item['itemId'] : '')
                    .filter(itemId => itemId.length > 0));
                if ([...automatedItemIds].some(itemId => !runsByItem.has(itemId))
                    || [...automatedItemIds].some(itemId => !tddItemIds.has(itemId))
                    || [...planItemIds].some(itemId => !tddItemIds.has(itemId))
                    || [...tddItemIds].some(itemId => !planItemIds.has(itemId))) {
                    const reason = 'contract-v2 GREEN runs or TDD items do not cover the active plan';
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error(reason);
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
                    payload: { protocol: 2, runRefs: result.outcome.runRefs, semanticUnknowns: result.outcome.semanticUnknowns },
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
        if (executionContractMode === 'v2' && t.assignee === 'pt' && preparedReview) {
            v2CompletionGuard = {
                policyRef: preparedReview.review.target.policyRef,
                planRef: preparedReview.review.target.planRef,
                runRefs: [],
                verifyCurrent: async () => true,
            };
        }
        // v2 断代：w:file 交付键随旧 w1 预取阶段移除，manifest 校验块同步删除
        // （validatePrefetchManifest 仍保留于 prefetch-manifest.ts，供清单 schema 校验复用）。
        // 执行闸：hook 由装配层注入（gate-policy 派生前置门 + 宿主 ShellExecutor 真执行 + 日志闸降级留痕），
        // 三态语义：null=silent-skip（不适用，零事件）；{skipped}=alarm-skip（legacy/核验不可得/**环境类**，
        // **不计入 bounces 预算**——走 task/gate-skipped，天然不增长下面的计数）；
        // 计划边界冲突进可恢复人工确认态，不计执行失败；真实执行/证据闸失败才计 bounces。**无 human 豁免**（2026-09-02 决议收紧）；
        // ok=false → gate-failed 事件 + 拒绝 complete（卡留 running，throw 经工具边界回 D 会话）；
        // 当前 TDD 计划版本打回 ≥MAX_GATE_BOUNCES → gave_up 转人工；新计划版本有独立预算。
        if (executionContractMode !== 'v2' && this.gateHook) {
            const specCardId = this.state.chains.get(t.chainId)?.specCardId;
            const tddPlanRevision = specCardId ? this.state.specCards.get(specCardId)?.tddPlanRevision ?? 0 : 0;
            const verdict = await this.gateHook(t, handoff, { tddPlanRevision });
            if (verdict !== null) {
                if ('planReviewRequired' in verdict) {
                    const reason = `tdd-plan-review-required: ${verdict.detail}`;
                    await this.emit(this.blockedEvent(t, reason));
                    throw new Error('TDD plan revision required; task blocked until the human confirms a revised plan: ' + verdict.detail);
                }
                else if ('skipped' in verdict) {
                    // 警报放行：留痕后照常 completed（④ 诚实纯文档场景不被打扰，谎报由 DT/人工下游兜底）
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/gate-skipped', payload: { reason: verdict.reason }, author: 'system', at: Date.now() });
                }
                else {
                    if (verdict.ok && verdict.canonicalTdd) {
                        const priorTdd = handoff.metadata?.['tdd'];
                        const tddMetadata = priorTdd && typeof priorTdd === 'object' && !Array.isArray(priorTdd)
                            ? priorTdd : {};
                        handoff = { ...handoff, metadata: { ...(handoff.metadata ?? {}), tdd: { ...tddMetadata, ...verdict.canonicalTdd } } };
                    }
                    await this.emit({ chainId: t.chainId, taskId, kind: verdict.ok ? 'task/gate-passed' : 'task/gate-failed',
                        payload: { detail: verdict.detail, tddPlanRevision }, author: 'system', at: Date.now() });
                    if (!verdict.ok) {
                        const bounces = this.state.events.filter((e) => e.taskId === taskId && e.kind === 'task/gate-failed'
                            && (typeof e.payload['tddPlanRevision'] === 'number' ? e.payload['tddPlanRevision'] : 0) === tddPlanRevision).length;
                        const escalated = bounces >= MAX_GATE_BOUNCES;
                        if (escalated) {
                            await this.blockTask(taskId, `gave_up: gate bounced ${bounces} times — 转人工核对`, 'system');
                        }
                        // throw 文案区分升级态（评审 Minor）：blocked 后 D 会话不应误以为还能重试
                        throw new Error('gate failed' + (escalated ? '（已转人工核对，请勿盲目重试）' : '') + ': ' + verdict.detail);
                    }
                }
            }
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
                if ('legacy' in verdict) {
                    if (!this.state.events.some((e) => e.chainId === t.chainId && e.kind === 'chain/checklist-legacy')) {
                        await this.emit({ chainId: t.chainId, taskId, kind: 'chain/checklist-legacy', payload: { warning: verdict.warning }, author: 'system', at: Date.now() });
                    }
                }
                else if (!verdict.ok) {
                    // A reviewer naming a ref absent from the approved checklist is a
                    // correctable citation error: return it to the same running card.
                    if (/^checklist-review-refs-out-of-scope:/.test(verdict.reason)) {
                        await this.rejectCompletion(t, 'checklist-review-refs-out-of-scope', verdict.reason.slice('checklist-review-refs-out-of-scope:'.length).split(',').map(value => value.trim()), verdict.reason);
                    }
                    await this.emit(this.blockedEvent(t, verdict.reason));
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
                const completionPreflight = async () => {
                    const current = this.state;
                    const currentTask = current.tasks.get(t.id);
                    const currentActive = current.contracts?.active.get(t.chainId);
                    const currentRuns = guard.runRefs.map(runRef => current.contracts?.runs.get(runRef));
                    if (!currentTask || currentTask.status !== 'running'
                        || t.assignee !== 'pt' && (!currentActive
                            || canonicalDigest(currentActive.policyRef) !== canonicalDigest(guard.policyRef)
                            || canonicalDigest(currentActive.planRef) !== canonicalDigest(guard.planRef))
                        || currentRuns.some(run => !run || run.chainId !== t.chainId
                            || (preparedReview ? false : run.taskId !== t.id))) {
                        throw new Error('contract-v2 active references or GREEN evidence changed before completed');
                    }
                    if (preparedReview) {
                        const currentContext = this.reviewContext(currentTask, current);
                        if (!currentContext || currentContext.phase !== t.assignee
                            || !sameReviewTarget(currentContext.currentTarget, preparedReview.review.target)) {
                            throw new Error('contract-v2 current review target changed before completed');
                        }
                    }
                    const verifyCurrent = guard.verifyCurrent ?? this.gateV2CompletionHook;
                    if (!verifyCurrent || !await verifyCurrent({
                        chainId: t.chainId,
                        taskId: t.id,
                        worktreeDir: String((handoff.metadata ?? {})['worktree_dir'] ?? ''),
                        branch: String((handoff.metadata ?? {})['branch'] ?? ''),
                        commitHash: String((handoff.metadata ?? {})['commit_hash'] ?? ''),
                        policyRef: guard.policyRef,
                        planRef: guard.planRef,
                        runRefs: guard.runRefs,
                    })) {
                        throw new Error('contract-v2 current input binding changed before completed');
                    }
                };
                const completionBuild = (state) => {
                    const active = state.contracts?.active.get(t.chainId);
                    const runs = guard.runRefs.map(runRef => state.contracts?.runs.get(runRef));
                    if (t.assignee !== 'pt' && (!active
                        || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                        || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef))
                        || runs.some(run => !run || run.chainId !== t.chainId || (preparedReview ? false : run.taskId !== t.id)
                            || run.origin !== 'd-gate'
                            || canonicalDigest(run.policyRef) !== canonicalDigest(guard.policyRef)
                            || canonicalDigest(run.planRef) !== canonicalDigest(guard.planRef))) {
                        throw new Error('contract-v2 active references or GREEN evidence changed before completed');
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
                        return [
                            storedContractEvent({
                                type: 'contract/review-recorded',
                                chainId: t.chainId,
                                review: preparedReview.record,
                            }, t.id),
                            ...(adoption ? [storedContractEvent(adoption, null)] : []),
                            ...(terminal ? [terminal] : []),
                            {
                                chainId: t.chainId, taskId, kind: 'task/completed',
                                payload: { ...handoff }, author: actor, at: Date.now(),
                            },
                        ];
                    }
                    return [{
                            chainId: t.chainId, taskId, kind: 'task/completed',
                            payload: { ...handoff }, author: actor, at: Date.now(),
                        }];
                };
                await this.emitBatchAfterPreflight(completionPreflight, completionBuild);
            }
            catch (error) {
                const reason = 'contract-v2 active references or GREEN evidence changed before completed';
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
                }
                await this.emit(this.blockedEvent(t, reason));
                throw error instanceof Error && error.message.includes('changed before completed')
                    ? error : new Error(reason);
            }
        }
        else if (executionContractMode === 'v2' && t.assignee === 'p' && t.mode === 'openspec') {
            await this.emitBatch(state => {
                const current = state.tasks.get(taskId);
                if (!current || current.status !== 'running')
                    throw new Error('contract-v2 P task changed before completed');
                return [...this.proposePlanFromP(state, current, handoff),
                    { chainId: t.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author: actor, at: Date.now() }];
            });
        }
        else {
            await this.emit({ chainId: t.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author: actor, at: Date.now() });
        }
        // W2/W3 完成 → 调度层互链登记（拿 page_path 机械写三方互链）。
        // 仅 w:kb 触发（P/D/PT/DT 不涉 KB 页互链）；钩子内异常不阻断 completeTask（登记失败仅记 warning）。
        if (t.assignee === 'w' && t.mode === 'kb' && this.onTaskCompletedHook) {
            try {
                await this.onTaskCompletedHook(taskId);
            }
            catch (error) {
                console.error('[dsh-swarm] task completion linkage hook failed: ' + String(error));
            }
        }
        // W3 执行收尾规则：最后一个执行任务是 W3（w/kb），D(execute) 已 done 且交付证据满足，且无未终态任务时，
        // 先进入 awaiting-merge-confirm；仅确认合入并通过远端验证，或明确没有 D feature branch 时，链才 completed。
        // 收紧判据：中间阶段（如 P done 后 W2 尚未创建）无未终态任务也不得误收链。
        // D(execute) 无产物证据 → 不进入合入请求或完成态（human 强制 complete 的 D 卡同样被拦截，防漂移被掩盖）。
        // 'align' 为旧链路兼容（只读对齐/校验语义已废弃，新卡一律 'execute'）。
        const terminal = ['done', 'archived'];
        const chain = this.state.chains.get(t.chainId);
        const chainTasks = [...this.state.tasks.values()].filter((x) => x.chainId === t.chainId);
        const openTasks = chainTasks.filter((x) => !terminal.includes(x.status));
        const dTask = chainTasks.find((x) => (x.mode === 'execute' || x.mode === 'align') && x.status === 'done');
        const dDone = !!dTask;
        const dEvidenceOk = dTask ? (dTask.mode === 'align' ? true : hasDeliveryEvidence(this.state.handoffs.get(dTask.id))) : false;
        const completedEvents = this.state.events.filter((e) => e.chainId === t.chainId && e.kind === 'task/completed' && e.taskId);
        const lastTask = completedEvents.length ? this.state.tasks.get(completedEvents[completedEvents.length - 1].taskId) : undefined;
        const w3Done = !!lastTask && lastTask.assignee === 'w' && lastTask.mode === 'kb' && dDone && dEvidenceOk;
        if (chain && chain.status === 'executing' && openTasks.length === 0 && w3Done) {
            try {
                if (this.onChainExecutionDoneHook)
                    await this.onChainExecutionDoneHook(t.chainId);
            }
            catch (error) {
                console.error('[dsh-swarm] chain execution-done hook failed: ' + String(error));
            }
            // Audit always precedes this event; the hook is observational and cannot lose the terminal W3 event.
            if (this.state.chains.get(t.chainId)?.status === 'executing')
                await this.requestChainMerge(t.chainId);
        }
        return this.state.tasks.get(taskId);
    }
    /** W3 收尾后进入人工合入确认；没有 D feature branch 的旧链显式跳过合入并完成。 */
    async requestChainMerge(chainId) {
        const chain = await this.chainOf(chainId);
        if (chain.status !== 'executing')
            throw new Error('requestChainMerge requires executing chain, got: ' + chain.status);
        const tasks = [...this.state.tasks.values()].filter((task) => task.chainId === chainId);
        if (tasks.some((task) => !['done', 'archived'].includes(task.status))) {
            throw new Error('requestChainMerge requires all chain tasks terminal');
        }
        const dTask = tasks.find((task) => task.assignee === 'd' && (task.mode === 'execute' || task.mode === 'align') && task.status === 'done');
        const featureBranch = dTask ? String(this.state.handoffs.get(dTask.id)?.metadata['branch'] ?? '').trim() : '';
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
        return this.emit({ chainId, taskId: null, kind: 'chain/completed', payload: { mergeCompleted: true }, author: 'system', at: Date.now() });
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
        await this.chainOf(chainId); // 不存在则 throw
        if (!this.store.purge)
            throw new Error('event store does not support purge');
        await this.store.purge((ev) => ev.chainId === chainId);
        this.state = project(this.store.readAllSync());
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
        await this.emit(this.blockedEvent(t, reason, actor));
        return this.state.tasks.get(taskId);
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
        return this.state.tasks.get(taskId);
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
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('archive', actor, t))
            throw new Error('permission denied');
        // A blocked card has an explicit human disposition protocol. Archiving it
        // through the generic path would silently bypass the replacement and audit.
        if (t.status === 'blocked') {
            throw new Error('a blocked task must be released through its disposition; choose abandon to archive and rebuild');
        }
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/archived', payload: {}, author: actor, at: Date.now() });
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
                if (!current || !chain || chain.v2Acceptance?.requestId !== idempotencyKey) {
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
    /** 人工评审豁免（2026-09-15 恢复能力）：仅 human；要求目标 reviewStatus ∈ {failed, gave-up}（防误豁免 passed/pending）。
     *  先记 review/waived，再在同一持久化批次中关闭该评审创建的返工卡。 */
    async waiveReview(reviewTaskId, targetTaskId, reason, actor) {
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
                    batch.push(this.blockedEvent(task, 'waived-rework-closed'));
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
            return batch;
        });
        if (!events?.length)
            throw new Error('waiveReview batch was not committed');
        return events[0];
    }
    /** 评审失败返工卡创建（评审失败闭环）：原任务保持 done（不可变），新建返工卡继承 rework 字段。
     *  仅 system（can('create-rework-task')=system）；V 建执行卡、system 建返工卡。
     *  语义（2026-09-07 修正）：返工=该卡自己的独立会话——resumeSessionId 不继承源卡会话（置 null），
     *  首跑由 runTask create `kbn-<reworkId>`，卡自身失败重试再 resume 该会话；reworkOfTaskId 保留溯源。
     *  旧实现继承 source.sessionId 造成三方错位：runTask 首跑不消费它（hasRunHistory=false→create 新会话）、
     *  UI（BoardCard resumeSessionId??sessionId）却跳到源卡会话 → 「返工在后台跑但哪都找不到它」。 */
    makeReworkTask(source, reviewTaskId, issues, reason = '', state = this.state) {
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
                throw new Error('createReworkCycle found an incomplete existing rework');
            }
            const rework = this.makeReworkTask(source, reviewTask.id, input.issues, input.reason, state);
            const followup = {
                id: nid('t'), chainId: source.chainId, title: input.followup.title, body: input.followup.body,
                assignee: input.followup.assignee, status: 'todo', mode: input.followup.mode, priority: 1,
                parents: [rework.id], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: '',
                reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: rework.reviewAttempt, reviewStatus: 'not-required',
            };
            followup.sessionId = 'kbn-' + followup.id;
            result = { rework, review: followup };
            return [
                { chainId: rework.chainId, taskId: rework.id, kind: 'task/created', payload: { ...rework }, author: 'system', at: Date.now() },
                { chainId: followup.chainId, taskId: followup.id, kind: 'task/created', payload: { ...followup }, author: 'v', at: Date.now() },
            ];
        });
        return events ? result : null;
    }
    async snapshot() {
        // 重投影为权威（事件日志是唯一事实源；非法转换在此抛错）
        this.state = project(await this.store.readAll());
        return this.state;
    }
    async listTasks(opts = {}) {
        return [...this.state.tasks.values()].filter((t) => (opts.assignee === undefined || t.assignee === opts.assignee) &&
            (opts.status === undefined || t.status === opts.status));
    }
}
