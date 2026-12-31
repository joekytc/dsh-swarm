import { Service } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalizeAuthorizationPath, resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { checkRegisteredWorktree, checkWorktreeBinding } from './worktree-binding.js';
import { KanbanService, readBoardSnapshot } from '../domain/kanban-service.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { deliveryAnchorInitialDigest, unmodifiedInitialDeliveryFiles } from './delivery-worktree.js';
import { FileEventStore } from '../domain/event-store.js';
import { PlanningScanJournal } from './planning-scan-journal.js';
import { resolveReviewDeliveryContext } from '../dispatcher/contract-view.js';
import { matchesTddTestPattern } from '../domain/tdd-plan.js';
import { shellExecFrom } from './shell-runner.js';
import { checkIssueEvidence, resolveTargetWorktree } from './evidence-replay.js';
import { delegationT12TraceResults } from '../domain/delegation.js';
import { evaluateChecklistLifecycle } from './checklist-lifecycle.js';
import { greenBudgetDecision, pendingGreenRecords, UnresolvedGreen, unresolvedGreenRequests } from '../domain/contract-budget.js';
import { canonicalDigest, certifiesAssessmentCategory, } from '../domain/execution-contract.js';
import { approvedRepoBindings, commandSelectionFiles, greenSelectionIssue, greenSelectionMode, resolveContract } from '../domain/contract-policy.js';
import { currentReviewDeliveryCommit, latestGreenEvidence, reviewDeliveryTarget, reviewOutputRestricted, selectCurrentReviewEvidence } from '../domain/current-review-evidence.js';
import { buildContractTools } from '../tools/contract-tools.js';
import { brandScopedTool, registerScopedToolIdempotent } from '../roles/scoped-tool-registration.js';
import { createContractProductionExecution, } from './contract-production.js';
import { ContractPublicationService, verifyCompletedW3Publication } from './contract-publication.js';
import { queueCardRevisionAnswer } from './card-revision-approval.js';
import { notifyRevisionApprovalOwner } from './revision-notice.js';
import { verificationFailureDiagnostic } from './verification-diagnostic.js';
export class KanbanProvider extends Service {
    service;
    /** GUI retry 的任务执行器（由 startDispatcher 装配后注入；webServer 先于 agents 就绪时可为 null）。 */
    runner = null;
    /** 整链硬删除后的联动钩子（由 startDispatcher 装配注入）：dispatcher 游标同步 + V 编排 entry 清理。
     *  purge 收缩事件流后新事件 seq 可能低于运行中实例内存游标，若不同步则删链后新建链的可唤醒事件被永久跳过。 */
    onChainDeleted = null;
    /** 人工确认后的 dispatcher merge handler；没有 dispatcher 时 GUI 返回 503。 */
    onMergeConfirmed = null;
    contractArtifacts;
    /** Provider-local optional injection used by the main-session wiring after KanbanProvider construction. */
    runtimeContractArtifacts;
    runtimeConfigProvider;
    // 经 configProvider getter 读 effective 配置——配置面板改 wikiVault.baseUrl 后 kb_url 前缀校验热生效。
    constructor(ctx, config, configProvider, contractArtifacts) {
        super(ctx, 'kanban');
        const dir = config.storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir());
        this.contractArtifacts = contractArtifacts;
        this.runtimeContractArtifacts = contractArtifacts;
        this.runtimeConfigProvider = configProvider;
        this.service = new KanbanService(new FileEventStore(dir), () => configProvider.getEffective().wikiVault?.baseUrl, new PlanningScanJournal(join(dir, 'planning-journal')), (task, state) => {
            if (task.assignee !== 'pt' && task.assignee !== 'dt')
                return null;
            return resolveReviewDeliveryContext(state, task, task.assignee);
        }, () => configProvider.getEffective().contracts?.v2Admission ?? 'closed');
        // PR2 评审证据核验装配：DT 卡 complete 时三级核验（缺证标记/纸面核对/白名单重放）。
        // 非阻塞：结果只发 review/evidence-check 事件；重放开关默认关（真执行 AI 命令=非沙箱）。
        this.service.setEvidenceCheckHook(buildEvidenceCheckHook({
            configProvider, snapshot: () => this.service.snapshot(),
            // 执行器**惰性取**（同 gate hook 口径：构造期宿主服务可能未挂载）→ null 即 could-not-replay，不阻断
            exec: () => shellExecFrom(this.ctx),
        }));
        this.service.setGateV2Hook(async (task, handoff, context) => this.evaluateGateV2(task, context, handoff, false));
        this.service.setContractArtifactStore(this.runtimeContractArtifacts ?? null);
        this.service.setGreenFailureLimit(configProvider.getEffective().gates?.maxTrueGreenFailures ?? 5);
        this.installReviewCompletionPreflight();
        this.service.setGateV2CompletionHook(guard => this.verifyCompletionRuns(guard.runRefs, guard.signal));
        // OpenSpec checklist 生命周期闸装配：D/DT/W3 complete 前只读核对真实 tasks.md。
        // 执行目录：D=自身 handoff worktree_dir；DT/W3=语义父 D(execute) 卡的 worktree_dir（evidence-replay 同口径）。
        // 合同 tasksPath 是 P 主工作目录绝对源路径，执行副本 = 执行目录下同相对路径；D 普通轮证明逐 ref [ ]→[x]；关联返工证明修复提交，复审核对同组 refs resolved。
        // fail-closed：任何异常/缺证 → ok:false（由服务 emit task/blocked），不静默放行。
        this.service.setChecklistLifecycleHook(async (task, handoff, state) => {
            try {
                return await evaluateChecklistLifecycle(task, handoff, state, {
                    resolveExecutionDir: (t, h, s) => {
                        if (t.assignee === 'd' && t.mode === 'execute') {
                            const wt = (h.metadata ?? {})['worktree_dir'];
                            return typeof wt === 'string' && wt.trim() ? wt : null;
                        }
                        const parentsWithMeta = t.parents
                            .map((pid) => s.tasks.get(pid))
                            .filter((x) => Boolean(x))
                            .map((x) => ({
                            assignee: x.assignee, mode: x.mode,
                            metadata: (s.handoffs.get(x.id)?.metadata ?? {}),
                        }));
                        return resolveTargetWorktree(parentsWithMeta);
                    },
                    readText: (p) => readFile(p, 'utf8').then((content) => content, () => null),
                    readCommitDiff: (commitHash, relativeTasksPath, cwd) => gitShowFileDiff(cwd, commitHash, relativeTasksPath),
                    tddPlanOf: (t) => {
                        const chain = state.chains.get(t.chainId);
                        const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
                        return card?.tddPlan ?? null;
                    },
                });
            }
            catch (error) {
                console.error('[dsh-swarm] checklist lifecycle hook failed (fail-closed): ' + String(error));
                return { ok: false, reason: 'checklist lifecycle error: ' + String(error) };
            }
        });
    }
    /** Build one production v2 execution adapter from the authenticated tool surface. */
    async contractExecutionForTool(input) {
        const artifacts = this.runtimeContractArtifacts ?? this.contractArtifacts;
        return createContractProductionExecution({
            service: this.service,
            ctx: this.ctx,
            ...(artifacts ? { artifacts } : {}),
            timeoutMs: () => this.runtimeConfigProvider.getEffective().gates?.timeoutMs ?? 600_000,
        }, input);
    }
    /** Wake the chain owner only after the exact D request and block are durable. */
    notifyRevisionApprovalOwner(input) {
        const state = readBoardSnapshot(this.service);
        const chain = state.chains.get(input.chainId);
        const task = state.tasks.get(input.taskId);
        const request = state.contracts?.revisionRequests.get(input.candidateId);
        const checkpoint = state.contracts?.recoveries.get(`revision:${input.candidateId}`);
        if (!chain || !task || task.chainId !== chain.id || task.status !== 'blocked'
            || task.assignee !== 'd' || task.mode !== 'execute'
            || request?.chainId !== chain.id || request.taskId !== task.id
            || checkpoint?.step !== 'requested')
            return false;
        let agents;
        try {
            agents = this.ctx.get('agents');
        }
        catch {
            return false;
        }
        return notifyRevisionApprovalOwner(agents, chain.ownerSessionId, input);
    }
    async verifyCompletedW3Publication(state, taskId, readPage) {
        return verifyCompletedW3Publication({
            state, taskId, artifacts: this.runtimeContractArtifacts ?? this.contractArtifacts ?? null, readPage,
            verifyRunInputs: run => this.verifyCompletionContractInputs(run),
        });
    }
    async readCloseoutReviewArtifact(ref) {
        const store = this.runtimeContractArtifacts ?? this.contractArtifacts;
        if (!store)
            throw new Error('safe review artifact reader is unavailable');
        return store.readJson(ref);
    }
    async verifyCompletionRuns(runRefs, signal) {
        const contracts = readBoardSnapshot(this.service).contracts;
        const runs = runRefs.map(ref => contracts?.runs.get(ref));
        if (runs.some(run => !run))
            return false;
        const results = await Promise.all(runs.map(run => signal?.aborted || !run
            ? Promise.resolve(false)
            : this.verifyCompletionContractInputs(run, signal).catch(() => false)));
        if (results.some(result => !result))
            return false;
        return !signal?.aborted;
    }
    async verifyCompletionContractInputs(run, signal) {
        const execution = await this.contractExecutionForTool({
            taskId: run.taskId,
            sessionId: run.sessionId,
            agentCwd: run.before.worktreeDir,
            action: 'd-gate',
        });
        try {
            return signal ? await execution.verifyCompletionSnapshot(run, signal) : await execution.verifyCompletionSnapshot(run);
        }
        finally {
            await execution.dispose();
        }
    }
    /** Inject the same reviewed artifact store used by planning; absence remains fail-closed. */
    setContractArtifactStore(store) {
        this.runtimeContractArtifacts = store;
        this.service.setContractArtifactStore(store);
        this.installReviewCompletionPreflight();
    }
    /** Build a production publication coordinator over the same persisted board and artifact store. */
    contractPublicationService() {
        return new ContractPublicationService({
            kanban: this.service,
            artifacts: this.runtimeContractArtifacts ?? this.contractArtifacts ?? null,
            mode: this.runtimeConfigProvider.mode,
            pagePrefix: this.runtimeConfigProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/',
            verifyRunInputs: run => this.verifyCompletionContractInputs(run),
        });
    }
    installReviewCompletionPreflight() {
        this.service.setReviewCompletionPreflight(async (task) => {
            const state = readBoardSnapshot(this.service);
            if (task.assignee !== 'dt' || task.mode !== 'review-impl'
                || state.chains.get(task.chainId)?.executionContractVersion !== 2) {
                return null;
            }
            const sourceD = task.reworkOfTaskId
                ? state.tasks.get(task.reworkOfTaskId)
                : task.parents.length === 1 ? state.tasks.get(task.parents[0]) : undefined;
            const active = state.contracts?.active.get(task.chainId);
            const plan = active?.planRef
                ? state.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`)
                : undefined;
            const automated = plan?.body.items.filter(item => item.method === 'automated') ?? [];
            const docsOnly = !!plan?.body.items.length && plan.body.items.every(item => item.method === 'docs-only');
            if (docsOnly) {
                const handoff = sourceD && state.handoffs.get(sourceD.id);
                const policy = active && state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
                const deliveries = sourceD && policy && handoff
                    ? await gateDeliveries(state, sourceD, policy.body, handoff)
                    : null;
                if (sourceD?.status !== 'done' || !active?.planRef || !deliveries
                    || currentReviewDeliveryCommit(state, task.chainId, sourceD.id, active.policyRef, active.planRef) !== deliveries[0].commitHash) {
                    return {
                        ok: false, kind: 'needs-evidence', code: 'delivery-target-unavailable', paths: ['taskId'], evidenceRefs: [],
                        nextAction: 'Restore one completed same-chain D and current docs verification for every active docs-only item',
                    };
                }
                const target = resolveTargetRepoDir(sourceD, state);
                for (const { repo, worktreeDir, branch, commitHash } of deliveries) {
                    const binding = target.kind === 'resolved'
                        ? await checkRegisteredWorktree({ ...repo, targetRepoDir: repo.repoDir, worktreeDir }) : null;
                    const head = binding?.kind === 'registered' ? await probeGit(binding.workdir, ['rev-parse', 'HEAD']) : null;
                    // Untracked files (e.g. the P checklist) are outside the reviewed commit.
                    const status = binding?.kind === 'registered' ? await probeGit(binding.workdir, ['status', '--porcelain=v1', '--untracked-files=no']) : null;
                    if (binding?.kind !== 'registered' || binding.workdir !== worktreeDir || binding.branch !== branch
                        || head?.code !== 0 || head.stdout.trim() !== commitHash || status?.code !== 0 || status.stdout.length > 0) {
                        return {
                            ok: false, kind: 'needs-evidence', code: 'review-current-input-mismatch', paths: ['worktree'],
                            evidenceRefs: [], nextAction: 'Restore the delivered commit and a clean registered worktree before reviewing',
                        };
                    }
                }
                return null;
            }
            const selected = sourceD && active?.planRef
                ? selectCurrentReviewEvidence(state, task.chainId, sourceD.id, active.policyRef, active.planRef) : null;
            if (sourceD?.status !== 'done' || automated.length === 0 || !selected
                || !active?.planRef
                || !currentReviewDeliveryCommit(state, task.chainId, sourceD.id, active.policyRef, active.planRef)) {
                return {
                    ok: false,
                    kind: 'needs-evidence',
                    code: 'delivery-target-unavailable',
                    paths: ['taskId'],
                    evidenceRefs: [],
                    nextAction: 'Restore one completed same-chain D and current evidence for every active automated item',
                };
            }
            for (const run of selected.runs) {
                try {
                    if (!await this.verifyCompletionContractInputs(run)) {
                        return {
                            ok: false,
                            kind: 'needs-evidence',
                            code: 'review-current-input-mismatch',
                            paths: ['run'],
                            evidenceRefs: [`run:${run.id}`],
                            nextAction: 'Restore the delivered commit, clean worktree, and recorded run artifacts; use a controlled D rework if the delivery must change',
                        };
                    }
                }
                catch (error) {
                    return {
                        ok: false,
                        kind: 'needs-evidence',
                        code: 'review-current-input-verification-unavailable',
                        paths: ['verification'],
                        evidenceRefs: [`run:${run.id}`],
                        nextAction: `Restore current D code/input verification before completing DT: ${String(error)}`,
                    };
                }
            }
            return null;
        });
    }
    /**
     * Install the v2 execution tools into one D or DT agent scope.
     *
     * The DT needs the targeted re-verification tool for its independent review;
     * every tool still refuses a caller that is not the bound role.
     */
    installContractToolsForAgent(role, agentCtx, taskId, getCaller) {
        if (role !== 'd' && role !== 'dt')
            return;
        const registry = agentCtx.tools;
        if (!registry)
            throw new Error('required tool registry unavailable for contract tools');
        const contractTools = buildContractTools({
            kanban: this.service,
            getCaller,
            executionFor: input => this.contractExecutionForTool(input),
            ...(role === 'd' ? {
                verifyDItems: input => this.verifyDItems(input),
            } : {}),
            onRevisionRequested: input => queueCardRevisionAnswer(this.service, input.taskId, input.candidateId),
            readRunOutput: async ({ runId, stream, ref, caller }) => {
                const artifacts = this.runtimeContractArtifacts ?? this.contractArtifacts;
                if (!artifacts?.readOutput)
                    throw new Error('run output reader unavailable');
                if (caller.actor !== 'dt' || !caller.boundTaskId)
                    throw new Error('permission denied');
                const state = readBoardSnapshot(this.service);
                const task = state.tasks.get(caller.boundTaskId);
                const run = state.contracts?.runs.get(runId);
                if (!task || task.assignee !== 'dt' || task.mode !== 'review-impl' || task.chainId !== run?.chainId
                    || run.taskId !== task.parents[0])
                    throw new Error('run is not bound to this DT review');
                const active = state.contracts?.active.get(task.chainId);
                if (!active?.planRef || !selectCurrentReviewEvidence(state, task.chainId, run.taskId, active.policyRef, active.planRef)
                    ?.runs.some(current => current.id === run.id))
                    throw new Error('review evidence changed');
                if (reviewOutputRestricted(state.contracts?.plans.get(`${run.planRef.id}:${run.planRef.revision}`)
                    ?.body.items.find(item => item.id === run.itemId))) {
                    throw new Error('run output is not bound to an explicitly approved command item');
                }
                return artifacts.readOutput(runId, stream, ref);
            },
        });
        const allowed = role === 'd'
            ? new Set(['kanban_get_execution_contract', 'kanban_capture_tdd_red', 'kanban_request_tdd_revision', 'kanban_verify'])
            : new Set(['kanban_get_execution_contract', 'kanban_dt_recheck']);
        for (const tool of contractTools) {
            const name = tool.name;
            if (typeof name === 'string' && allowed.has(name)) {
                registerScopedToolIdempotent(agentCtx, registry, brandScopedTool(tool, { role, taskId }));
            }
        }
    }
    async verifyDItems(input) {
        const state = readBoardSnapshot(this.service);
        const active = state.contracts?.active.get(input.task.chainId);
        const resolved = state.contracts ? resolveContract(state.contracts, input.task.chainId) : null;
        if (!active?.policyRef || !active.planRef || !resolved?.ok || !resolved.value.plan) {
            return { ok: false, kind: 'needs-evidence', code: 'active-contract-unavailable', evidenceRefs: [], nextAction: 'Restore the adopted policy and plan before requesting D verification' };
        }
        const primaryRepo = approvedRepoBindings(resolved.value.policy.body)[0];
        const automatedItemIds = resolved.value.plan.body.items
            .filter(item => item.method === 'automated')
            .map(item => item.id);
        const anchor = primaryRepo
            ? deliveryAnchorForRepo(state.runtime, input.task.id, canonicalizeAuthorizationPath(primaryRepo.repoDir), value => canonicalizeAuthorizationPath(value) === canonicalizeAuthorizationPath(primaryRepo.repoDir))
            : undefined;
        if (!anchor?.worktreeDir || !anchor.branch) {
            return { ok: false, kind: 'needs-evidence', code: 'delivery-anchor-unavailable', evidenceRefs: [], nextAction: 'Restore the current D delivery anchor before requesting verification' };
        }
        const recovered = await this.closeInterruptedGreenRuns(input.task, input.sessionId, anchor.worktreeDir, input.itemIds);
        const context = {
            protocol: 2,
            taskId: input.task.id,
            taskChainId: input.task.chainId,
            sessionId: input.sessionId,
            policyRef: active.policyRef,
            planRef: active.planRef,
            worktreeDir: anchor.worktreeDir,
            branch: anchor.branch,
            commitHash: (await probeGit(anchor.worktreeDir, ['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim(),
            selectedFiles: [],
        };
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(context.commitHash)) {
            return { ok: false, kind: 'needs-evidence', code: 'delivery-commit-unavailable', evidenceRefs: [], nextAction: 'Restore the current D delivery commit before requesting verification' };
        }
        const prepared = await this.prepareGreenBatch(input.task, context, undefined, input.itemIds, recovered);
        if ('outcome' in prepared)
            return prepared.outcome;
        if ('docs' in prepared)
            return { ok: true, items: input.itemIds.map(itemId => ({ itemId, status: 'satisfied', evidence: 'docs-only' })) };
        const items = [];
        const successful = new Set();
        for (const entry of prepared.batch) {
            let run = entry.run;
            if ('request' in entry) {
                const execution = await this.contractExecutionForTool({
                    taskId: input.task.id, sessionId: input.sessionId,
                    agentCwd: entry.delivery.worktreeDir, action: 'd-gate',
                });
                try {
                    const result = await execution.run(entry.request);
                    if (!result.ok) {
                        items.push({ itemId: entry.item.id, status: 'failed', reason: {
                                kind: result.kind, code: result.code, paths: [...result.paths],
                                evidenceRefs: [...result.evidenceRefs], nextAction: result.nextAction,
                            } });
                        continue;
                    }
                    run = result.value;
                }
                finally {
                    await execution.dispose();
                }
            }
            if (!run)
                continue;
            const latest = readBoardSnapshot(this.service).contracts;
            const runId = run.id;
            const assessment = [...(latest?.assessments.values() ?? [])].find(value => value.runId === runId);
            const satisfied = assessment?.producer === 'system-adapter' && assessment.authorSessionId === run.sessionId
                && run.taskId === input.task.id && run.chainId === input.task.chainId && run.origin === 'd-gate'
                && run.itemId === entry.item.id && canonicalDigest(run.obligationIds) === canonicalDigest(entry.item.obligationIds)
                && canonicalDigest(run.policyRef) === canonicalDigest(active.policyRef)
                && canonicalDigest(run.planRef) === canonicalDigest(active.planRef)
                && matchesGateDelivery(run, entry.delivery)
                && canonicalDigest(run.before) === canonicalDigest(run.after)
                && certifiesAssessmentCategory(entry.item.verificationType, assessment.category);
            const assertionFailure = assessment?.producer === 'system-adapter' && assessment.category === 'true-test-failure'
                && run?.origin === 'd-gate' && run.taskId === input.task.id && run.chainId === input.task.chainId;
            const diagnostic = assertionFailure
                ? await verificationFailureDiagnostic(run, this.runtimeContractArtifacts ?? this.contractArtifacts)
                : null;
            if (satisfied)
                successful.add(entry.item.id);
            items.push({
                itemId: entry.item.id,
                status: satisfied ? 'satisfied' : 'pending',
                requestId: run.requestId,
                runId,
                assessment: assessment?.category ?? 'unknown',
                caseCount: assessment?.caseCount ?? null,
                observedFiles: assessment?.observedFiles?.slice() ?? null,
                ...(diagnostic ? {
                    diagnostic,
                    nextAction: (diagnostic.suites.length
                        ? 'Inspect the listed tests in the bound project. Fix relevant failures and reverify. '
                        : 'No suite locations are available in the bound output. Use the approved project test scope to reproduce the failure or report the run ID for evidence recovery. ')
                        + 'Baseline comparison is unavailable for this result. If failures appear unrelated, compare under the approved baseline conditions or report the missing evidence.',
                } : !satisfied ? {
                    nextAction: assessment?.category === 'stale'
                        ? 'Stabilize the approved inputs, then rerun this item.'
                        : assessment?.category === 'zero-tests'
                            ? 'Check the approved test selection against the project and reverify after restoring coverage.'
                            : assessment?.category === 'unknown'
                                ? assessment.explanation
                                : 'The system could not certify this run. Report the run ID and assessment for verification recovery before retrying.',
                } : {}),
            });
        }
        const currentState = readBoardSnapshot(this.service);
        const current = currentState.contracts?.active.get(input.task.chainId);
        if (!current || canonicalDigest(current.planRef) !== canonicalDigest(active.planRef)
            || canonicalDigest(current.policyRef) !== canonicalDigest(active.policyRef)) {
            return { ok: false, kind: 'correctable', code: 'active-contract-changed', completeEligible: false,
                items, nextAction: 'Refresh the current contract and verify only the applicable items.' };
        }
        const missing = new Set(automatedItemIds.filter(itemId => !successful.has(itemId)));
        const latest = latestGreenEvidence(currentState.contracts, input.task, active.policyRef, active.planRef);
        const pending = new Set(pendingGreenRecords(currentState.contracts, input.task).map(record => record.request.request.itemId));
        const unrequestedEvidence = resolved.value.plan.body.items.filter(item => missing.has(item.id)
            && !pending.has(item.id) && !input.itemIds.includes(item.id) && latest.has(item.id));
        if (unrequestedEvidence.length > 0) {
            const deliveries = await gateDeliveries(currentState, input.task, resolved.value.policy.body, undefined, context);
            if (deliveries) {
                for (const item of unrequestedEvidence) {
                    const evidence = latest.get(item.id);
                    const source = currentState.contracts.pendingRuns.get(evidence.run.requestId)?.request.request.methodSourceRef;
                    const run = await this.reusableGreenRun(evidence, item, deliveries[item.repoIndex ?? 0], source, null);
                    if (run)
                        missing.delete(item.id);
                }
            }
        }
        const remainingItemIds = automatedItemIds.filter(itemId => missing.has(itemId) || pending.has(itemId));
        const missingItemIds = remainingItemIds.filter(itemId => !pending.has(itemId));
        const deliveryNextAction = [
            missingItemIds.length ? `Missing current GREEN evidence: ${missingItemIds.join(', ')}. Verify only those items after resolving any listed cause.` : '',
            pending.size ? `Wait for or reconcile pending GREEN runs: ${[...pending].join(', ')}. Do not repeat an unresolved execution.` : '',
        ].filter(Boolean).join(' ');
        const unresolved = input.itemIds.filter(itemId => !successful.has(itemId));
        if (unresolved.length > 0) {
            const paths = unresolved.map(itemId => `plan.items.${itemId}`);
            const evidenceRefs = items.flatMap(value => {
                const runId = value && typeof value === 'object' ? value['runId'] : undefined;
                return typeof runId === 'string' ? [`run:${runId}`] : [];
            });
            return {
                ok: false,
                kind: 'needs-evidence',
                code: 'verification-incomplete',
                paths,
                evidenceRefs,
                items,
                remainingItemIds,
                completeEligible: false,
                nextAction: [
                    `Unresolved in this request: ${paths.join(', ')}. Follow the item's nextAction or reason.nextAction.`,
                    deliveryNextAction,
                ].filter(Boolean).join(' '),
            };
        }
        return { ok: true, items, remainingItemIds, completeEligible: remainingItemIds.length === 0 && pending.size === 0,
            ...(deliveryNextAction ? {} : { delivery: { taskId: input.task.id, worktree_dir: context.worktreeDir,
                    branch: context.branch, commit_hash: context.commitHash, greenRunRefsBoundOnCompletion: true } }),
            nextAction: deliveryNextAction
                ? `Requested items passed. ${deliveryNextAction}`
                : 'Requested items passed. All automated items have GREEN evidence. Call kanban_complete for the formal delivery checks. Use the current delivery facts and descriptor. GREEN references bind automatically. Do not search plugin sources or private logs.' };
    }
    /**
     * Settle selected GREEN requests and any unresolved requests from a superseded
     * contract. Keep their original identity, evidence and budget window.
     */
    async closeInterruptedGreenRuns(task, sessionId, agentCwd, itemIds) {
        const state = readBoardSnapshot(this.service);
        const contracts = state.contracts;
        const recorded = new Set();
        if (!contracts)
            return recorded;
        const active = contracts.active.get(task.chainId);
        const targets = pendingGreenRecords(contracts, task).filter(({ request: { request } }) => itemIds.includes(request.itemId)
            || (active && (canonicalDigest(active.planRef) !== canonicalDigest(request.expectedPlanRef)
                || canonicalDigest(active.policyRef) !== canonicalDigest(request.expectedPolicyRef))));
        for (const pending of targets) {
            const requestId = pending.request.request.requestId;
            if ([...contracts.runs.values()].some(run => run.requestId === requestId))
                recorded.add(requestId);
            const execution = await this.contractExecutionForTool({
                taskId: task.id, sessionId, agentCwd, action: 'd-gate',
            });
            try {
                await execution.closeInterruptedRun(pending.request.request);
            }
            catch {
                // Keep fail-closed: prepareGreenBatch still reports the unresolved request.
            }
            finally {
                await execution.dispose();
            }
        }
        return recorded;
    }
    async prepareGreenBatch(task, context, handoff, requestedItemIds, recoveredRequests) {
        const state = readBoardSnapshot(this.service);
        const contracts = state.contracts;
        const resolved = contracts ? resolveContract(contracts, task.chainId) : null;
        if (!resolved?.ok || !resolved.value.plan) {
            return { run: null, outcome: {
                    ok: false, kind: 'needs-evidence', code: 'active-contract-unavailable',
                    paths: ['policyRef', 'planRef'], evidenceRefs: [],
                    nextAction: 'Restore the approved policy and adopted plan before completing D',
                } };
        }
        if (canonicalDigest(resolved.value.policy.ref) !== canonicalDigest(context.policyRef)
            || canonicalDigest(resolved.value.plan.ref) !== canonicalDigest(context.planRef)) {
            return { run: null, outcome: {
                    ok: false, kind: 'correctable', code: 'active-contract-changed',
                    paths: ['policyRef', 'planRef'], evidenceRefs: [],
                    nextAction: 'Refresh the current contract and resubmit the completion request',
                } };
        }
        const pending = requestedItemIds ? pendingGreenRecords(contracts, task)
            .filter(record => requestedItemIds.includes(record.request.request.itemId)) : null;
        const unresolved = pending ? (pending.length ? new UnresolvedGreen(pending) : null) : unresolvedGreenRequests(contracts, task);
        if (unresolved)
            return { run: null, outcome: { ok: false, kind: 'correctable', ...unresolved } };
        const deliveries = await gateDeliveries(state, task, resolved.value.policy.body, handoff, context);
        if (!deliveries) {
            return { run: null, outcome: {
                    ok: false, kind: 'correctable', code: 'delivery-binding-mismatch', paths: ['worktree_dir', 'additional_deliveries'], evidenceRefs: [],
                    nextAction: 'Submit each approved repository in order with its current D anchor, branch and commit',
                } };
        }
        const items = resolved.value.plan.body.items;
        const issue = requestedItemIds
            ? requestedItemIds.map(itemId => greenSelectionIssue(items, resolved.value.policy.body, itemId)).find(Boolean)
            : greenSelectionIssue(items, resolved.value.policy.body);
        if (issue)
            return { run: null, outcome: {
                    ok: false, kind: 'correctable', code: issue.code, paths: [`${issue.id}.${issue.field}`],
                    evidenceRefs: [], nextAction: issue.nextAction,
                } };
        const requested = requestedItemIds ? new Set(requestedItemIds) : null;
        const automated = items.filter(item => item.method === 'automated' && (!requested || requested.has(item.id)));
        if (requested && automated.length !== requested.size) {
            return { run: null, outcome: {
                    ok: false, kind: 'correctable', code: 'verification-item-not-executable', paths: ['itemIds'], evidenceRefs: [],
                    nextAction: 'Select only automated items from the current adopted plan',
                } };
        }
        if (automated.length === 0) {
            return { docs: true, policy: resolved.value.policy, plan: resolved.value.plan, deliveries };
        }
        const methodSourcesByItem = new Map();
        const tdd = handoff?.metadata?.['tdd'];
        const tddItems = tdd && typeof tdd === 'object' && !Array.isArray(tdd)
            ? tdd['items'] : undefined;
        if (Array.isArray(tddItems)) {
            for (const value of tddItems) {
                if (!value || typeof value !== 'object' || Array.isArray(value))
                    continue;
                const record = value;
                if (typeof record['itemId'] === 'string' && typeof record['methodSourceRef'] === 'string') {
                    methodSourcesByItem.set(record['itemId'], record['methodSourceRef']);
                }
            }
        }
        const latestByItem = latestGreenEvidence(contracts, task, context.policyRef, context.planRef);
        const batch = [];
        for (const item of automated) {
            const delivery = deliveries[item.repoIndex ?? 0];
            const verifyStarted = performance.now();
            const evidence = latestByItem.get(item.id);
            const source = evidence ? contracts.pendingRuns.get(evidence.run.requestId)?.request.request.methodSourceRef : undefined;
            const expectedMethodSource = methodSourcesByItem.get(item.id) ?? null;
            const prior = await this.reusableGreenRun(evidence, item, delivery, source, expectedMethodSource);
            if (process.env['DSH_SWARM_TRACE_REUSE'] === '1') {
                console.debug('[dsh-swarm] GREEN', { item: item.id, repoIndex: item.repoIndex ?? 0,
                    decision: prior ? 'verified-reuse' : evidence ? 'inputs-unverified' : 'no-current-certified-run',
                    verifyMs: performance.now() - verifyStarted });
            }
            if (prior) {
                batch.push({ item, delivery, run: prior });
                continue;
            }
            if (evidence && recoveredRequests?.has(evidence.run.requestId)
                && evidence.assessment && !certifiesAssessmentCategory(item.verificationType, evidence.assessment.category)) {
                // Return the newly recovered result on this call. A failed or unknown
                // assessment is a reason to act on the report before another run.
                batch.push({ item, delivery, run: evidence.run });
                continue;
            }
            for (const obligationId of item.obligationIds) {
                const budget = this.service.currentGreenFailureBudget(task.chainId, obligationId);
                if (!budget) {
                    return { run: null, outcome: {
                            ok: false, kind: 'needs-evidence', code: 'green-failure-budget-unavailable',
                            paths: ['budgetLimits'], evidenceRefs: [],
                            nextAction: 'Restore the adopted per-obligation GREEN failure limit before another system run',
                        } };
                }
                const { count, limit } = budget;
                if (greenBudgetDecision(count, limit) === 'human-decision-required') {
                    return { run: null, outcome: {
                            ok: false, kind: 'needs-approval', code: 'green-failure-budget-exhausted',
                            paths: [obligationId], evidenceRefs: [],
                            nextAction: 'Obtain an explicit human decision before another automatic D GREEN run',
                        } };
                }
                if (count + budget.reservedCount >= limit) {
                    return { run: null, outcome: {
                            ok: false, kind: 'needs-evidence', code: 'runtime-green-run-slots-reserved',
                            paths: [obligationId], evidenceRefs: [],
                            nextAction: 'Wait for or reconcile the already reserved GREEN run before starting another run for this obligation',
                        } };
                }
            }
            let requestedSelection = item.selection.values;
            const mode = greenSelectionMode(item);
            if (mode === 'command') {
                requestedSelection = commandSelectionFiles(items, item.repoIndex);
            }
            if (mode === 'patterns') {
                const discovered = await discoverContractSelection(delivery.worktreeDir, item.selection.values);
                if (!discovered.ok) {
                    return { run: null, outcome: {
                            ok: false, kind: discovered.code === 'green-selection-empty' ? 'correctable' : 'needs-evidence', code: discovered.code,
                            paths: [item.id + '.selection'], evidenceRefs: [],
                            nextAction: discovered.code === 'green-selection-empty'
                                ? 'No regular files matched ' + item.id + '. Restore the approved inputs in the delivery worktree or request a method revision. Retry only after a change.'
                                : 'Restore access to the verified task worktree and its regular files before retrying ' + item.id,
                        } };
                }
                requestedSelection = discovered.files;
            }
            const methodSourceRef = methodSourcesByItem.get(item.id);
            batch.push({ item, delivery, run: null, request: {
                    requestId: nextGreenRequestId(contracts, task.id, resolved.value.policy.ref, resolved.value.plan.ref, item.id, delivery.commitHash),
                    chainId: task.chainId, taskId: task.id, itemId: item.id, origin: 'd-gate',
                    expectedPolicyRef: resolved.value.policy.ref, expectedPlanRef: resolved.value.plan.ref,
                    selectedFiles: requestedSelection,
                    ...(methodSourceRef === undefined ? {} : { methodSourceRef }),
                } });
        }
        return { batch };
    }
    async reusableGreenRun(evidence, item, delivery, source, expectedMethodSource) {
        if (!evidence || evidence.stale)
            return null;
        const { run, assessment } = evidence;
        if (!matchesGateDelivery(run, delivery) || (source !== undefined && source !== expectedMethodSource)
            || canonicalDigest(run.before) !== canonicalDigest(run.after)
            || canonicalDigest(run.obligationIds) !== canonicalDigest(item.obligationIds)
            || assessment?.producer !== 'system-adapter' || assessment.authorSessionId !== run.sessionId
            || !certifiesAssessmentCategory(item.verificationType, assessment.category)
            || !await this.verifyCompletionContractInputs(run))
            return null;
        return run;
    }
    async evaluateGateV2(task, context, handoff, allowExecution = true) {
        const contracts = readBoardSnapshot(this.service).contracts;
        const plan = contracts?.plans.get(`${context.planRef.id}:${context.planRef.revision}`);
        if (plan?.body.items.every(item => item.method === 'docs-only')) {
            // A revised docs-only plan has no valid kanban_verify item to settle the old work.
            await this.closeInterruptedGreenRuns(task, context.sessionId, context.worktreeDir, []);
        }
        const prepared = await this.prepareGreenBatch(task, context, handoff);
        if ('outcome' in prepared)
            return prepared;
        if ('docs' in prepared)
            return this.evaluateDocsOnlyGate(task, context, prepared.policy, prepared.plan, prepared.deliveries);
        const runRefs = [];
        const semanticUnknowns = [];
        let lastRun = null;
        for (const entry of prepared.batch) {
            const { item, delivery } = entry;
            let run;
            if (entry.run)
                run = entry.run;
            else {
                if (!allowExecution) {
                    const missing = prepared.batch.filter(value => !value.run).map(value => value.item.id);
                    // Availability only permits requesting verification. The execution
                    // adapter must still establish and persist the actual run evidence.
                    const canRequest = task.status === 'running' && task.assignee === 'd' && task.mode === 'execute'
                        && task.sessionId === context.sessionId && !!shellExecFrom(this.ctx);
                    return { run: null, outcome: {
                            ok: false,
                            kind: canRequest ? 'correctable' : 'needs-evidence',
                            code: 'green-verification-required',
                            paths: missing.map(id => `plan.items.${id}`),
                            evidenceRefs: [],
                            nextAction: canRequest
                                ? `Call kanban_verify with itemIds=${JSON.stringify(missing)}. Check each result and retry kanban_complete only after all required d-gate evidence is current.`
                                : 'Restore the bound D session and controlled execution adapter before requesting verification.',
                        } };
                }
                const execution = await this.contractExecutionForTool({
                    taskId: task.id, sessionId: context.sessionId,
                    agentCwd: delivery.worktreeDir, action: 'd-gate',
                });
                let result;
                try {
                    result = await execution.run(entry.request);
                }
                finally {
                    await execution.dispose();
                }
                if (!result.ok)
                    return { run: null, outcome: result };
                run = result.value;
            }
            const latest = readBoardSnapshot(this.service).contracts;
            const assessment = [...(latest?.assessments.values() ?? [])].find(value => value.runId === run.id);
            if (!assessment) {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'run-assessment-unavailable',
                        paths: ['assessment'], evidenceRefs: [], nextAction: 'Restore the persisted assessment for this GREEN run',
                    } };
            }
            if (assessment.category === 'true-test-failure') {
                const admissions = await this.service.recordContractFailures(run.id, assessment.id, assessment.failureObligationIds);
                const failures = admissions.map(admitted => ({
                    obligationId: admitted.entry.obligationId, count: admitted.count, limit: admitted.limit,
                }));
                return { run, outcome: { kind: 'true-failure', runId: run.id, failures } };
            }
            if (assessment.category === 'stale' || assessment.category === 'infrastructure'
                || assessment.category === 'zero-tests' || assessment.category === 'unknown') {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: `green-${assessment.category}`,
                        paths: ['run', 'assessment'], evidenceRefs: assessment.evidenceRefs.map(value => value.id),
                        nextAction: assessment.category === 'unknown'
                            ? greenUnknownNextAction(item)
                            : 'Correct the execution precondition and obtain a new verified GREEN run',
                    } };
            }
            if (!certifiesAssessmentCategory(item.verificationType, assessment.category)) {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'green-assessment-type-mismatch',
                        paths: ['run', 'assessment'], evidenceRefs: assessment.evidenceRefs.map(value => value.id),
                        nextAction: 'Use a current verification record matching the adopted item type',
                    } };
            }
            if (item.verificationType !== 'test')
                semanticUnknowns.push(item.id);
            const current = readBoardSnapshot(this.service);
            const currentActive = current.contracts?.active.get(task.chainId);
            const currentPlan = current.contracts?.plans.get(`${currentActive?.planRef?.id}:${currentActive?.planRef?.revision}`);
            const currentItem = currentPlan?.body.items.find(value => value.id === item.id);
            if (!currentActive
                || canonicalDigest(currentActive.policyRef) !== canonicalDigest(context.policyRef)
                || canonicalDigest(currentActive.planRef) !== canonicalDigest(context.planRef)
                || !currentItem || canonicalDigest(currentItem) !== canonicalDigest(item)
                || current.tasks.get(task.id)?.status !== 'running'
                || !matchesGateDelivery(run, delivery)
                || canonicalDigest(run.before) !== canonicalDigest(run.after)) {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'green-binding-stale',
                        paths: ['activeContract', 'task', 'run'], evidenceRefs: assessment.evidenceRefs.map(value => value.id),
                        nextAction: 'Refresh the active contract, task state, worktree and commit before retrying completion',
                    } };
            }
            runRefs.push(run.id);
            lastRun = run;
        }
        return { run: lastRun, outcome: {
                kind: 'ready-for-dt', runRefs, semanticUnknowns,
                completionGuard: guard => this.verifyCompletionRuns(guard.runRefs, guard.signal),
            } };
    }
    /**
     * Deliver a docs-only plan item without a command run.
     *
     * A docs-only item declares no runner, so there is nothing to execute and
     * no GREEN run to produce. What the system can still prove is the scope of
     * the delivery: the trusted Git difference of this round, compared against
     * the files the plan approved for that item. The result is a separate
     * verification record — it never claims that a command ran.
     */
    async evaluateDocsOnlyGate(task, context, policy, plan, deliveries = [{ ...context, repo: policy.body.repo }]) {
        const docsOnlyItems = plan.body.items.filter(item => item.method === 'docs-only');
        // Only a plan whose every item — and every approved policy requirement — is
        // docs-only has no command to run. Anything else must produce a GREEN run.
        const approvedMethods = new Set(policy.body.verificationRequirements.map(value => value.method));
        if (docsOnlyItems.length === 0 || [...approvedMethods].some(method => method !== 'docs-only')) {
            return { run: null, outcome: {
                    ok: false, kind: 'needs-evidence', code: 'green-verification-unavailable',
                    paths: ['plan.items'], evidenceRefs: [],
                    nextAction: 'Provide an adopted automated verification item or an approved completion path',
                } };
        }
        const scopes = [];
        const outsideScope = [];
        for (const [repoIndex, delivery] of deliveries.entries()) {
            const scope = await this.trustedChangedFiles(task, { ...context, ...delivery }, repoIndex);
            if (!scope) {
                return { run: null, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'docs-scope-unavailable',
                        paths: ['plan.items'], evidenceRefs: [],
                        nextAction: 'The trusted Git difference of this round could not be determined; bind the delivery to the approved worktree and commit, then resubmit',
                    } };
            }
            const changedFiles = [...scope.files].sort();
            const approvedFiles = new Set(docsOnlyItems.flatMap(item => (item.repoIndex ?? 0) === repoIndex && item.selection.kind === 'files' ? item.selection.values : []));
            outsideScope.push(...changedFiles.filter(file => !approvedFiles.has(file)));
            scopes.push({ changedFiles, baseSha: scope.baseSha });
        }
        const evidenceRefs = [];
        const verificationIds = [];
        for (const item of docsOnlyItems) {
            const repoIndex = item.repoIndex ?? 0;
            const { commitHash } = deliveries[repoIndex];
            const { changedFiles, baseSha } = scopes[repoIndex];
            const itemApproved = item.selection.kind === 'files' ? item.selection.values : [];
            const itemChanged = changedFiles.filter(file => itemApproved.includes(file));
            // Only a delivery that stays inside the approved scope earns a durable
            // verification record. A violation is reported to the caller with its
            // artifact; writing a record would let a rejected attempt look recorded.
            const category = outsideScope.length > 0 ? 'scope-violation' : 'satisfied';
            const explanation = outsideScope.length > 0
                ? `the delivery changed files outside the approved docs-only scope: ${outsideScope.join(', ')}`
                : `the trusted Git difference stayed inside the approved docs-only scope: ${itemChanged.join(', ') || 'no file change'}`;
            const record = {
                id: `docs-verification:${task.id}:${item.id}:${commitHash}`,
                chainId: task.chainId,
                taskId: task.id,
                sessionId: task.sessionId,
                policyRef: policy.ref,
                planRef: plan.ref,
                itemId: item.id,
                category,
                changedFiles,
                approvedFiles: itemApproved,
                expectedAssertions: item.expectedAssertions,
                commitHash,
                baseSha,
                evidenceRefs: [],
                explanation,
            };
            const artifact = await this.service.archiveDeliveryLintEvidence({
                schema: 'dsh-docs-verification/v1',
                chainId: task.chainId,
                taskId: task.id,
                policyRef: policy.ref,
                planRef: plan.ref,
                itemId: item.id,
                category,
                changedFiles,
                approvedFiles: itemApproved,
                expectedAssertions: item.expectedAssertions,
                commitHash,
                baseSha,
                explanation,
            });
            const stored = { ...record, evidenceRefs: [artifact] };
            if (category === 'satisfied')
                await this.service.recordDocsVerification(stored);
            evidenceRefs.push(artifact);
            verificationIds.push(stored.id);
        }
        if (outsideScope.length > 0) {
            return { run: null, outcome: {
                    ok: false, kind: 'correctable', code: 'docs-scope-violation',
                    paths: outsideScope, evidenceRefs,
                    nextAction: `The delivery changed files outside the approved docs-only scope: ${outsideScope.join(', ')}. Restrict the change to the approved files and resubmit`,
                } };
        }
        return { run: null, outcome: {
                kind: 'ready-for-dt',
                runRefs: [],
                semanticUnknowns: [],
                lintEvidenceRefs: evidenceRefs,
                docsVerificationIds: verificationIds,
                completionGuard: async (guard) => {
                    const current = readBoardSnapshot(this.service);
                    const active = current.contracts?.active.get(guard.chainId);
                    if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                        || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef))
                        return false;
                    const currentPlan = current.contracts?.plans.get(`${guard.planRef.id}:${guard.planRef.revision}`);
                    if (!currentPlan || canonicalDigest(currentPlan.body) !== plan.ref.digest
                        || guard.commitHash !== deliveries[0].commitHash)
                        return false;
                    for (const [index, delivery] of deliveries.entries()) {
                        const scope = await this.trustedChangedFiles(task, { ...context, ...delivery }, index);
                        if (!scope || scope.baseSha !== scopes[index].baseSha
                            || canonicalDigest([...scope.files].sort()) !== canonicalDigest(scopes[index].changedFiles))
                            return false;
                    }
                    for (const [index, item] of docsOnlyItems.entries()) {
                        const repoIndex = item.repoIndex ?? 0;
                        const record = current.contracts?.docsVerifications.get(verificationIds[index]);
                        if (!record || record.category !== 'satisfied' || record.itemId !== item.id
                            || record.commitHash !== deliveries[repoIndex].commitHash || record.baseSha !== scopes[repoIndex].baseSha
                            || canonicalDigest(record.changedFiles) !== canonicalDigest(scopes[repoIndex].changedFiles))
                            return false;
                    }
                    return true;
                },
            } };
    }
    /**
     * The trusted changed-file scope of this round.
     *
     * The scope is the final Git worktree difference from the round's baseline,
     * including untracked files. It never comes from delivery metadata: a model
     * cannot declare its own scope.
     *
     * New V2 deliveries use their persisted task worktree anchor; rework starts
     * at the completed source D commit rather than the original policy baseline.
     * A round that commits in two steps is linted over both steps.
     *
     * `null` means the difference could not be determined — the caller then
     * refuses the delivery instead of assuming a scope.
     */
    async trustedChangedFiles(task, context, repoIndex = 0) {
        const worktree = context.worktreeDir?.trim();
        if (!worktree)
            return null;
        const commit = context.commitHash?.trim();
        if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit))
            return null;
        const base = await this.lintDiffBase(task, context, repoIndex);
        if (!base)
            return null;
        if (readBoardSnapshot(this.service).runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1) {
            // Both assume-unchanged and skip-worktree let Git hide real tracked edits.
            // Do not treat a diff over such an index as complete evidence.
            const index = await probeGit(worktree, ['ls-files', '--cached', '-v', '-z']);
            if (index.code !== 0 || (index.stdout !== '' && !index.stdout.endsWith('\0'))
                || index.stdout.split('\0').filter(Boolean).some(entry => !entry.startsWith('H ')))
                return null;
        }
        const head = await probeGit(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']);
        if (head.code !== 0 || head.stdout.trim() !== commit)
            return null;
        const ancestor = await probeGit(worktree, ['merge-base', '--is-ancestor', base, commit]);
        if (ancestor.code !== 0)
            return null;
        // Compare the final worktree to the round anchor, not a union of intermediate
        // commits and status: a later revert must not lint an unchanged file.
        const round = await probeGit(worktree, [
            'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '--diff-filter=ACMRT', '-z', base, '--',
        ]);
        if (round.code !== 0)
            return null;
        const files = new Set(round.stdout.split('\0').filter(Boolean));
        const status = await probeGit(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
        if (status.code !== 0)
            return null;
        const untracked = new Set();
        for (const entry of status.stdout.split('\0').filter(Boolean)) {
            if (entry.length < 4 || entry[2] !== ' ')
                return null;
            const flags = entry.slice(0, 2);
            if (flags.includes('U') || flags === 'AA' || flags === 'DD')
                return null;
            if (flags === '??') {
                const path = entry.slice(3);
                untracked.add(path);
                files.add(path);
            }
        }
        const state = readBoardSnapshot(this.service);
        const policy = state.contracts?.active.get(task.chainId)
            ? state.contracts.policies.get(`${state.contracts.active.get(task.chainId).policyRef.id}:${state.contracts.active.get(task.chainId).policyRef.revision}`)
            : undefined;
        const anchor = policy
            ? deliveryAnchorForRepo(state.runtime, task.id, approvedRepoBindings(policy.body)[repoIndex]?.repoDir ?? '')
            : undefined;
        const initialPaths = new Set((anchor?.initialFiles ?? [])
            .filter(initial => initial.status === '??' && untracked.has(initial.path))
            .map(initial => initial.path));
        const unchangedHashes = new Map();
        for (const path of initialPaths) {
            const candidate = resolve(worktree, path);
            const rel = relative(worktree, candidate);
            if (rel.startsWith('..') || isAbsolute(rel))
                continue;
            try {
                const info = await lstat(candidate);
                if (!info.isFile() || info.isSymbolicLink())
                    continue;
                unchangedHashes.set(path, createHash('sha256').update(await readFile(candidate)).digest('hex'));
            }
            catch { /* an unreadable changed file remains in scope and fails closed later */ }
        }
        for (const path of unmodifiedInitialDeliveryFiles(anchor?.initialFiles, unchangedHashes))
            files.delete(path);
        return { files: [...files], baseSha: base };
    }
    /** The approved policy baseline of this chain, when it names one. */
    approvedLintBaseline(task, context) {
        const contracts = readBoardSnapshot(this.service).contracts;
        const active = contracts?.active.get(task.chainId);
        if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(context.policyRef))
            return null;
        const policy = contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef))
            return null;
        const baseline = policy.body.repo.baselineSha;
        return baseline && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseline) ? baseline : null;
    }
    /** Verify the durable worktree binding before deriving this D task's diff base. */
    async lintDiffBase(task, context, repoIndex = 0) {
        const worktree = context.worktreeDir;
        if (!worktree || worktree !== worktree.trim())
            return null;
        const state = readBoardSnapshot(this.service);
        const active = state.contracts?.active.get(task.chainId);
        if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(context.policyRef))
            return null;
        const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef))
            return null;
        if (state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion !== 1) {
            return repoIndex === 0 ? this.approvedLintBaseline(task, context) : null;
        }
        const repo = approvedRepoBindings(policy.body)[repoIndex];
        if (!repo)
            return null;
        const storedTask = state.tasks.get(task.id);
        const anchor = deliveryAnchorForRepo(state.runtime, task.id, repo.repoDir);
        if (!storedTask || storedTask.chainId !== task.chainId || storedTask.assignee !== 'd' || storedTask.mode !== 'execute'
            || storedTask.sessionId !== task.sessionId || context.taskId !== task.id || context.taskChainId !== task.chainId
            || context.sessionId !== storedTask.sessionId || !anchor || anchor.chainId !== task.chainId || anchor.taskId !== task.id
            || anchor.identity.target.kind !== 'task' || anchor.identity.target.chainId !== task.chainId
            || anchor.identity.target.taskId !== task.id || anchor.identity.sessionId !== storedTask.sessionId
            || anchor.sourceTaskId !== (storedTask.reworkOfTaskId ?? null) || anchor.branch !== context.branch
            || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(anchor.baseSha)
            || anchor.initialStatusSha256 !== deliveryAnchorInitialDigest(anchor.initialFiles))
            return null;
        try {
            const registered = await checkRegisteredWorktree({ ...repo, targetRepoDir: repo.repoDir, worktreeDir: worktree });
            if (registered.kind !== 'registered' || registered.branch !== anchor.branch)
                return null;
            const binding = await checkWorktreeBinding({ targetRepoDir: repo.repoDir, worktreeDir: worktree });
            if (binding.kind !== 'bound')
                return null;
            const [expectedWorktree, expectedCommon, approvedRepo, anchoredRepo] = await Promise.all([
                realpath(anchor.worktreeDir), realpath(anchor.commonGitDir), realpath(repo.repoDir), realpath(anchor.repoDir),
            ]);
            if (registered.workdir !== expectedWorktree || binding.commonDir !== expectedCommon || approvedRepo !== anchoredRepo)
                return null;
            return anchor.baseSha;
        }
        catch {
            return null;
        }
    }
}
/**
 * Resolve the delivery candidate for every approved repository.
 *
 * A submitted handoff is authoritative when present. Before D submits, the
 * candidate comes from the approved contract and the persisted task anchors,
 * never from a previous delivery. The anchor's current HEAD is the candidate
 * commit; completion still has to bind the exact submitted commit later.
 */
async function gateDeliveries(state, task, policy, handoff, primary) {
    const repos = approvedRepoBindings(policy);
    const entries = handoff?.metadata?.['additional_deliveries'];
    if (handoff && repos.length > 1 && (!Array.isArray(entries) || entries.length !== repos.length - 1))
        return null;
    const deliveries = [];
    for (const [index, repo] of repos.entries()) {
        const target = reviewDeliveryTarget(handoff?.metadata, index);
        let delivery = target ? { worktreeDir: target.worktree, branch: target.branch, commitHash: target.commit } : null;
        if (!delivery && !handoff) {
            const repoDir = canonicalizeAuthorizationPath(repo.repoDir);
            const anchor = state.runtime
                ? deliveryAnchorForRepo(state.runtime, task.id, repoDir, left => canonicalizeAuthorizationPath(left) === repoDir)
                : undefined;
            if (anchor?.repoDir && anchor.taskId === task.id && anchor.chainId === task.chainId
                && anchor.identity.sessionId === task.sessionId && anchor.worktreeDir && anchor.branch) {
                const head = await probeGit(anchor.worktreeDir, ['rev-parse', '--verify', 'HEAD^{commit}']);
                if (head.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head.stdout.trim())) {
                    delivery = { worktreeDir: anchor.worktreeDir, branch: anchor.branch, commitHash: head.stdout.trim() };
                }
            }
            else if (index === 0 && primary?.worktreeDir && primary.branch && primary.commitHash) {
                delivery = { worktreeDir: primary.worktreeDir, branch: primary.branch, commitHash: primary.commitHash };
            }
        }
        if (!delivery)
            return null;
        if (repos.length > 1) {
            const repoDir = canonicalizeAuthorizationPath(repo.repoDir);
            const submitted = !handoff ? repoDir
                : index === 0 ? repoDir : Array.isArray(entries) && entries[index - 1]?.repo;
            const anchor = state.runtime
                ? deliveryAnchorForRepo(state.runtime, task.id, repoDir, left => canonicalizeAuthorizationPath(left) === repoDir)
                : undefined;
            if (typeof submitted !== 'string' || canonicalizeAuthorizationPath(submitted) !== repoDir
                || !anchor?.repoDir || anchor.taskId !== task.id || anchor.chainId !== task.chainId
                || anchor.identity.sessionId !== task.sessionId || anchor.worktreeDir !== delivery.worktreeDir
                || anchor.branch !== delivery.branch)
                return null;
        }
        deliveries.push({ ...delivery, repo });
    }
    return deliveries;
}
function matchesGateDelivery(run, delivery) {
    return [run.before, run.after].every(code => code.headSha === delivery.commitHash
        && code.worktreeDir === delivery.worktreeDir && code.branch === delivery.branch
        && canonicalDigest(code.repo) === canonicalDigest(delivery.repo));
}
function nextGreenRequestId(contracts, taskId, policyRef, planRef, itemId, commitHash) {
    const existing = new Set([
        ...[...contracts.runs.values()].map(run => run.requestId),
        ...[...contracts.pendingRuns.values()].map(pending => pending.request.request.requestId),
    ]);
    for (let generation = 0;; generation++) {
        const candidate = greenRequestId(taskId, policyRef, planRef, itemId, commitHash, generation);
        if (!existing.has(candidate))
            return candidate;
    }
}
async function discoverContractSelection(worktreeDir, patterns) {
    let root;
    try {
        root = await realpath(worktreeDir);
    }
    catch {
        return { ok: false, code: 'green-selection-worktree-unavailable' };
    }
    const found = new Set();
    const visit = async (relativeDir) => {
        const absoluteDir = relativeDir ? join(root, relativeDir) : root;
        let entries;
        try {
            const realDir = await realpath(absoluteDir);
            if (realDir !== root && !realDir.startsWith(root + sep))
                return false;
            entries = await readdir(absoluteDir, { withFileTypes: true });
        }
        catch {
            return false;
        }
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
            if (entry.name === '.git')
                continue;
            if (entry.isDirectory() && entry.name === 'node_modules')
                continue;
            const path = relativeDir ? relativeDir + '/' + entry.name : entry.name;
            const matched = patterns.some(pattern => matchesTddTestPattern(path, [pattern]));
            if (entry.isSymbolicLink()) {
                if (matched)
                    return false;
                continue;
            }
            if (entry.isDirectory()) {
                if (!await visit(path))
                    return false;
            }
            else if (entry.isFile() && matched) {
                const absolute = join(root, path);
                try {
                    const stat = await lstat(absolute);
                    const real = await realpath(absolute);
                    if (!stat.isFile() || stat.isSymbolicLink() || (real !== root && !real.startsWith(root + sep)))
                        return false;
                    found.add(path);
                }
                catch {
                    return false;
                }
            }
        }
        return true;
    };
    if (!await visit(''))
        return { ok: false, code: 'green-selection-unreadable' };
    if (!found.size)
        return { ok: false, code: 'green-selection-empty' };
    return { ok: true, files: [...found].sort() };
}
function greenUnknownNextAction(item) {
    if (item.verificationType === 'command') {
        return 'Inspect the process result, archived output completeness and unchanged declared inputs, then rerun the command.';
    }
    if (item.verificationType === undefined) {
        return 'The plan item does not declare whether it is a test or a command. If it verifies a non-test command such as lint or an assertion script, request a formal plan amendment that sets verificationType to command; otherwise obtain a verified GREEN run whose report shows the selected cases actually ran.';
    }
    return 'The runner report did not confirm any executed case. Inspect the archived output and approved selection. '
        + 'Use the project’s existing verified test report (for example TAP). If producing it requires changing the approved method, '
        + 'request a method revision with the run evidence. Do not retry unchanged or downgrade tests to commands.';
}
function greenRequestId(taskId, policyRef, planRef, itemId, commitHash, generation = 0) {
    return 'green-' + canonicalDigest({
        taskId,
        policyRef,
        planRef,
        itemId,
        commitHash,
        ...(generation === 0 ? {} : { generation }),
    });
}
/** 装配 DT 卡 complete 的评审证据三级核验 hook（缺证标记/纸面核对/白名单重放）。
 *  函数体逐字搬移自 KanbanProvider 构造期闭包：只把 this.service.snapshot()/configProvider 换成 deps 注入。
 *  行为不变（非阻塞）：无新 throw；意外异常记日志返回 null；issues 为空且无 delegation 条目 → null。 */
export function buildEvidenceCheckHook(deps) {
    return async (task, handoff) => {
        try {
            const cfg = deps.configProvider.getEffective().evidenceReplay;
            const state = await deps.snapshot();
            const parentTasks = task.parents
                .map((pid) => state.tasks.get(pid))
                .filter((t) => Boolean(t));
            // D 交卡 delegation 留痕：父卡直接取全部 parents（首评卡父卡=D 交卡，复审卡父卡=D 返工卡），
            // 只留痕不阻断——结果并入同一汇总，故 issues 为空时也可能有内容可落。
            const delegationResults = delegationT12TraceResults(parentTasks.map((t) => ({
                taskId: t.id,
                metadata: (state.handoffs.get(t.id)?.metadata ?? {}),
            })));
            const issues = handoff.metadata?.['review_evidence']?.issues;
            // Replay may only execute in the canonical, repository-bound parent-D directory.
            let worktreeDir = null;
            let targetRepoFailure = null;
            const parentD = parentTasks.find((t) => t.assignee === 'd' && t.mode === 'execute');
            if (cfg.enabled && Array.isArray(issues) && issues.length > 0 && parentD) {
                const target = resolveTargetRepoDir(parentD, state);
                if (target.kind === 'rejected')
                    targetRepoFailure = target.reason;
                else {
                    const binding = await checkWorktreeBinding({
                        targetRepoDir: target.repoDir,
                        worktreeDir: state.handoffs.get(parentD.id)?.metadata?.['worktree_dir'],
                    });
                    if (binding.kind === 'bound')
                        worktreeDir = binding.workdir;
                }
            }
            const rawEvidenceResults = Array.isArray(issues) && issues.length > 0
                ? await checkIssueEvidence({
                    issues,
                    replayEnabled: cfg.enabled, timeoutMs: cfg.timeoutMs, allowPrefixes: cfg.allowPrefixes,
                    forbidden: deps.configProvider.getEffective().gates?.forbidden,
                    worktreeDir,
                    readFile: (p) => readFile(p, 'utf8').catch(() => null),
                    exec: worktreeDir ? deps.exec?.() ?? null : null,
                })
                : [];
            const evidenceResults = targetRepoFailure
                ? rawEvidenceResults.map((result) => ({ ...result, detail: [result.detail, targetRepoFailure].filter(Boolean).join('; ') }))
                : rawEvidenceResults;
            const results = [...evidenceResults, ...delegationResults];
            return results.length > 0 ? { results } : null;
        }
        catch (error) {
            console.error('[dsh-swarm] evidence check hook failed (non-blocking): ' + String(error));
            return null;
        }
    };
}
/** Read-only Git probes fail visibly at callers instead of hanging or collecting unbounded output. */
function probeGit(wt, args) {
    return new Promise((resolve) => {
        try {
            execFile('git', ['-C', wt, ...args], {
                encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, killSignal: 'SIGKILL',
            }, (error, stdout, stderr) => resolve({
                code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
                stdout, stderr,
            }));
        }
        catch {
            resolve({ code: null, stdout: '', stderr: '' });
        }
    });
}
async function gitShowFileDiff(wt, commitHash, relativePath) {
    const result = await probeGit(wt, ['show', '--format=', commitHash, '--', relativePath]);
    return result.code === 0 ? result.stdout : null;
}
