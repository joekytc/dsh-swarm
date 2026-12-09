import { Service } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { checkRegisteredWorktree, checkWorktreeBinding } from './worktree-binding.js';
import { KanbanService } from '../domain/kanban-service.js';
import { FileEventStore } from '../domain/event-store.js';
import { PlanningScanJournal } from './planning-scan-journal.js';
import { resolveReviewDeliveryContext } from '../dispatcher/contract-view.js';
import { deriveGatePlan, branchMatches, resolveDiffBase, resolveGateVerdict, evaluateTddGate } from '../domain/gate-policy.js';
import { matchesTddTestPattern, splitTddSource } from '../domain/tdd-plan.js';
import { checkCommandSource, matchSessionRun } from '../domain/tdd-command.js';
import { activeTddCommand } from '../domain/tdd-plan.js';
import { runTddCommand, shellExecFrom } from './shell-runner.js';
import { writeGateLog } from './gate-evidence.js';
import { collectSessionTreeEvents, defaultSessionsRoot } from './session-tree.js';
import { checkIssueEvidence, resolveTargetWorktree } from './evidence-replay.js';
import { delegationT12TraceResults, delegationTraceResults } from '../domain/delegation.js';
import { evaluateChecklistLifecycle } from './checklist-lifecycle.js';
import { judgeDeliveryLint, lintableChangedFiles, parseLintCounts, } from '../domain/delivery-lint-gate.js';
import { greenBudgetDecision } from '../domain/contract-budget.js';
import { canonicalDigest, expectedAssessmentCategory, } from '../domain/execution-contract.js';
import { resolveContract } from '../domain/contract-policy.js';
import { currentReviewDeliveryCommit, selectCurrentReviewEvidence } from '../domain/current-review-evidence.js';
import { buildContractTools } from '../tools/contract-tools.js';
import { createContractProductionExecution, } from './contract-production.js';
import { ContractPublicationService, verifyCompletedW3Publication } from './contract-publication.js';
import { notifyRevisionApprovalOwner } from './revision-notice.js';
export class KanbanProvider extends Service {
    service;
    /** GUI retry 的任务执行器（由 startDispatcher 装配后注入；webServer 先于 agents 就绪时可为 null）。 */
    runner = null;
    /** 整链硬删除后的联动钩子（由 startDispatcher 装配注入）：dispatcher 游标同步 + V 编排 entry 清理。
     *  purge 收缩事件流后新事件 seq 可能低于运行中实例内存游标，若不同步则删链后新建链的可唤醒事件被永久跳过。 */
    onChainDeleted = null;
    /** 人工确认后的 dispatcher merge handler；没有 dispatcher 时 GUI 返回 503。 */
    onMergeConfirmed = null;
    /** 闸执行证据落盘根（构造期算好，来自 `config.storageDir`；writeGateLog 内部再拼 `gate-logs/<taskId>.log`）。 */
    gateLogDir;
    contractArtifacts;
    /** Provider-local optional injection used by the main-session wiring after KanbanProvider construction. */
    runtimeContractArtifacts;
    runtimeConfigProvider;
    // 经 configProvider getter 读 effective 配置——配置面板改 wikiVault.baseUrl 后 kb_url 前缀校验热生效。
    constructor(ctx, config, configProvider, contractArtifacts) {
        super(ctx, 'kanban');
        const dir = config.storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir());
        this.gateLogDir = dir;
        this.contractArtifacts = contractArtifacts;
        this.runtimeContractArtifacts = contractArtifacts;
        this.runtimeConfigProvider = configProvider;
        this.service = new KanbanService(new FileEventStore(dir), () => configProvider.getEffective().wikiVault?.baseUrl, new PlanningScanJournal(join(dir, 'planning-journal')), (task, state) => {
            if (task.assignee !== 'pt' && task.assignee !== 'dt')
                return null;
            return resolveReviewDeliveryContext(state, task, task.assignee);
        }, () => configProvider.getEffective().contracts?.v2Admission ?? 'closed');
        // 执行闸装配（组合根，2026-10-17 §9 用户裁决）：complete 前派生 GateOutcome，前置门（argv 化 + source 出处锚）
        // 通过后经**宿主 ShellExecutor**（`ctx.get('shell')`）真执行 D 声明的命令，由执行结果裁决；
        // 日志闸（session-tree + matchSessionRun）降级为留痕（写入 detail，**不参与 verdict**），
        // 环境类失败不计 D 的账（skipped → task/gate-skipped，不消耗 MAX_GATE_BOUNCES 预算）。
        // Unexpected hook failures emit a visible skip; null is reserved for inapplicable gates.
        // diff 基准：链的已批准目标分支优先（v2=policy 的 RepoBinding，v1=规格卡字段），回落 body 的
        // TARGET_BRANCH（resolveDiffBase）——仅供 tdd.skipped 判定。
        // 若声明值恰好是当前 feature branch（常见于 TARGET_BRANCH 指实施分支），改用 origin/HEAD；
        // 默认分支不可解析时保留 null diff，让纯策略层按既有 alarm-skip 留痕，不能把自 diff 为空误判为无测试。
        // 三态：null=silent-skip（不适用，零事件）；{skipped}=alarm-skip（legacy/核验不可得/**环境类**，不计入 bounces 预算）；
        // {ok}=执行闸裁决（ok=false → task/gate-failed，计入 bounces）。
        this.service.setGateHook(async (task, handoff) => {
            let sessionTrace = 'session-evidence: unavailable';
            const traced = (detail) => `${detail}｜${sessionTrace}`;
            try {
                if (!(task.assignee === 'd' && task.mode === 'execute'))
                    return null;
                // 热读取（同 wikiVault.baseUrl 先例，getEffective）：配置面板改 gates 后无需重建即生效。
                const cfg = configProvider.getEffective().gates ?? { enabled: true, timeoutMs: 600000, forbidden: ['rm -rf /', 'git push'] };
                if (!cfg.enabled)
                    return null;
                const metadata = (handoff.metadata ?? {});
                const state = this.service.snapshotSync();
                const tdd = metadata['tdd'];
                const reportedCommand = typeof tdd?.command === 'string' ? tdd.command.trim() : '';
                const reportedSource = typeof tdd?.source === 'string' ? tdd.source.trim() : '';
                const frozen = specCardTddPlanOf(this.service.snapshotSync(), task.chainId);
                const active = frozen && frozen.plan.mode === 'tdd' ? activeTddCommand(frozen.plan) : null;
                // Agent 回报的 command/source 只作对账线索；有冻结计划时，日志查找、出处核验、执行计划一律使用卡片里的 canonical 值。
                const command = active?.command.join(' ') ?? reportedCommand;
                const source = active?.source ?? reportedSource;
                let executionCommand = command;
                sessionTrace = await collectSessionTrace({
                    taskId: task.id, command, liveAgents: listLiveAgents(this.ctx),
                    cwd: resolveSessionCwd(this.ctx, task, state),
                });
                const target = resolveTargetRepoDir(task, state);
                if (target.kind === 'rejected')
                    return { ok: false, detail: traced(`target repository rejected: ${target.reason} command not executed`) };
                const binding = await checkWorktreeBinding({
                    targetRepoDir: target.repoDir,
                    worktreeDir: metadata['worktree_dir'],
                });
                if (binding.kind === 'alarm-skip')
                    return { skipped: true, reason: traced(binding.reason) };
                if (binding.kind === 'bounce')
                    return { ok: false, detail: traced(binding.reason) };
                const wt = binding.workdir;
                // 同步直读链的已批准目标分支（不 snapshot）：v2 取已批准 policy 的 RepoBinding，
                // v1 取规格卡字段。交 resolveDiffBase 按「已批准分支 > body 文本」取基准。
                let base = resolveDiffBase(task.body ?? '', this.service.approvedTargetBranchOf(task.chainId));
                let currentBranch = null;
                let diffFiles = null;
                if (wt.trim() && base) {
                    currentBranch = await gitCurrentBranch(wt);
                    if (!currentBranch) {
                        base = null;
                    }
                    else if (base === currentBranch) {
                        const defaultBranch = await gitDefaultBranch(wt);
                        base = defaultBranch && defaultBranch !== currentBranch ? defaultBranch : null;
                    }
                }
                if (wt.trim() && base) {
                    const diff = await gitDiffNames(wt, base);
                    // 声明的基准分支在仓库中不存在（bad revision）→ 声明方硬错误：bounce 打回修正（不静默不误警）；
                    // 其余 git 故障 → diffFiles=null，deriveGatePlan 走 alarm-skip 留痕放行（基准不可得语义）。
                    if (diff.error?.kind === 'bad-revision')
                        return { ok: false, detail: traced(`声明的 diff 基准分支 ${base} 在仓库中不存在（${diff.error.message}）——修正 TARGET_BRANCH/规格卡 target_branch 后重交`) };
                    diffFiles = diff.files;
                }
                // 核验事实（两段式：装配层取事实，纯函数只裁决）
                if (frozen) {
                    const entries = wt.trim() ? await gitChangeEntries(wt, frozen.baselineSha) : [];
                    const facts = await buildTddGateFacts(wt, frozen, metadata, entries);
                    const verdict = evaluateTddGate(frozen.plan, metadata, facts);
                    if (!verdict.ok) {
                        const detail = traced('TDD 计划闸未通过：' + (verdict.reason ?? 'unknown'));
                        if (verdict.classification === 'plan-review-required')
                            return { planReviewRequired: true, detail };
                        return { ok: false, detail };
                    }
                    if (active) {
                        const materialized = materializeTddCommand(active.command, metadata['tdd']);
                        if (!materialized.ok)
                            return { planReviewRequired: true, detail: traced(materialized.reason) };
                        executionCommand = materialized.command;
                    }
                    if (verdict.alarms.length > 0)
                        sessionTrace += '｜' + verdict.alarms.join(',');
                    // unavailable / docsOnly：不执行命令，由 DT 按计划核对留证
                    if (frozen.plan.mode === 'unavailable' || frozen.plan.docsOnly === true) {
                        return { skipped: true, reason: traced('TDD 例外计划：不执行命令，DT 按计划复核') };
                    }
                }
                else {
                    sessionTrace += '｜alarm-skip:tdd-plan-missing';
                }
                let sourceCheck = null;
                if (wt.trim() && command && source) {
                    try {
                        sourceCheck = await checkCommandSource(wt, source, command, (p) => readFile(p, 'utf8').then((c) => c, () => null));
                    }
                    catch (error) {
                        sourceCheck = null;
                        console.error('[dsh-swarm] gate source check failed: ' + String(error));
                    }
                }
                const plannedTdd = active
                    ? { ...(metadata['tdd'] && typeof metadata['tdd'] === 'object' ? metadata['tdd'] : {}),
                        command: executionCommand, source, runner: active.runner }
                    : metadata['tdd'];
                const outcome = deriveGatePlan({
                    assignee: task.assignee, mode: task.mode,
                    handoff: { ...handoff, metadata: { ...metadata, tdd: plannedTdd, worktree_dir: wt } },
                    config: { enabled: cfg.enabled }, diffFiles, sourceCheck,
                });
                if (outcome.kind === 'silent-skip')
                    return null; // 不适用：零事件（旧语义）
                if (outcome.kind === 'alarm-skip')
                    return { skipped: true, reason: traced(outcome.reason) };
                if (outcome.kind === 'bounce')
                    return { ok: false, detail: traced(outcome.reason) };
                // execute：分支一致性核对（⑦ 不一致由静默 skip 升级为 bounce 打回）——先核对再执行，不在错分支上跑命令
                const current = currentBranch ?? (wt.trim() ? await gitCurrentBranch(wt) : null);
                if (current === null)
                    return { skipped: true, reason: traced('Git branch unavailable; command not executed') };
                if (!branchMatches(current, metadata['branch']))
                    return { ok: false, detail: traced(`分支不一致：声明 ${String(metadata['branch'] ?? '')}，实际 ${current}——先同步分支再重交`) };
                const plan = outcome.plan;
                // Resolve the optional executor lazily; the runner records a missing service as env.
                const exec = shellExecFrom(this.ctx);
                // Compare bounded tracked-file snapshots before/after without collecting or logging contents or altering the worktree.
                const workspaceBefore = await gitTrackedSnapshot(plan.workdir);
                const run = await runTddCommand({ exec, timeoutMs: cfg.timeoutMs }, { command: plan.command, workdir: plan.workdir });
                const workspaceDelta = describeWorkspaceDelta(workspaceBefore, await gitTrackedSnapshot(plan.workdir));
                const verdict = resolveGateVerdict({
                    plan, run,
                    hooks: { sessionTrace, ...(workspaceDelta === undefined ? {} : { workspaceDelta }) },
                });
                // E10 证据落盘：每轮 execute 一条记录追加写 gate-logs/<taskId>.log，路径进 detail/reason；
                // 落盘失败不影响 verdict（旁路留档，不是判据）
                const evidence = await writeGateEvidence(this.gateLogDir, task.id, { plan, run, sessionTrace, workspaceDelta });
                if (!('skipped' in verdict))
                    return {
                        ...verdict,
                        ...(verdict.ok && active ? { canonicalTdd: { runner: active.runner, command: executionCommand, source } } : {}),
                        detail: `${verdict.ok ? verdict.detail : traced(verdict.detail)}｜evidence: ${evidence}`,
                    };
                // F4：环境类放行可观测——把同 task **累计**环境类放行次数写进 reason（只观测，不改成 block；E5 不变）
                const reason = verdict.reason.includes('环境类')
                    ? await this.annotateEnvSkip(task.id, verdict.reason)
                    : verdict.reason;
                return { skipped: true, reason: `${traced(reason)}｜evidence: ${evidence}` };
            }
            catch (error) {
                console.error('[dsh-swarm] gate hook failed (visible skip): ' + String(error));
                return { skipped: true, reason: traced('gate hook unavailable: ' + String(error)) };
            }
        });
        // PR2 评审证据核验装配：DT 卡 complete 时三级核验（缺证标记/纸面核对/白名单重放）。
        // 非阻塞：结果只发 review/evidence-check 事件；重放开关默认关（真执行 AI 命令=非沙箱）。
        this.service.setEvidenceCheckHook(buildEvidenceCheckHook({
            configProvider, snapshot: () => this.service.snapshot(),
            // 执行器**惰性取**（同 gate hook 口径：构造期宿主服务可能未挂载）→ null 即 could-not-replay，不阻断
            exec: () => shellExecFrom(this.ctx),
        }));
        this.service.setGateV2Hook(async (task, handoff, context) => this.evaluateGateV2(task, context, handoff));
        this.service.setContractArtifactStore(this.runtimeContractArtifacts ?? null);
        this.service.setGreenFailureLimit(configProvider.getEffective().gates?.maxTrueGreenFailures ?? 5);
        this.installReviewCompletionPreflight();
        this.service.setGateV2CompletionHook(async (guard) => {
            if (guard.runRefs.length === 0)
                return true;
            const runs = guard.runRefs.map(runRef => this.service.snapshotSync().contracts?.runs.get(runRef));
            if (runs.some(run => !run))
                return false;
            for (const run of runs) {
                if (!run || !await this.verifyCompletionContractInputs(run))
                    return false;
            }
            return true;
        });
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
        const state = this.service.snapshotSync();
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
    async verifyCurrentContractInputs(run) {
        const execution = await this.contractExecutionForTool({
            taskId: run.taskId,
            sessionId: run.sessionId,
            agentCwd: run.before.worktreeDir,
            action: 'd-gate',
        });
        try {
            return await execution.verifyCurrentInputs(run);
        }
        finally {
            await execution.dispose();
        }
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
    async verifyCompletionContractInputs(run) {
        const execution = await this.contractExecutionForTool({
            taskId: run.taskId,
            sessionId: run.sessionId,
            agentCwd: run.before.worktreeDir,
            action: 'd-gate',
        });
        try {
            return await execution.verifyCompletionSnapshot(run);
        }
        finally {
            await execution.dispose();
        }
    }
    async verifyDeliveryLintEvidence(evidenceRefs, task, context) {
        if (evidenceRefs.length !== 1)
            return false;
        const separator = evidenceRefs[0].lastIndexOf('@');
        if (separator <= 0)
            return false;
        const path = evidenceRefs[0].slice(0, separator);
        const sha256 = evidenceRefs[0].slice(separator + 1);
        if (!/^[a-f0-9]{64}$/.test(sha256))
            return false;
        const artifacts = this.runtimeContractArtifacts ?? this.contractArtifacts;
        if (!artifacts)
            return false;
        let evidence;
        try {
            evidence = await artifacts.readJson({ path, sha256, mediaType: 'application/json', complete: true });
        }
        catch {
            return false;
        }
        if (canonicalDigest(evidence) !== sha256 || !evidence || typeof evidence !== 'object' || Array.isArray(evidence))
            return false;
        const record = evidence;
        if (record['schema'] !== 'dsh-delivery-lint/v1'
            || record['chainId'] !== task.chainId || record['taskId'] !== task.id
            || canonicalDigest(record['policyRef']) !== canonicalDigest(context.policyRef)
            || canonicalDigest(record['planRef']) !== canonicalDigest(context.planRef)
            || record['worktreeDir'] !== context.worktreeDir || record['branch'] !== context.branch
            || record['commitHash'] !== context.commitHash)
            return false;
        const currentScope = await this.trustedChangedFiles(task, context);
        if (!currentScope)
            return false;
        const changedFiles = [...currentScope.files].sort();
        if (record['roundBaseSha'] !== currentScope.baseSha
            || !Array.isArray(record['changedFiles'])
            || canonicalDigest([...record['changedFiles']].sort()) !== canonicalDigest(changedFiles))
            return false;
        const lintFiles = lintableChangedFiles(changedFiles);
        if (lintFiles.length === 0) {
            return record['decision'] === 'not-applicable'
                && Array.isArray(record['requestedFiles']) && record['requestedFiles'].length === 0;
        }
        const approvedBaseline = this.approvedLintBaseline(task, context);
        if (!approvedBaseline)
            return false;
        const approvedManifest = await probeGit(context.worktreeDir, ['show', `${approvedBaseline}:package.json`]);
        const manifestPath = join(context.worktreeDir, 'package.json');
        const manifest = await readFile(manifestPath, 'utf8').catch(() => null);
        if (approvedManifest.code !== 0 || !manifest
            || lintScriptFromManifest(manifest) !== lintScriptFromManifest(approvedManifest.stdout))
            return false;
        const script = lintScriptFromManifest(manifest);
        const eslint = script ? directEslintScript(script) : null;
        if (!eslint)
            return false;
        if (!await lintFilesBoundToCommit(context.worktreeDir, context.commitHash, lintFiles))
            return false;
        const runner = await verifyEslintInputs(context.worktreeDir, approvedBaseline, approvedManifest.stdout, lintFiles);
        if (!runner.ok || record['runnerFingerprint'] !== runner.fingerprint
            || !Array.isArray(record['requestedFiles'])
            || canonicalDigest([...record['requestedFiles']].sort()) !== canonicalDigest([...lintFiles].sort())
            || record['decision'] !== 'pass')
            return false;
        const rawScope = record['scope'];
        const rawResult = record['result'];
        if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)
            || !rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult))
            return false;
        const scope = rawScope;
        if (scope.runner !== 'eslint-json'
            || !Array.isArray(scope.changedFiles)
            || canonicalDigest([...scope.changedFiles].sort()) !== canonicalDigest([...lintFiles].sort())
            || record['baselineSha'] !== approvedBaseline
            || record['approvedLintScript'] !== lintScriptFromManifest(approvedManifest.stdout))
            return false;
        const expectedCommand = [
            'npm', 'run', '--silent', 'lint', '--',
            ...eslint.args,
            ...(eslint.hasJsonFormat ? [] : ['--format', 'json']),
            '--', ...lintFiles,
        ];
        if (!Array.isArray(scope.command) || canonicalDigest(scope.command) !== canonicalDigest(expectedCommand))
            return false;
        const result = rawResult;
        const files = result['files'];
        if (!Array.isArray(files))
            return false;
        const verdict = judgeDeliveryLint(scope, {
            exitCode: typeof result['exitCode'] === 'number' ? result['exitCode'] : null,
            errors: typeof result['errors'] === 'number' ? result['errors'] : null,
            warnings: typeof result['warnings'] === 'number' ? result['warnings'] : null,
            files: files,
            unavailable: result['unavailable'] === true,
            outputComplete: result['outputComplete'] === true,
            outputTail: typeof result['output'] === 'string' ? result['output'] : '',
        });
        return verdict.kind === 'pass';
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
            const state = this.service.snapshotSync();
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
                const verified = new Map([...(state.contracts?.docsVerifications.values() ?? [])]
                    .filter(record => record.chainId === task.chainId
                    && record.taskId === sourceD?.id
                    && record.category === 'satisfied')
                    .map(record => [record.itemId, record]));
                const handoff = state.handoffs.get(sourceD?.id ?? '');
                const commitHash = handoff?.metadata?.['commit_hash'];
                const missing = plan.body.items.filter(item => verified.get(item.id)?.commitHash !== commitHash);
                if (sourceD?.status !== 'done' || typeof commitHash !== 'string'
                    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commitHash) || missing.length > 0) {
                    return {
                        ok: false,
                        kind: 'needs-evidence',
                        code: 'delivery-target-unavailable',
                        paths: ['taskId'],
                        evidenceRefs: [],
                        nextAction: 'Restore one completed same-chain D and current docs verification for every active docs-only item',
                    };
                }
                const repo = resolveTargetRepoDir(sourceD, state);
                const worktree = handoff?.metadata?.['worktree_dir'];
                const branch = handoff?.metadata?.['branch'];
                const policy = active && state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
                const binding = repo.kind === 'resolved' && typeof worktree === 'string' && policy
                    ? await checkRegisteredWorktree({ targetRepoDir: repo.repoDir, worktreeDir: worktree,
                        targetBranch: policy.body.repo.targetBranch }) : null;
                const head = binding?.kind === 'registered' ? await probeGit(binding.workdir, ['rev-parse', 'HEAD']) : null;
                // Tracked changes alter the delivered code; untracked files (the P
                // checklist copy) are not part of the commit and carry their own
                // verification.
                const status = binding?.kind === 'registered' ? await probeGit(binding.workdir, ['status', '--porcelain=v1', '--untracked-files=no']) : null;
                if (!active?.planRef || currentReviewDeliveryCommit(state, task.chainId, sourceD.id, active.policyRef, active.planRef) !== commitHash
                    || binding?.kind !== 'registered' || binding.workdir !== worktree || binding.branch !== branch
                    || head?.code !== 0 || head.stdout.trim() !== commitHash || status?.code !== 0 || status.stdout.length > 0) {
                    return {
                        ok: false, kind: 'needs-evidence', code: 'review-current-input-mismatch', paths: ['worktree'],
                        evidenceRefs: [], nextAction: 'Restore the delivered commit and a clean registered worktree before reviewing',
                    };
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
                    const execution = await this.contractExecutionForTool({
                        taskId: run.taskId,
                        sessionId: run.sessionId,
                        agentCwd: run.before.worktreeDir,
                        action: 'd-gate',
                    });
                    let valid = false;
                    try {
                        valid = await execution.verifyCompletionSnapshot(run);
                    }
                    finally {
                        await execution.dispose();
                    }
                    if (!valid) {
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
            onRevisionRequested: input => this.notifyRevisionApprovalOwner(input),
            readRunOutput: async ({ runId, stream, ref, caller }) => {
                const artifacts = this.runtimeContractArtifacts ?? this.contractArtifacts;
                if (!artifacts?.readOutput)
                    throw new Error('run output reader unavailable');
                if (caller.actor !== 'dt' || !caller.boundTaskId)
                    throw new Error('permission denied');
                const state = this.service.snapshotSync();
                const task = state.tasks.get(caller.boundTaskId);
                const run = state.contracts?.runs.get(runId);
                if (!task || task.assignee !== 'dt' || task.mode !== 'review-impl' || task.chainId !== run?.chainId
                    || run.taskId !== task.parents[0])
                    throw new Error('run is not bound to this DT review');
                if (state.contracts?.plans.get(`${run.planRef.id}:${run.planRef.revision}`)
                    ?.body.items.find(item => item.id === run.itemId)?.verificationType !== 'command') {
                    throw new Error('run output is not bound to an explicitly approved command item');
                }
                return artifacts.readOutput(runId, stream, ref);
            },
        });
        for (const tool of contractTools)
            registry.register(tool);
    }
    async evaluateGateV2(task, context, handoff) {
        const state = this.service.snapshotSync();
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
        const automated = resolved.value.plan.body.items.filter(item => item.method === 'automated');
        if (automated.length === 0) {
            return this.evaluateDocsOnlyGate(task, context, resolved.value.policy, resolved.value.plan);
        }
        const runRefs = [];
        const semanticUnknowns = [];
        let lastRun = null;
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
        for (const item of automated) {
            const prior = findCurrentRun(contracts, task, {
                policy: resolved.value.policy,
                plan: resolved.value.plan,
            }, item.id, context, methodSourcesByItem.get(item.id) ?? null);
            let run = prior;
            if (!run) {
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
                if (item.selection.kind === 'patterns' || item.selection.kind === 'discovery') {
                    const discovered = await discoverContractSelection(context.worktreeDir, item.selection.values);
                    if (!discovered.ok) {
                        return { run: null, outcome: {
                                ok: false, kind: 'needs-evidence', code: discovered.code,
                                paths: ['plan.items.selection'], evidenceRefs: [],
                                nextAction: 'Provide a non-empty pattern selection whose regular files stay inside the verified task worktree',
                            } };
                    }
                    requestedSelection = discovered.files;
                }
                const execution = await this.contractExecutionForTool({
                    taskId: task.id, sessionId: context.sessionId,
                    agentCwd: context.worktreeDir, action: 'd-gate',
                });
                const result = await execution.run({
                    requestId: nextGreenRequestId(contracts, task.id, resolved.value.policy.ref, resolved.value.plan.ref, item.id, context.commitHash),
                    chainId: task.chainId, taskId: task.id, itemId: item.id, origin: 'd-gate',
                    expectedPolicyRef: resolved.value.policy.ref,
                    expectedPlanRef: resolved.value.plan.ref,
                    selectedFiles: requestedSelection,
                    ...(methodSourcesByItem.has(item.id) ? { methodSourceRef: methodSourcesByItem.get(item.id) } : {}),
                });
                await execution.dispose();
                if (!result.ok)
                    return { run: null, outcome: result };
                run = result.value;
            }
            const latest = this.service.snapshotSync().contracts;
            const assessment = [...(latest?.assessments.values() ?? [])].find(value => value.runId === run.id);
            if (!assessment) {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'run-assessment-unavailable',
                        paths: ['assessment'], evidenceRefs: [], nextAction: 'Restore the persisted assessment for this GREEN run',
                    } };
            }
            if (assessment.category === 'true-test-failure') {
                const admissions = await this.service.recordContractFailures(run.id, assessment.id, run.obligationIds);
                const failures = admissions.map(admitted => ({
                    obligationId: admitted.entry.obligationId, count: admitted.count, limit: admitted.limit,
                }));
                return { run, outcome: { kind: 'true-failure', runId: run.id, failures: run.obligationIds.map(obligationId => ({
                            ...failures.find(value => value.obligationId === obligationId),
                        })) } };
            }
            if (assessment.category === 'stale' || assessment.category === 'infrastructure'
                || assessment.category === 'zero-tests' || assessment.category === 'unknown') {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: `green-${assessment.category}`,
                        paths: ['run', 'assessment'], evidenceRefs: assessment.evidenceRefs.map(value => value.id),
                        nextAction: assessment.category === 'unknown'
                            ? 'The runner report did not confirm any executed case. Obtain a verified GREEN run whose report shows the selected cases actually ran.'
                            : 'Correct the execution precondition and obtain a new verified GREEN run',
                    } };
            }
            if (assessment.category !== expectedAssessmentCategory(item.verificationType)) {
                return { run, outcome: {
                        ok: false, kind: 'needs-evidence', code: 'green-assessment-type-mismatch',
                        paths: ['run', 'assessment'], evidenceRefs: assessment.evidenceRefs.map(value => value.id),
                        nextAction: 'Use a current verification record matching the adopted item type',
                    } };
            }
            if (item.verificationType === 'command')
                semanticUnknowns.push(item.id);
            const current = this.service.snapshotSync();
            const currentActive = current.contracts?.active.get(task.chainId);
            const currentPlan = current.contracts?.plans.get(`${currentActive?.planRef?.id}:${currentActive?.planRef?.revision}`);
            const currentItem = currentPlan?.body.items.find(value => value.id === item.id);
            if (!currentActive
                || canonicalDigest(currentActive.policyRef) !== canonicalDigest(context.policyRef)
                || canonicalDigest(currentActive.planRef) !== canonicalDigest(context.planRef)
                || !currentItem || canonicalDigest(currentItem) !== canonicalDigest(item)
                || current.tasks.get(task.id)?.status !== 'running'
                || run.before.headSha !== context.commitHash
                || run.after.headSha !== context.commitHash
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
                completionGuard: async (guard) => {
                    const runs = guard.runRefs.map(runRef => this.service.snapshotSync().contracts?.runs.get(runRef));
                    if (runs.some(run => !run))
                        return false;
                    for (const run of runs) {
                        if (!run || !await this.verifyCompletionContractInputs(run))
                            return false;
                    }
                    return true;
                },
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
    async evaluateDocsOnlyGate(task, context, policy, plan) {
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
        const scope = await this.trustedChangedFiles(task, context);
        if (!scope) {
            return { run: null, outcome: {
                    ok: false, kind: 'needs-evidence', code: 'docs-scope-unavailable',
                    paths: ['plan.items'], evidenceRefs: [],
                    nextAction: 'The trusted Git difference of this round could not be determined; bind the delivery to the approved worktree and commit, then resubmit',
                } };
        }
        const changedFiles = [...scope.files].sort();
        const approvedFiles = [...new Set(docsOnlyItems.flatMap(item => item.selection.kind === 'files' ? item.selection.values : []))].sort();
        const docsOnlyApprovedFiles = (items) => [...new Set(items.flatMap(item => item.selection.kind === 'files' ? item.selection.values : []))].sort();
        const outsideScope = changedFiles.filter(file => !approvedFiles.includes(file));
        const evidenceRefs = [];
        const verificationIds = [];
        for (const item of docsOnlyItems) {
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
                id: `docs-verification:${task.id}:${item.id}:${context.commitHash}`,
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
                commitHash: context.commitHash,
                baseSha: scope.baseSha,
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
                commitHash: context.commitHash,
                baseSha: scope.baseSha,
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
                    const current = this.service.snapshotSync();
                    const active = current.contracts?.active.get(guard.chainId);
                    if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                        || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef))
                        return false;
                    const currentScope = await this.trustedChangedFiles(task, context);
                    if (!currentScope)
                        return false;
                    const currentChanged = [...currentScope.files].sort();
                    const currentPlan = current.contracts?.plans.get(`${guard.planRef.id}:${guard.planRef.revision}`);
                    if (!currentPlan)
                        return false;
                    const currentApproved = docsOnlyApprovedFiles(currentPlan.body.items);
                    for (const item of currentPlan.body.items.filter(value => value.method === 'docs-only')) {
                        const record = current.contracts?.docsVerifications.get(`docs-verification:${task.id}:${item.id}:${guard.commitHash}`);
                        if (!record || record.category !== 'satisfied')
                            return false;
                        if (record.commitHash !== guard.commitHash)
                            return false;
                        if (canonicalDigest(record.changedFiles) !== canonicalDigest(currentChanged))
                            return false;
                    }
                    if (currentChanged.some(file => !currentApproved.includes(file)))
                        return false;
                    return true;
                },
            } };
    }
    async evaluateDeliveryLint(task, context) {
        const binding = {
            schema: 'dsh-delivery-lint/v1',
            chainId: task.chainId,
            taskId: task.id,
            policyRef: context.policyRef,
            planRef: context.planRef,
            worktreeDir: context.worktreeDir,
            branch: context.branch,
            commitHash: context.commitHash,
        };
        let evidenceError = '';
        let roundBaseSha = null;
        const persist = async (record) => {
            try {
                return [await this.service.archiveDeliveryLintEvidence({ ...binding, roundBaseSha, ...record })];
            }
            catch (error) {
                evidenceError = String(error);
                return [];
            }
        };
        const fail = async (code, reason, record = {}) => ({
            kind: 'fail',
            code: code === 'coverage-unverified' ? 'coverage-unverified' : 'runner-unavailable',
            reason,
            evidenceRefs: await persist({ decision: 'fail', code, reason, ...record }),
        });
        // The trusted scope: the Git difference of this round in the bound
        // worktree. Without it there is no scope at all — the lint gate cannot be
        // satisfied by a self-reported list.
        const trustedScope = await this.trustedChangedFiles(task, context);
        if (!trustedScope) {
            const reason = 'delivery-lint-scope-unavailable: the trusted Git difference of this round could not be determined';
            return fail('scope-unavailable', reason, { changedFiles: null, requestedFiles: null, command: null });
        }
        roundBaseSha = trustedScope.baseSha;
        const trustedFiles = trustedScope.files;
        if (!trustedFiles.length) {
            const evidenceRefs = await persist({
                decision: 'not-applicable', changedFiles: [], requestedFiles: [], command: [],
                reason: 'no changed files between the round baseline and the final worktree',
            });
            return evidenceRefs.length ? { kind: 'not-applicable', evidenceRefs }
                : fail('evidence-unavailable', 'delivery-lint-evidence-unavailable: lint scope result could not be persisted');
        }
        const changedFiles = trustedFiles;
        const files = lintableChangedFiles(changedFiles);
        if (!files.length) {
            const evidenceRefs = await persist({
                decision: 'not-applicable', changedFiles, requestedFiles: [], command: [],
                reason: 'the trusted Git difference contains no source-like file requiring lint',
            });
            return evidenceRefs.length ? { kind: 'not-applicable', evidenceRefs }
                : fail('evidence-unavailable', 'delivery-lint-evidence-unavailable: lint scope result could not be persisted', { changedFiles, requestedFiles: [] });
        }
        let scope = {
            changedFiles: files,
            command: ['npm', 'run', '--silent', 'lint', '--', ...files],
            runner: 'npm-run-lint',
        };
        const unavailable = async (reason) => {
            const verdict = judgeDeliveryLint(scope, {
                exitCode: null,
                errors: null,
                warnings: null,
                unavailable: true,
                outputComplete: false,
                outputTail: reason,
            });
            const detail = verdict.kind === 'fail' ? verdict.reason : 'delivery-lint-unavailable: ' + reason;
            const failureReason = detail.includes('delivery-lint-coverage-unverified')
                ? detail : 'delivery-lint-coverage-unverified: ' + detail;
            return fail('runner-unavailable', failureReason, {
                changedFiles, requestedFiles: files, scope, result: {
                    coverage: 'unverified', exitCode: null, errors: null, warnings: null,
                    unavailable: true, outputComplete: false, output: reason,
                },
            });
        };
        const baselineSha = this.approvedLintBaseline(task, context);
        if (!baselineSha)
            return unavailable('approved lint baseline is unavailable');
        const approvedManifest = await probeGit(context.worktreeDir, ['show', `${baselineSha}:package.json`]);
        if (approvedManifest.code !== 0)
            return unavailable('package.json was absent from the approved baseline');
        const approvedLintScript = lintScriptFromManifest(approvedManifest.stdout);
        if (!approvedLintScript)
            return unavailable('no lint script is declared by the approved baseline');
        const manifestPath = join(context.worktreeDir, 'package.json');
        const manifestStat = await lstat(manifestPath).catch(() => null);
        if (!manifestStat?.isFile() || manifestStat.isSymbolicLink()) {
            return unavailable('worktree package.json is missing, non-regular or symbolic');
        }
        const manifestText = await readFile(manifestPath, 'utf8').catch(() => null);
        if (!manifestText)
            return unavailable('package.json could not be read for changed source files');
        const lintScript = lintScriptFromManifest(manifestText);
        if (!lintScript)
            return unavailable('no lint script is declared for changed source files');
        if (lintScript !== approvedLintScript) {
            const reason = 'delivery-lint-script-unapproved: worktree lint script differs from the approved baseline';
            return fail('runner-unavailable', reason, {
                changedFiles, requestedFiles: files, scope, approvedLintScript, worktreeLintScript: lintScript,
            });
        }
        const eslintScript = directEslintScript(lintScript);
        if (!eslintScript) {
            return unavailable('approved lint script is not a supported direct ESLint runner');
        }
        const trustedRunner = await verifyEslintInputs(context.worktreeDir, baselineSha, approvedManifest.stdout, files);
        if (!trustedRunner.ok)
            return unavailable(trustedRunner.reason);
        if (!await lintFilesBoundToCommit(context.worktreeDir, context.commitHash, files)) {
            return unavailable('lint inputs do not match the bound delivery commit');
        }
        const eslintArgs = [
            ...eslintScript.args,
            ...(eslintScript.hasJsonFormat ? [] : ['--format', 'json']),
            '--', ...files,
        ];
        scope = {
            changedFiles: files,
            command: ['npm', 'run', '--silent', 'lint', '--', ...eslintArgs],
            runner: 'eslint-json',
        };
        const exec = shellExecFrom(this.ctx);
        if (!exec)
            return unavailable('host shell runner is unavailable for changed source files');
        const outcome = await runTddCommand({ exec, timeoutMs: this.runtimeConfigProvider.getEffective().gates?.timeoutMs ?? 600_000, stdoutMaxBytes: 2 * 1024 * 1024 }, { command: scope.command.map(quoteShellArgument).join(' '), workdir: context.worktreeDir });
        const manifestAfter = await readFile(manifestPath, 'utf8').catch(() => null);
        if (manifestAfter !== manifestText) {
            const reason = 'delivery-lint-script-changed-during-run: package.json changed while lint was executing';
            return fail('runner-unavailable', reason, {
                changedFiles, requestedFiles: files, scope, approvedLintScript,
                worktreeLintScript: lintScript, packageJsonUnchanged: false,
            });
        }
        const trustedRunnerAfter = await verifyEslintInputs(context.worktreeDir, baselineSha, approvedManifest.stdout, files);
        if (!trustedRunnerAfter.ok || trustedRunnerAfter.fingerprint !== trustedRunner.fingerprint
            || !await lintFilesBoundToCommit(context.worktreeDir, context.commitHash, files)) {
            return unavailable(trustedRunnerAfter.ok
                ? 'trusted ESLint inputs changed while lint was executing'
                : trustedRunnerAfter.reason);
        }
        const outputComplete = !!outcome.stdout && !!outcome.stderr
            && !outcome.stdout.truncated && !outcome.stderr.truncated;
        const output = outputComplete
            ? [outcome.stdout.text, outcome.stderr.text].filter(Boolean).join('\n')
            : outcome.outputTail ?? '';
        const fileResults = outputComplete
            ? await parseEslintCoverage(outcome.stdout?.text ?? '', context.worktreeDir, files)
            : null;
        const counts = fileResults
            ? {
                errors: fileResults.reduce((total, file) => total + file.errors, 0),
                warnings: fileResults.reduce((total, file) => total + file.warnings, 0),
            }
            : parseLintCounts(output);
        const result = {
            exitCode: outcome.exitCode, errors: counts.errors, warnings: counts.warnings,
            ...(fileResults ? { files: fileResults } : {}),
            unavailable: outcome.kind === 'env', outputComplete, outputTail: output,
        };
        const verdict = judgeDeliveryLint(scope, result);
        const evidenceRefs = await persist({
            decision: verdict.kind,
            changedFiles,
            requestedFiles: files,
            scope,
            baselineSha,
            approvedLintScript,
            worktreeLintScript: lintScript,
            command: outcome.command,
            runnerFingerprint: trustedRunner.fingerprint,
            result: {
                coverage: verdict.kind === 'pass' || (verdict.kind === 'fail' && verdict.code === 'not-clean')
                    ? 'verified' : 'unverified',
                exitCode: outcome.exitCode,
                signal: outcome.signal,
                timedOut: outcome.timedOut,
                aborted: outcome.aborted ?? false,
                infrastructureError: outcome.infrastructureError ?? null,
                errors: counts.errors,
                warnings: counts.warnings,
                ...(fileResults ? { files: fileResults } : {}),
                outputComplete,
                stdout: { text: outcome.stdout?.text ?? '', truncated: outcome.stdout?.truncated ?? true },
                stderr: { text: outcome.stderr?.text ?? '', truncated: outcome.stderr?.truncated ?? true },
                output,
            },
        });
        if (!evidenceRefs.length) {
            return fail('evidence-unavailable', 'delivery-lint-evidence-unavailable: lint result could not be persisted' + (evidenceError ? ': ' + evidenceError : ''), {
                changedFiles, requestedFiles: files, scope,
            });
        }
        if (verdict.kind === 'fail')
            return { kind: 'fail', code: verdict.code, reason: verdict.reason, evidenceRefs };
        if (verdict.kind === 'pass')
            return { kind: 'pass', evidenceRefs };
        return { kind: 'not-applicable', evidenceRefs };
    }
    contractFailureCount(chainId, obligationId) {
        return this.service.currentGreenFailureBudget(chainId, obligationId)?.count ?? 0;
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
    async trustedChangedFiles(task, context) {
        const worktree = context.worktreeDir?.trim();
        if (!worktree)
            return null;
        const commit = context.commitHash?.trim();
        if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit))
            return null;
        const base = await this.lintDiffBase(task, context);
        if (!base)
            return null;
        if (this.service.snapshotSync().runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1) {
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
        for (const entry of status.stdout.split('\0').filter(Boolean)) {
            if (entry.length < 4 || entry[2] !== ' ')
                return null;
            const flags = entry.slice(0, 2);
            if (flags.includes('U') || flags === 'AA' || flags === 'DD')
                return null;
            if (flags === '??')
                files.add(entry.slice(3));
        }
        return { files: [...files], baseSha: base };
    }
    /** The policy baseline remains the source of the approved lint script. */
    approvedLintBaseline(task, context) {
        const contracts = this.service.snapshotSync().contracts;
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
    async lintDiffBase(task, context) {
        const worktree = context.worktreeDir;
        if (!worktree || worktree !== worktree.trim())
            return null;
        const state = this.service.snapshotSync();
        const active = state.contracts?.active.get(task.chainId);
        if (!active || canonicalDigest(active.policyRef) !== canonicalDigest(context.policyRef))
            return null;
        const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
        if (!policy || canonicalDigest(policy.ref) !== canonicalDigest(active.policyRef))
            return null;
        if (state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion !== 1) {
            return this.approvedLintBaseline(task, context);
        }
        const storedTask = state.tasks.get(task.id);
        const anchor = state.runtime.deliveryAnchors.get(task.id);
        if (!storedTask || storedTask.chainId !== task.chainId || storedTask.assignee !== 'd' || storedTask.mode !== 'execute'
            || storedTask.sessionId !== task.sessionId || context.taskId !== task.id || context.taskChainId !== task.chainId
            || context.sessionId !== storedTask.sessionId || !anchor || anchor.chainId !== task.chainId || anchor.taskId !== task.id
            || anchor.identity.target.kind !== 'task' || anchor.identity.target.chainId !== task.chainId
            || anchor.identity.target.taskId !== task.id || anchor.identity.sessionId !== storedTask.sessionId
            || anchor.sourceTaskId !== (storedTask.reworkOfTaskId ?? null) || anchor.branch !== context.branch
            || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(anchor.baseSha)
            || anchor.initialFiles.length !== 0
            || anchor.initialStatusSha256 !== createHash('sha256').update('').digest('hex'))
            return null;
        try {
            const registered = await checkRegisteredWorktree({
                targetRepoDir: policy.body.repo.repoDir, worktreeDir: worktree, targetBranch: policy.body.repo.targetBranch,
            });
            if (registered.kind !== 'registered' || registered.branch !== anchor.branch)
                return null;
            const binding = await checkWorktreeBinding({ targetRepoDir: policy.body.repo.repoDir, worktreeDir: worktree });
            if (binding.kind !== 'bound')
                return null;
            const [expectedWorktree, expectedCommon, approvedRepo, anchoredRepo] = await Promise.all([
                realpath(anchor.worktreeDir), realpath(anchor.commonGitDir), realpath(policy.body.repo.repoDir), realpath(anchor.repoDir),
            ]);
            if (registered.workdir !== expectedWorktree || binding.commonDir !== expectedCommon || approvedRepo !== anchoredRepo)
                return null;
            return anchor.baseSha;
        }
        catch {
            return null;
        }
    }
    /** 环境类放行留痕计数（F4，只观测不拦截）：数同 task 已发生的「环境类」`task/gate-skipped` 事件，
     *  把本次算作第 N 次拼进 reason（`环境类放行（本任务累计第 N 次）：<原因>`）——让"闸长期环境类放行、
     *  实际没在把关"这件事在事件流里可见。E5 不变：**不计 D 的账、不消耗 bounces**，也不改 verdict。
     *  事件读取失败只降级为不计数（可观测增强绝不阻断闸）。 */
    async annotateEnvSkip(taskId, reason) {
        let prior = 0;
        try {
            const state = await this.service.snapshot();
            prior = state.events.filter((e) => e.taskId === taskId && e.kind === 'task/gate-skipped'
                && String(e.payload['reason'] ?? '').includes('环境类')).length;
        }
        catch (error) {
            console.error('[dsh-swarm] env-skip tally failed (observability only): ' + String(error));
        }
        return `环境类放行（本任务累计第 ${prior + 1} 次）：${reason.replace(/^环境类：/, '')}`;
    }
}
function quoteShellArgument(value) {
    return `'${value.replaceAll("'", "'\\''")}'`;
}
function lintScriptFromManifest(source) {
    try {
        const manifest = JSON.parse(source);
        const lintScript = manifest.scripts?.['lint'];
        return typeof lintScript === 'string' && lintScript.trim() ? lintScript : null;
    }
    catch {
        return null;
    }
}
function directEslintScript(script) {
    if (/[;&|<>`$\r\n]/.test(script))
        return null;
    const tokens = script.trim().split(/\s+/).filter(Boolean);
    const executable = tokens.shift();
    if (executable !== 'eslint' && executable !== './node_modules/.bin/eslint'
        && executable !== 'node_modules/.bin/eslint')
        return null;
    let hasJsonFormat = false;
    const args = [];
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token === '--max-warnings') {
            const value = tokens[++index];
            if (!value || !/^\d+$/.test(value))
                return null;
            args.push(token, value);
        }
        else if (token.startsWith('--max-warnings=')) {
            if (!/^\d+$/.test(token.slice('--max-warnings='.length)))
                return null;
            args.push(token);
        }
        else if (token === '--format' || token === '-f') {
            const value = tokens[++index];
            if (value !== 'json')
                return null;
            hasJsonFormat = true;
            args.push('--format', 'json');
        }
        else if (token === '--no-warn-ignored' || token === '--no-error-on-unmatched-pattern'
            || token === '--no-inline-config' || token === '--quiet') {
            args.push(token);
        }
        else {
            return null;
        }
    }
    return { args, hasJsonFormat };
}
function relativePathInside(root, target) {
    const path = relative(root, target);
    return !path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path) ? null : path;
}
function versionInLockfile(lockfile, source, version) {
    if (lockfile === 'package-lock.json') {
        try {
            const parsed = JSON.parse(source);
            return parsed.packages?.['node_modules/eslint']?.version === version;
        }
        catch {
            return false;
        }
    }
    if (lockfile === 'pnpm-lock.yaml') {
        const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|\\n)\\s+eslint@${escaped}:\\s*(?:\\n|$)`).test(source);
    }
    if (lockfile === 'yarn.lock') {
        const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`^eslint@[^\\n]+:\\n(?:^[ \\t].*\\n)*?^[ \\t]+version ["']${escaped}["']`, 'm').test(source);
    }
    return false;
}
async function lintFilesBoundToCommit(worktreeDir, commitHash, files) {
    for (const file of files) {
        const working = await probeGit(worktreeDir, ['hash-object', '--', file]);
        const committed = await probeGit(worktreeDir, ['rev-parse', '--verify', `${commitHash}:${file}`]);
        if (working.code !== 0 || committed.code !== 0
            || working.stdout.trim() !== committed.stdout.trim())
            return false;
    }
    return true;
}
function declaredEslintVersion(source) {
    try {
        const manifest = JSON.parse(source);
        const version = manifest.devDependencies?.['eslint'] ?? manifest.dependencies?.['eslint'];
        return typeof version === 'string' && version.trim() ? version.trim() : null;
    }
    catch {
        return null;
    }
}
function eslintConfigNames(directory) {
    return [
        'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
        'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts',
        '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json',
        '.eslintrc.yaml', '.eslintrc.yml', '.eslintignore',
    ].map(name => join(directory, name));
}
async function resolveLocalEslintImport(from, specifier, root) {
    if (!specifier.startsWith('.'))
        return null;
    const base = resolve(root, from, '..', specifier);
    const candidates = [
        base, base + '.js', base + '.mjs', base + '.cjs', base + '.json',
        base + '.ts', base + '.mts', base + '.cts',
        join(base, 'index.js'), join(base, 'index.mjs'), join(base, 'index.cjs'),
    ];
    for (const candidate of candidates) {
        if (!relativePathInside(root, candidate))
            return null;
        const stat = await lstat(candidate).catch(() => null);
        if (stat?.isFile() && !stat.isSymbolicLink())
            return relative(root, candidate).split(sep).join('/');
    }
    return null;
}
async function verifyEslintInputs(worktreeDir, baselineSha, baselineManifest, changedFiles) {
    const root = await realpath(worktreeDir).catch(() => null);
    if (!root)
        return { ok: false, reason: 'bound worktree cannot be resolved' };
    const manifestPath = join(root, 'package.json');
    const currentManifest = await readFile(manifestPath, 'utf8').catch(() => null);
    const baselineVersion = declaredEslintVersion(baselineManifest);
    if (!currentManifest || !baselineVersion || declaredEslintVersion(currentManifest) !== baselineVersion) {
        return { ok: false, reason: 'approved package manifest does not pin the same ESLint dependency' };
    }
    try {
        const baseline = JSON.parse(baselineManifest);
        const current = JSON.parse(currentManifest);
        if (canonicalDigest({
            eslintConfig: baseline['eslintConfig'] ?? null,
            packageManager: baseline['packageManager'] ?? null,
        }) !== canonicalDigest({
            eslintConfig: current['eslintConfig'] ?? null,
            packageManager: current['packageManager'] ?? null,
        }))
            return { ok: false, reason: 'ESLint package configuration differs from the approved baseline' };
    }
    catch {
        return { ok: false, reason: 'package manifest could not be verified for ESLint' };
    }
    const lockfiles = [];
    for (const name of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
        const stat = await lstat(join(root, name)).catch(() => null);
        if (stat?.isFile() && !stat.isSymbolicLink())
            lockfiles.push(name);
    }
    if (lockfiles.length !== 1)
        return { ok: false, reason: 'one supported dependency lockfile is required for ESLint' };
    const lockfile = lockfiles[0];
    const currentLock = await readFile(join(root, lockfile), 'utf8').catch(() => null);
    const currentLockHash = await probeGit(root, ['hash-object', '--no-filters', '--', lockfile]);
    const baselineLock = await probeGit(root, ['rev-parse', '--verify', `${baselineSha}:${lockfile}`]);
    if (!currentLock || currentLockHash.code !== 0 || baselineLock.code !== 0
        || !currentLockHash.stdout.trim() || currentLockHash.stdout.trim() !== baselineLock.stdout.trim()) {
        return { ok: false, reason: 'the ESLint dependency lock differs from the approved baseline' };
    }
    const packagePath = join(root, 'node_modules', 'eslint', 'package.json');
    const installedPackagePath = await realpath(packagePath).catch(() => null);
    if (!installedPackagePath)
        return { ok: false, reason: 'the installed ESLint package is unavailable' };
    const installedPackageRoot = resolve(installedPackagePath, '..');
    const installedManifest = await readFile(installedPackagePath, 'utf8').catch(() => null);
    if (!installedManifest)
        return { ok: false, reason: 'the installed ESLint package manifest is unreadable' };
    let installed;
    try {
        installed = JSON.parse(installedManifest);
    }
    catch {
        return { ok: false, reason: 'the installed ESLint package manifest is invalid' };
    }
    if (installed.name !== 'eslint' || typeof installed.version !== 'string'
        || typeof installed.bin?.eslint !== 'string'
        || !versionInLockfile(lockfile, currentLock, installed.version)) {
        return { ok: false, reason: 'the installed ESLint package does not match the approved lockfile' };
    }
    const eslintEntry = resolve(installedPackageRoot, installed.bin.eslint);
    const realEslintEntry = await realpath(eslintEntry).catch(() => null);
    const entryStat = realEslintEntry ? await lstat(realEslintEntry).catch(() => null) : null;
    if (!realEslintEntry || !entryStat?.isFile() || entryStat.isSymbolicLink()
        || !relativePathInside(installedPackageRoot, realEslintEntry)) {
        return { ok: false, reason: 'the installed ESLint executable is not a regular package file' };
    }
    const launcherPath = join(root, 'node_modules', '.bin', 'eslint');
    const launcherStat = await lstat(launcherPath).catch(() => null);
    if (!launcherStat)
        return { ok: false, reason: 'the project ESLint launcher is unavailable' };
    if (launcherStat.isSymbolicLink()) {
        if (await realpath(launcherPath).catch(() => null) !== realEslintEntry) {
            return { ok: false, reason: 'the project ESLint launcher points outside the locked package' };
        }
    }
    else {
        const launcher = await readFile(launcherPath, 'utf8').catch(() => '');
        if (!launcher.includes('eslint/bin/eslint.js') || !/\bexec\s+node\b/.test(launcher)) {
            return { ok: false, reason: 'the project ESLint launcher is not a package-manager launcher' };
        }
    }
    const configPaths = new Set();
    for (const file of changedFiles) {
        const parts = file.split('/');
        for (let count = 0; count < parts.length; count++) {
            const directory = join(root, ...parts.slice(0, count));
            for (const candidate of eslintConfigNames(directory)) {
                const stat = await lstat(candidate).catch(() => null);
                if (stat?.isFile() && !stat.isSymbolicLink())
                    configPaths.add(relative(root, candidate).split(sep).join('/'));
            }
        }
    }
    const queue = [...configPaths];
    const configContents = new Map();
    while (queue.length) {
        const path = queue.pop();
        if (configContents.has(path))
            continue;
        const absolute = join(root, path);
        const stat = await lstat(absolute).catch(() => null);
        const actualPath = await realpath(absolute).catch(() => null);
        const content = await readFile(absolute, 'utf8').catch(() => null);
        const baseline = await probeGit(root, ['show', `${baselineSha}:${path}`]);
        if (!stat?.isFile() || stat.isSymbolicLink() || actualPath !== absolute
            || content === null || baseline.code !== 0 || content !== baseline.stdout) {
            return { ok: false, reason: `ESLint config input differs from the approved baseline: ${path}` };
        }
        configContents.set(path, content);
        for (const match of content.matchAll(/(?:\bfrom\s*|\bimport\s*|\brequire\s*\()\s*['"]([^'"]+)['"]/g)) {
            const specifier = match[1];
            if (!specifier.startsWith('.'))
                continue;
            const dependency = await resolveLocalEslintImport(path, specifier, root);
            if (!dependency)
                return { ok: false, reason: `ESLint local config import is unavailable: ${path} -> ${specifier}` };
            if (!configContents.has(dependency))
                queue.push(dependency);
        }
    }
    const fingerprint = canonicalDigest({
        baselineSha,
        baselineVersion,
        currentManifest,
        lockfile,
        currentLock,
        installedManifest,
        launcher: await readFile(launcherPath, 'utf8').catch(() => ''),
        eslintEntry: createHash('sha256').update(await readFile(realEslintEntry)).digest('hex'),
        config: [...configContents].sort(([left], [right]) => left.localeCompare(right)),
    });
    return { ok: true, fingerprint };
}
async function parseEslintCoverage(output, worktreeDir, requestedFiles) {
    const root = await realpath(worktreeDir).catch(() => null);
    if (!root)
        return null;
    let rows;
    try {
        rows = JSON.parse(output);
    }
    catch {
        return null;
    }
    if (!Array.isArray(rows))
        return null;
    const expected = new Set(requestedFiles);
    const results = [];
    for (const value of rows) {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return null;
        const row = value;
        if (typeof row['filePath'] !== 'string'
            || !Array.isArray(row['messages']) || !Array.isArray(row['suppressedMessages'])
            || !Number.isSafeInteger(row['errorCount']) || !Number.isSafeInteger(row['warningCount'])
            || Number(row['errorCount']) < 0 || Number(row['warningCount']) < 0)
            return null;
        const absolute = resolve(root, row['filePath']);
        const relativeFile = relativePathInside(root, absolute)?.split(sep).join('/');
        if (!relativeFile || !expected.has(relativeFile) || results.some(file => file.path === relativeFile))
            return null;
        const stat = await lstat(absolute).catch(() => null);
        const real = await realpath(absolute).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || real !== absolute)
            return null;
        const messages = row['messages'];
        const suppressed = row['suppressedMessages'];
        const severityCounts = (list) => ({
            errors: list.filter(message => message['severity'] === 2).length,
            warnings: list.filter(message => message['severity'] === 1).length,
        });
        const counted = severityCounts(messages);
        const suppressedCounts = severityCounts(suppressed);
        if (counted.errors !== Number(row['errorCount']) || counted.warnings !== Number(row['warningCount']))
            return null;
        results.push({
            path: relativeFile,
            errors: counted.errors + suppressedCounts.errors,
            warnings: counted.warnings + suppressedCounts.warnings,
            ...(messages.some(message => typeof message['message'] === 'string'
                && /file ignored because/i.test(message['message'])) ? { ignored: true } : {}),
        });
    }
    return results.length === expected.size && [...expected].every(path => results.some(file => file.path === path))
        ? results.sort((left, right) => left.path.localeCompare(right.path)) : null;
}
/** 活会话注册表（对齐 assembly.ts 既有写法：`ctx.get('agents').list()`）。取不到按空表处理。 */
function listLiveAgents(ctx) {
    try {
        const agents = ctx.get('agents');
        return (agents?.list?.() ?? []);
    }
    catch {
        return [];
    }
}
function findCurrentRun(contracts, task, resolved, itemId, context, methodSourceRef) {
    const matches = [...contracts.runs.values()].filter(run => run.chainId === task.chainId && run.taskId === task.id && run.origin === 'd-gate'
        && run.itemId === itemId
        && canonicalDigest(run.policyRef) === canonicalDigest(resolved.policy.ref)
        && canonicalDigest(run.planRef) === canonicalDigest(resolved.plan.ref)
        && run.before.worktreeDir === context.worktreeDir
        && run.before.branch === context.branch
        && run.before.headSha === context.commitHash
        && (contracts.pendingRuns.get(run.requestId)?.request.request.methodSourceRef ?? null) === methodSourceRef
        && run.before.inputDigest === run.after.inputDigest);
    for (const run of matches.sort((left, right) => right.endedAt - left.endedAt)) {
        const assessments = [...contracts.assessments.values()]
            .filter(value => value.runId === run.id);
        if (assessments.some(assessment => assessment.category === 'stale'))
            continue;
        const assessment = assessments[0];
        // Only a satisfied assessment is current GREEN evidence. An `unknown`
        // assessment never confirmed an executed case, so it cannot be reused.
        const item = resolved.plan.body.items.find(value => value.id === itemId);
        if (assessment && assessment.category === expectedAssessmentCategory(item?.verificationType))
            return run;
    }
    return null;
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
    if (!patterns.length)
        return { ok: false, code: 'green-selection-empty-pattern' };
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
    return 'The runner report did not confirm any executed case. Obtain a verified GREEN run whose report shows the selected cases actually ran.';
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
/** D 会话**真实** cwd（F6，会话落盘的桶定位提示）：活 D 会话 `session.header.cwd` 优先——
 *  宿主建角色会话时以 `meta: { cwd: sessionCwd }` 落 header（`src/dispatcher/agent-runner.ts:174,192`），
 *  读取先例见 `src/roles/toolsets.ts:456`；回落链 workspaceDir（`agent-runner.ts:77` 同源取值）。
 *  都不可得 → 空串（= 无提示，session-tree 走全量扫描）；**绝不**回落事件存储目录（非 D 会话 cwd）。 */
function resolveSessionCwd(ctx, task, state) {
    const live = listLiveAgents(ctx).find((agent) => agent.id === `kbn-${task.id}`)?.session?.header?.cwd;
    if (typeof live === 'string' && live.trim())
        return live.trim();
    const workspace = state.chains.get(task.chainId)?.workspaceDir;
    return typeof workspace === 'string' && workspace.trim() ? workspace.trim() : '';
}
/** 日志闸留痕（E3：降级为留痕/告警，**绝不参与 verdict**）：取 D 会话树（活会话内存优先 + 落盘 zstd 兜底，
 *  含子孙委派会话），在事件流里找该命令的 bash 调用并按 H2 判定结果，拼成一行留痕串。
 *  cwd 提示必须是 D 会话**真实** cwd——活 D 会话 `session.header.cwd`（先例 toolsets.ts:456）优先，
 *  回落链 workspaceDir；都拿不到则空串（= 无提示，session-tree 走全量扫描）。
 *  整段包 try/catch：任何失败只写 unavailable（留痕缺失不得影响裁决，更不得 throw）。 */
async function collectSessionTrace(input) {
    const sessionId = `kbn-${input.taskId}`;
    try {
        const tree = await collectSessionTreeEvents({
            rootSessionId: sessionId,
            liveAgents: input.liveAgents,
            cwd: input.cwd,
            sessionsRoot: defaultSessionsRoot(),
        });
        if (!tree)
            return 'session-evidence: unavailable';
        const match = matchSessionRun(tree.events, input.command);
        const where = `${sessionId} seq ${match.seq ?? '?'}`;
        if (match.state === 'hit-ok')
            return `session-evidence: hit-ok (${where})`;
        if (match.state === 'hit-failed')
            return `session-evidence: hit-failed (${where}${match.note ? '，' + match.note : ''})`;
        if (!tree.complete)
            return `session-evidence: partial (${sessionId} 会话树取数不全)`;
        return 'session-evidence: none';
    }
    catch (error) {
        console.error('[dsh-swarm] session trace failed (log gate degraded to trace only): ' + String(error));
        return 'session-evidence: unavailable';
    }
}
/** E10 闸执行证据落盘（**绝不抛**）：把一次执行事实（含 run=null 的"未执行/不可用"）追加写
 *  `<dir>/gate-logs/<taskId>.log`，返回路径供 detail 引用；IO 故障 → `(log write failed)` 兜底值，
 *  落盘失败不得影响 verdict（留档是旁路，不是判据）。 */
async function writeGateEvidence(dir, taskId, input) {
    const run = input.run;
    try {
        return await writeGateLog(dir, taskId, {
            command: input.plan.command,
            exitCode: run?.exitCode ?? null,
            signal: run?.signal ?? null,
            timedOut: run?.timedOut ?? false,
            durationMs: run?.durationMs ?? 0,
            reason: run?.reason ?? '执行器不可用/未执行——留痕放行',
            verdict: run?.kind ?? 'env',
            outputTail: run?.outputTail ?? '',
            sessionTrace: input.sessionTrace,
            ...(input.workspaceDelta === undefined ? {} : { workspaceDelta: input.workspaceDelta }),
        });
    }
    catch (error) {
        console.error('[dsh-swarm] gate evidence log write failed (verdict unaffected): ' + String(error));
        return '(log write failed)';
    }
}
/** A failed or oversized snapshot is non-blocking and produces no workspace warning. */
async function gitTrackedSnapshot(wt) {
    const status = await probeGit(wt, ['status', '--porcelain', '--untracked-files=no', '--no-renames', '-z']);
    if (status.code !== 0)
        return null;
    const statusFiles = trackedStatusMetadata(status.stdout);
    if (!statusFiles)
        return null;
    const trackedPaths = [...statusFiles.keys()];
    const indexFiles = await trackedIndexSnapshot(wt, trackedPaths);
    if (!indexFiles)
        return null;
    const worktreeMetadataResult = await probeGit(wt, ['diff-files', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', '-z']);
    if (worktreeMetadataResult.code !== 0 && worktreeMetadataResult.code !== 1)
        return null;
    const worktreeMetadata = trackedDiffMetadata(worktreeMetadataResult.stdout);
    if (!worktreeMetadata)
        return null;
    // Hash only tracked paths reported by status. Passing each path as an argv item keeps
    // newline/carriage-return names unambiguous; both argv bytes and output stay bounded.
    const paths = trackedPaths.filter((path) => !statusFiles.get(path)?.includes('D'));
    const worktree = await trackedContentHashes(wt, paths);
    if (!worktree)
        return null;
    return { status: statusFiles, index: indexFiles, worktreeMetadata, worktree };
}
/** Describe net tracked-file changes without exposing contents, cleaning, reverting, or blocking. */
function describeWorkspaceDelta(before, after) {
    if (!before || !after)
        return undefined;
    const paths = new Set([...before.status.keys(), ...after.status.keys(), ...before.index.keys(), ...after.index.keys(), ...before.worktreeMetadata.keys(), ...after.worktreeMetadata.keys(), ...before.worktree.keys(), ...after.worktree.keys()]);
    const tracked = [...paths].filter((path) => before.status.get(path) !== after.status.get(path)
        || before.index.get(path) !== after.index.get(path)
        || before.worktreeMetadata.get(path) !== after.worktreeMetadata.get(path)
        || before.worktree.get(path) !== after.worktree.get(path));
    return tracked.length > 0 ? `被跟踪文件变更 ${summarizeFiles(tracked.map(escapePathForDisplay))}` : undefined;
}
/** Parse git status --porcelain -z records into path → status; untracked paths are excluded by Git. */
function trackedStatusMetadata(raw) {
    if (!raw)
        return new Map();
    const records = raw.split('\0');
    if (records.at(-1) === '')
        records.pop();
    const files = new Map();
    for (const record of records) {
        if (record.length < 4 || record[2] !== ' ')
            return undefined;
        files.set(record.slice(3), record.slice(0, 2));
    }
    return files;
}
/** Parse Git raw metadata records only; the parser retains and emits no file-content data. */
function trackedDiffMetadata(raw) {
    if (!raw)
        return new Map();
    const records = raw.split('\0');
    if (records.at(-1) === '')
        records.pop();
    if (records.length % 2 !== 0)
        return undefined;
    const files = new Map();
    for (let index = 0; index < records.length; index += 2) {
        const metadata = records[index];
        const path = records[index + 1];
        if (!metadata.startsWith(':') || !path)
            return undefined;
        files.set(path, metadata);
    }
    return files;
}
/** Parse git ls-files --stage -z records; unlike diff against HEAD this also works before the first commit. */
function trackedIndexMetadata(raw) {
    if (!raw)
        return new Map();
    const records = raw.split('\0');
    if (records.at(-1) === '')
        records.pop();
    const files = new Map();
    for (const record of records) {
        const separator = record.indexOf('\t');
        if (separator < 0)
            return undefined;
        const metadata = record.slice(0, separator);
        const path = record.slice(separator + 1);
        if (!/^[0-7]{6} [0-9a-f]{40,64} [0-3]$/.test(metadata) || !path)
            return undefined;
        files.set(path, [...(files.get(path) ?? []), metadata]);
    }
    return new Map([...files].map(([path, entries]) => [path, entries.sort().join('|')]));
}
/** Query only status-derived literal paths, with conservative per-call argv and output budgets. */
async function trackedIndexSnapshot(wt, paths) {
    const result = new Map();
    let batch = [];
    let argvBytes = 0;
    let outputBudget = 0;
    const flush = async () => {
        if (batch.length === 0)
            return true;
        const staged = await probeGit(wt, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...batch]);
        if (staged.code !== 0)
            return false;
        const parsed = trackedIndexMetadata(staged.stdout);
        if (!parsed || [...parsed.values()].some((metadata) => metadata.length > 256))
            return false;
        for (const [path, metadata] of parsed)
            result.set(path, metadata);
        batch = [];
        argvBytes = 0;
        outputBudget = 0;
        return true;
    };
    for (const path of paths) {
        const pathBytes = Buffer.byteLength(path) + 1;
        // Reserve for up to three index stages per path and fixed Git metadata per record.
        const recordBudget = pathBytes * 3 + 256;
        if (pathBytes > 48 * 1024 || recordBudget > 48 * 1024)
            return null;
        if (argvBytes + pathBytes > 48 * 1024 || outputBudget + recordBudget > 48 * 1024) {
            if (!(await flush()))
                return null;
        }
        batch.push(path);
        argvBytes += pathBytes;
        outputBudget += recordBudget;
    }
    if (!(await flush()))
        return null;
    return result;
}
/** Hash tracked paths through argv in bounded batches; output contains object IDs only. */
async function trackedContentHashes(wt, paths) {
    const result = new Map();
    let batch = [];
    let argvBytes = 0;
    let outputBudget = 0;
    const flush = async () => {
        if (batch.length === 0)
            return true;
        const hashes = await probeGit(wt, ['hash-object', '--', ...batch]);
        if (hashes.code !== 0)
            return false;
        const values = hashes.stdout.trimEnd().split('\n');
        if (values.length !== batch.length || values.some((value) => !/^[0-9a-f]{40,64}$/i.test(value)))
            return false;
        batch.forEach((path, index) => result.set(path, values[index]));
        batch = [];
        argvBytes = 0;
        outputBudget = 0;
        return true;
    };
    for (const path of paths) {
        const pathBytes = Buffer.byteLength(path) + 1;
        const hashOutputBudget = 80;
        if (pathBytes > 48 * 1024)
            return null;
        if (argvBytes + pathBytes > 48 * 1024 || outputBudget + hashOutputBudget > 48 * 1024) {
            if (!(await flush()))
                return null;
        }
        batch.push(path);
        argvBytes += pathBytes;
        outputBudget += hashOutputBudget;
    }
    if (!(await flush()))
        return null;
    return result;
}
/** Escape control characters so unusual tracked filenames remain visible without injecting log lines. */
function escapePathForDisplay(path) {
    return path.replace(/[\x00-\x1f\x7f]/g, (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`);
}
function summarizeFiles(files) {
    return files.length > 5 ? `${files.slice(0, 5).join(', ')} 等 ${files.length} 项` : files.join(', ');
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
            // The delegation trace follows the chain's contract version: v1 chains
            // carry the legacy packages/subagents count, v2 chains carry the T12
            // packages/attempts/recovery/takeover shape (master plan v1.1 T12).
            const chainVersion = state.chains.get(task.chainId)?.executionContractVersion ?? null;
            const delegationResults = (chainVersion === 2
                ? delegationT12TraceResults
                : delegationTraceResults)(parentTasks.map((t) => ({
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
/** 链规格卡上冻结的 TDD 计划与基线（只读；旧链 → null）。 */
function specCardTddPlanOf(state, chainId) {
    const chain = state.chains.get(chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    if (!card?.tddPlan)
        return null;
    return { plan: card.tddPlan, baselineSha: card.baselineSha ?? null };
}
/** 当前变更集合（基线段 `diff --name-status` + 工作区/未跟踪状态），供 test_files 与禁自建判定。 */
async function gitChangeEntries(wt, base) {
    const entries = [];
    if (base) {
        const diff = await probeGit(wt, ['diff', '--name-status', `${base}...HEAD`]);
        if (diff.code === 0) {
            for (const line of diff.stdout.split('\n')) {
                const parts = line.split('\t');
                const status = parts[0]?.trim() ?? '';
                const path = parts[parts.length - 1]?.trim() ?? '';
                if (status && parts.length > 1 && path)
                    entries.push({ status, path });
            }
        }
    }
    const status = await probeGit(wt, ['status', '--porcelain', '--untracked-files=all']);
    if (status.code === 0) {
        for (const line of status.stdout.split('\n')) {
            if (line.length < 4)
                continue;
            entries.push({ status: line.slice(0, 2).trim() || 'M', path: line.slice(3).trim() });
        }
    }
    return entries;
}
/** 闸事实采集（只读 git/文件；闸本身不 spawn）：基线/当前内容按需读取，提交顺序用 git 判定。 */
async function buildTddGateFacts(wt, frozen, metadata, diff) {
    const active = frozen.plan.existingRunner ?? frozen.plan.plan;
    const split = active ? splitTddSource(active.source) : null;
    const paths = new Set(['package.json']);
    if (split)
        paths.add(split.path);
    const baseline = new Map();
    const current = new Map();
    for (const path of paths) {
        baseline.set(path, frozen.baselineSha && wt.trim() ? await readBaselineText(wt, frozen.baselineSha, path) : null);
        current.set(path, wt.trim() ? await readWorktreeText(wt, path) : null);
    }
    const tdd = metadata['tdd'];
    const redCommit = typeof tdd?.red?.commit === 'string' ? tdd.red.commit.trim() : '';
    const implCommit = typeof metadata['commit_hash'] === 'string' ? metadata['commit_hash'].trim() : '';
    const order = redCommit && implCommit && wt.trim() ? await gitIsAncestor(wt, redCommit, implCommit) : null;
    return {
        baselineSha: frozen.baselineSha,
        baselineFileExists: (path) => baseline.get(path) != null,
        baselineFileContains: (path, needle) => {
            const text = baseline.get(path);
            return typeof text === 'string' && text.includes(needle);
        },
        diff,
        baselineFileContent: (path) => baseline.get(path) ?? null,
        currentFileContent: (path) => current.get(path) ?? null,
        isAncestor: (a, b) => (a === redCommit && b === implCommit ? order : null),
    };
}
/** 基线提交中的文件内容；不存在/不可读 → null（只读 git，不执行声明命令）。 */
async function readBaselineText(wt, sha, path) {
    const shown = await probeGit(wt, ['show', `${sha}:${path}`]);
    return shown.code === 0 ? shown.stdout : null;
}
function materializeTddCommand(argv, rawTdd) {
    const tdd = rawTdd && typeof rawTdd === 'object' && !Array.isArray(rawTdd) ? rawTdd : {};
    const placeholders = argv.map((token) => /^\{([A-Za-z0-9_.-]+)\}$/.exec(token)?.[1] ?? null).filter((value) => value !== null);
    if (placeholders.length === 0)
        return { ok: true, command: argv.join(' ') };
    const unknown = placeholders.filter((name) => name !== 'testFile' && name !== 'testFiles');
    if (unknown.length > 0)
        return { ok: false, reason: `冻结命令包含无法安全展开的占位符：${unknown.map((name) => `{${name}}`).join(', ')}` };
    const files = Array.isArray(tdd['test_files'])
        ? tdd['test_files'].filter((file) => typeof file === 'string' && file.trim().length > 0)
        : [];
    if (files.length === 0)
        return { ok: false, reason: '冻结命令需要 {testFile}/{testFiles}，但 D 未声明具体 test_files' };
    const expanded = argv.flatMap((token) => /^\{(?:testFile|testFiles)\}$/.test(token) ? files : [token]);
    return { ok: true, command: expanded.join(' ') };
}
async function readWorktreeText(wt, path) {
    try {
        return await readFile(join(wt, path), 'utf8');
    }
    catch {
        return null;
    }
}
/** 提交顺序（git merge-base --is-ancestor）；非法 rev 或 git 故障 → null。 */
async function gitIsAncestor(wt, commit, of) {
    if (!/^[0-9a-f]{4,64}$/i.test(commit) || !/^[0-9a-f]{4,64}$/i.test(of))
        return null;
    const result = await probeGit(wt, ['merge-base', '--is-ancestor', commit, of]);
    if (result.code === 0)
        return true;
    if (result.code === 1)
        return false;
    return null;
}
/** 只读解析 TDD 计划的基线提交（/openspec 建卡前填充 baselineRef/baselineSha）：
 *  目标分支（或 origin/HEAD / HEAD）的 commit。失败返回 null——domain 不 spawn，调用方决定放行或拒绝。 */
export async function resolveTddBaseline(repoDir, ref) {
    const dir = typeof repoDir === 'string' ? repoDir.trim() : '';
    if (!dir)
        return null;
    const wanted = typeof ref === 'string' ? ref.trim() : '';
    const candidates = wanted ? [wanted, `origin/${wanted}`] : ['origin/HEAD', 'HEAD', 'main', 'master'];
    for (const candidate of candidates) {
        const result = await probeGit(dir, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
        const sha = result.code === 0 ? result.stdout.trim() : '';
        if (sha)
            return { ref: candidate, sha };
    }
    return null;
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
async function gitCurrentBranch(wt) {
    const result = await probeGit(wt, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return result.code === 0 ? result.stdout.trim() || null : null;
}
/** Resolve the default upstream branch when the declared diff base equals the feature branch. */
async function gitDefaultBranch(wt) {
    const result = await probeGit(wt, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    if (result.code === 0) {
        const remote = result.stdout.trim();
        if (remote)
            return remote;
    }
    // A repository without a remote still has a local default branch. The
    // round's baseline has to be resolvable there too, otherwise the trusted
    // change set of the round cannot be computed at all.
    const local = await probeGit(wt, ['config', '--get', 'init.defaultBranch']);
    if (local.code === 0 && local.stdout.trim())
        return local.stdout.trim();
    for (const candidate of ['main', 'master']) {
        const exists = await probeGit(wt, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`]);
        if (exists.code === 0)
            return candidate;
    }
    return null;
}
async function gitShowFileDiff(wt, commitHash, relativePath) {
    const result = await probeGit(wt, ['show', '--format=', commitHash, '--', relativePath]);
    return result.code === 0 ? result.stdout : null;
}
async function gitDiffNames(wt, base) {
    const result = await probeGit(wt, ['diff', '--name-only', `${base}...HEAD`]);
    if (result.code !== 0) {
        const message = result.stderr.trim() || `git diff exit ${result.code}`;
        const kind = result.code !== null && /bad revision|unknown revision|not a valid object name/.test(message) ? 'bad-revision' : 'git-failed';
        return { files: null, error: { kind, message } };
    }
    return { files: result.stdout.split('\n').map((s) => s.trim()).filter(Boolean) };
}
