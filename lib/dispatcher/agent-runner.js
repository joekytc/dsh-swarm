import { SessionId } from '@deepseek-ai/dsh-session';
import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { probeOcr } from '../services/ocr-cli.js';
import { registerDtTaskChain, unregisterDtTaskChain } from '../roles/toolsets.js';
import { buildModelCandidates, isModelUnavailableError, spawnWithCandidates } from './model-candidates.js';
import { registerModelChain } from './model-chain.js';
import { toolName, isGuardSynthesizedReply, lastTurnEnd, eventType, sumTurnUsage } from './session-events.js';
import { logToDispatcherLog } from './dispatcher-log.js';
import { filterCandidatesByCatalog } from '../services/llm-catalog.js';
import { attachSessionToWorkspace, resolveOrCreateWorkspace } from './workspace-attach.js';
import { classifyPathContainment, resolveTargetRepoDir } from './target-repo.js';
import { buildContext, ContractContextUnavailableError, runnerContextAdditions } from './task-context.js';
import { resolveCurrentReviewTarget } from './contract-view.js';
import { bindRuntimeActivation, createTaskSetup, roleContractFallbackFor } from './runner-setup.js';
import { resumeOrReuse } from './session-identity.js';
import { acquireCreationAdmission } from './session-admission.js';
import { deliveryAnchorForRepo, resolveReworkSources, runtimeAttemptKey, runtimeTargetKey } from '../domain/runtime-execution.js';
import { resolveDtReviewRepoRoots } from '../domain/dt-recheck.js';
import { approvedRepoBindings } from '../domain/contract-policy.js';
import { signedFailureFact } from '../domain/failure-write.js';
import { registerRetainedCardContext } from './retained-card-context.js';
import { prepareDeliveryWorktree, resolveReworkDeliverySource } from '../services/delivery-worktree.js';
import { checkRegisteredWorktree } from '../services/worktree-binding.js';
import { approvedWorktreePath } from '../services/worktree-bootstrap.js';
import { seedDeliveryChecklists } from '../services/checklist-seed.js';
import { bindRuntimeIdentity, hasRuntimeIdentityBinding, runtimeIdentityForAgent } from '../services/runtime-identity-binding.js';
/** 跨实例准入在创建前被回收：本次放弃创建（fail-closed），不是模型/角色质量失败。 */
class SessionAdmissionLostError extends Error {
    constructor() {
        super('session admission was reclaimed by another instance before creation');
        this.name = 'SessionAdmissionLostError';
    }
}
class W3AcceptancePendingError extends Error {
}
class SupersededDispatch extends Error {
}
/** 瞬时基础设施错误（会话 live 锁/网络超时）与任务质量失败区分——infra 不计入 attempts 重试预算。 */
function isInfraError(err) {
    return /cannot prepare session|while it is live|timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|socket|INACTIVE_EFFECT|cannot create effect on inactive context/i.test(String(err));
}
/** turn 级错误分类（环境中止 ≠ 角色不收敛）：config（模型/effort/模板变量，重派必撞 → block 等人工修）/
 *  transient（配额、限流、网络类 → failTask(infra)）/ unknown（计入 attempts 有界重试）。
 *  三种去向都不写 protocol_violation、不烧 PV 护栏预算——环境错误不是角色协议违规。 */
export function classifyTurnError(code, message) {
    if (code === 'UNKNOWN_MODEL' || code === 'UNSUPPORTED_REASONING_EFFORT' || code === 'INVALID_REQUEST')
        return 'config';
    if (/UNKNOWN_MODEL|UNSUPPORTED_REASONING_EFFORT|unknown prompt variable|no configured model|model-unavailable|不支持 reasoningEffort|模板变量/i.test(message))
        return 'config';
    if ((code ?? '').includes('QUOTA') || /quota|rate.?limit|\b429\b|\b402\b|insufficient balance|payment required|credit balance.*low|余额不足|欠费/i.test(message) || isInfraError(message))
        return 'transient';
    return 'unknown';
}
/** 配置类错误的可执行修法（字段/取值/配置位置），拼进 block reason 供用户直接改配置。 */
export function describeConfigError(code, message) {
    const field = code === 'UNSUPPORTED_REASONING_EFFORT' || /reasoning ?effort|effort/i.test(message)
        ? 'roles.models.<角色>.reasoningEffort'
        : /template|prompt variable|\{\{/i.test(message)
            ? 'personas/<角色>/preset.yml 与 agent.cordis.yml 的模板变量'
            : 'roles.models.<角色>.provider / model / fallbacks';
    return '配置字段：' + field
        + '；修法：按该模型声明的 reasoningEffort 支持集合改值（GUI 配置面板「模型」卡会列出支持集合），或删除该字段改用模型默认；'
        + '配置位置：config-override.json（GUI 写入）或 dsh-swarm 插件配置 roles.models。<角色>。';
}
/** 每任务一次性角色 agent：创建/resume、上下文组装、协议违规检测。 */
export class AgentRunner {
    ctx;
    kanban;
    configProvider;
    wiki;
    defaultModel;
    probeOcrFn;
    storageDir;
    constructor(ctx, kanban, configProvider, wiki, defaultModel, deps) {
        this.ctx = ctx;
        this.kanban = kanban;
        this.configProvider = configProvider;
        this.wiki = wiki;
        this.defaultModel = defaultModel;
        this.probeOcrFn = deps?.probeOcrFn ?? probeOcr;
        this.storageDir = deps?.storageDir;
    }
    async runTask(taskId, runtimeIdentity) {
        let state = await this.kanban.snapshot();
        const task = state.tasks.get(taskId);
        if (!task)
            throw new Error('unknown task: ' + taskId);
        // todo（V 建卡默认态，无父任务即就绪）/ ready / failed（重试）均可调度；其余状态拒
        if (task.status !== 'ready' && task.status !== 'todo' && task.status !== 'failed')
            throw new Error('task not schedulable: ' + task.status);
        const taskChain = state.chains.get(task.chainId);
        if (isHistoricalChain(taskChain))
            throw new Error('legacy-chain-read-only: ' + task.chainId);
        if (state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1 && !runtimeIdentity) {
            throw new Error('new V2 task dispatch requires a reserved runtime identity');
        }
        if (state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1
            && task.assignee === 'w' && task.mode === 'kb' && taskChain?.status !== 'executing') {
            return;
        }
        // 0.1.0 delegation：DT 任务运行期注册 chainId（全局子代理 guard 的
        // wiki review namespace 同步解析源）；runTask 结束注销。
        if (task.assignee === 'dt') {
            registerDtTaskChain(task.id, task.chainId, resolveDtReviewRepoRoots(state, task, taskChain?.workspaceDir ?? '/'));
        }
        try {
            // 归组：角色会话 cwd 恒为主 agent 工作空间（Chain.workspaceDir）。
            // 缺失时询问用户注册工作区；仍不可得 → block('workspace-unknown')，绝不静默落 kanban 存储目录。
            const chain = taskChain;
            if (runtimeIdentity) {
                const expectedSessionId = task.resumeSessionId ?? task.sessionId;
                const current = state.runtime.currentByTarget.get(runtimeTargetKey(runtimeIdentity.target));
                const attempt = state.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                if (runtimeIdentity.target.kind !== 'task' || runtimeIdentity.target.chainId !== task.chainId
                    || runtimeIdentity.target.taskId !== task.id || runtimeIdentity.sessionId !== expectedSessionId
                    || current?.roundId !== runtimeIdentity.roundId || current.attemptId !== runtimeIdentity.attemptId
                    || attempt?.status !== 'reserved') {
                    throw new Error('runtime dispatch identity is stale or does not match the V2 task');
                }
            }
            const stopBeforeExecution = async (reason, category = 'runtime-assembly', code = 'runtime-unavailable') => {
                if (runtimeIdentity) {
                    await this.kanban.interruptRuntime(runtimeIdentity, {
                        id: randomUUID(), identity: runtimeIdentity, target: runtimeIdentity.target,
                        code, category, source: 'host', confidence: 'verified', detail: reason, evidenceRefs: [],
                    });
                    return;
                }
                const currentState = this.kanban.snapshotSync();
                if (currentState.runtime.adoptedChains.has(task.chainId)) {
                    const target = { kind: 'task', chainId: task.chainId, taskId };
                    const current = currentState.runtime.currentByTarget.get(runtimeTargetKey(target));
                    const activeAttempt = current?.attemptId
                        ? [...currentState.runtime.attempts.values()].find(attempt => attempt.identity.roundId === current.roundId && attempt.identity.attemptId === current.attemptId
                            && runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target))?.identity ?? null
                        : null;
                    await this.kanban.interruptRuntime(activeAttempt, {
                        id: randomUUID(), identity: activeAttempt, target, code, category, source: 'host',
                        confidence: 'verified', detail: reason, evidenceRefs: [],
                    });
                    return;
                }
                const current = currentState.tasks.get(taskId);
                if (current && current.status !== 'failed' && current.status !== 'running')
                    await this.kanban.claimTask(taskId, 'system');
                await this.kanban.blockTask(taskId, reason, 'system');
            };
            let sessionCwd = chain?.workspaceDir ?? null;
            if (!sessionCwd) {
                sessionCwd = await resolveOrCreateWorkspace(this.ctx, null, 'task ' + task.id + ' ' + task.assignee + '/' + task.mode);
            }
            if (!sessionCwd) {
                await this.kanban.comment(taskId, `链未绑定工作区（Chain.workspaceDir 缺失且用户未提供工作区路径）。请重新 ${this.configProvider.getEffective().prefixRoutes.plan} 绑定主 agent 工作空间后重试。`, 'system');
                await stopBeforeExecution('workspace-unknown: 链未绑定工作区（Chain.workspaceDir 缺失）');
                return;
            }
            // D(execute)：目标仓库解析（供前置授权判定 + git 凭据注入目标 + 上下文）；
            // 会话 cwd 不再指向仓库（会话必须在主 agent 工作空间）。
            const isDExecute = task.assignee === 'd' && task.mode === 'execute';
            let dRepo = null;
            if (isDExecute) {
                const target = resolveTargetRepoDir(task, state);
                if (target.kind === 'rejected') {
                    const reason = `target-repo-${target.code}: ${target.reason}`;
                    await this.kanban.comment(taskId, `D 执行已暂停：${target.reason}`, 'system');
                    await stopBeforeExecution(reason);
                    return;
                }
                dRepo = target.repoDir;
            }
            // D 目标仓库在会话工作空间外 → 跑 D 前先询问用户是否允许（一次授权，D 以 full-access 执行不再逐次提示）。
            // 不允许/无询问通道 → claim+block 等待人工放行（状态机要求 running 才能 block）。
            if (isDExecute && dRepo) {
                const containment = classifyPathContainment(dRepo, sessionCwd);
                if (containment.kind === 'unresolved') {
                    const reason = 'target-repo-path-unresolved: 无法安全解析会话工作空间或已批准目标路径；请检查符号链接，必要时用 /openspec 新建链并配置有效仓库目标';
                    await this.kanban.comment(taskId, 'D 执行已暂停：' + reason, 'system');
                    await stopBeforeExecution(reason);
                    return;
                }
                // 后续 setup、凭据注入与权限提示只使用 realpath 目标，避免 symlink alias 绕过越界授权。
                dRepo = containment.targetPath;
                if (containment.kind === 'outside') {
                    const allowed = await this.requestRepoPermission(containment.targetPath, containment.workspacePath);
                    if (!allowed) {
                        await this.kanban.comment(taskId, 'D 执行需要访问会话工作空间外的目标仓库 ' + containment.targetPath + '（会话工作空间：' + containment.workspacePath + '）。继续原卡后将重新询问仓库授权，继续本身不会授权。', 'system');
                        await stopBeforeExecution('repo-outside-workspace: 目标仓库 ' + containment.targetPath + ' 在会话工作空间外，需用户授权。继续后重新询问。', 'permission-denied');
                        return;
                    }
                }
            }
            const anchorRequired = isDExecute
                && state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1;
            if (anchorRequired && runtimeIdentity) {
                if (!dRepo || !this.storageDir) {
                    await this.stopRuntimeForError(runtimeIdentity, new Error('delivery-anchor-storage-unavailable: approved repository or DSH storage root is unavailable'));
                    return;
                }
                const anchorAdmission = acquireCreationAdmission(this.storageDir, 'delivery-' + taskId);
                if (!anchorAdmission.acquired) {
                    if (anchorAdmission.reason === 'busy') {
                        logToDispatcherLog(this.configProvider, '[delivery-anchor] task=' + taskId + ' skipped: another dispatcher holds the anchor admission');
                        return;
                    }
                    await this.stopRuntimeForError(runtimeIdentity, new Error(anchorAdmission.reason === 'unsupported'
                        ? 'delivery-anchor-admission-unsupported: storage filesystem cannot guarantee exclusive D worktree preparation'
                        : 'delivery-anchor-admission-failed: cannot create exclusive D worktree preparation admission'));
                    return;
                }
                const anchorHeartbeat = setInterval(() => anchorAdmission.heartbeat(), 60_000);
                anchorHeartbeat.unref?.();
                const anchorAbort = new AbortController();
                let unsubscribeAnchor = () => { };
                try {
                    unsubscribeAnchor = this.kanban.subscribe(event => {
                        if (event.chainId !== task.chainId || event.taskId !== taskId)
                            return;
                        if (event.kind === 'task/blocked' || event.kind === 'task/archived') {
                            anchorAbort.abort();
                        }
                        else if (event.kind === 'runtime/attempt-ended' || event.kind === 'runtime/interrupted') {
                            const ended = event.payload['identity'];
                            if (ended && runtimeAttemptKey(ended) === runtimeAttemptKey(runtimeIdentity))
                                anchorAbort.abort();
                            else if (event.kind === 'runtime/interrupted' && ended === null
                                && this.kanban.snapshotSync().runtime.currentByTarget.get(runtimeTargetKey(runtimeIdentity.target))?.interruptionId === event.payload['id']) {
                                anchorAbort.abort();
                            }
                        }
                    });
                    const beforeAnchor = this.kanban.snapshotSync();
                    const currentAnchorAttempt = beforeAnchor.runtime.currentByTarget.get(runtimeTargetKey(runtimeIdentity.target));
                    if (beforeAnchor.tasks.get(taskId)?.status !== 'ready'
                        || currentAnchorAttempt?.roundId !== runtimeIdentity.roundId
                        || currentAnchorAttempt.attemptId !== runtimeIdentity.attemptId
                        || currentAnchorAttempt.interruptionId
                        || beforeAnchor.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity))?.status !== 'reserved') {
                        anchorAbort.abort();
                    }
                    const sourceTaskId = task.reworkOfTaskId;
                    const active = state.contracts?.active.get(task.chainId);
                    const policy = active
                        ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)
                        : undefined;
                    if (!policy)
                        throw new Error('delivery anchor requires the active approved policy');
                    const bindings = approvedRepoBindings(policy.body);
                    const additionalBindings = bindings.slice(1);
                    const approvedRepoDir = policy.body.repo.repoDir;
                    const reworkSources = sourceTaskId && additionalBindings.length
                        ? resolveReworkSources(state, task.chainId, sourceTaskId, bindings) : undefined;
                    const canonicalRepoDir = await realpath(approvedRepoDir);
                    if (canonicalRepoDir !== dRepo)
                        throw new Error('delivery anchor repository differs from the approved policy');
                    let baseSha = null;
                    let executionBranch;
                    const executionMode = policy.body.repo.executionMode ?? 'checkout';
                    if (executionMode === 'in-repo-worktree' && !policy.body.repo.worktreeName) {
                        throw new Error('in-repo-worktree policy is missing worktreeName');
                    }
                    let executionDirectory = approvedWorktreePath(policy.body.repo);
                    if (reworkSources) {
                        const primary = reworkSources.get(approvedRepoDir);
                        baseSha = primary.commit;
                        executionDirectory = primary.anchor.worktreeDir;
                        executionBranch = primary.anchor.branch;
                    }
                    else if (sourceTaskId) {
                        const sourceTask = state.tasks.get(sourceTaskId);
                        const commit = state.handoffs.get(sourceTaskId)?.metadata?.['commit_hash'];
                        if (!sourceTask || sourceTask.chainId !== task.chainId || sourceTask.assignee !== 'd'
                            || sourceTask.mode !== 'execute' || sourceTask.status !== 'done'
                            || typeof commit !== 'string' || !commit.trim()) {
                            throw new Error('rework delivery anchor requires a completed source D commit');
                        }
                        baseSha = commit;
                        // A rework starts from the completed source D commit. That commit
                        // lives on the source delivery branch, not at the approved
                        // checkout's HEAD, so the source delivery directory is the only
                        // checkout that can be at the approved base commit. The source
                        // anchor is the system's own record of that directory.
                        const sourceAnchor = deliveryAnchorForRepo(state.runtime, sourceTaskId, approvedRepoDir);
                        const source = resolveReworkDeliverySource({
                            anchor: sourceAnchor,
                            handoffMetadata: state.handoffs.get(sourceTaskId)?.metadata,
                        });
                        executionDirectory = source.directory;
                        // Historical policies named the merge branch rather than the delivery branch.
                        // Explicit baseBranch policies use targetBranch for the delivery branch.
                        if (policy.body.repo.baseBranch === undefined)
                            executionBranch = source.branch;
                    }
                    else {
                        if (!policy.body.repo.baselineSha)
                            throw new Error('initial delivery anchor requires the approved repository baseline SHA');
                        baseSha = policy.body.repo.baselineSha;
                    }
                    const existingAnchor = deliveryAnchorForRepo(state.runtime, task.id, approvedRepoDir);
                    if (policy.body.repo.baseBranch !== undefined || policy.body.repo.executionDir !== undefined) {
                        const checked = await checkRegisteredWorktree({
                            targetRepoDir: approvedRepoDir,
                            worktreeDir: executionDirectory ?? canonicalRepoDir,
                            workspaceDir: chain?.workspaceDir ?? sessionCwd,
                            targetBranch: policy.body.repo.targetBranch,
                            ...(policy.body.repo.baseBranch !== undefined ? { baseBranch: policy.body.repo.baseBranch } : {}),
                            ...(policy.body.repo.executionMode !== undefined ? { executionMode: policy.body.repo.executionMode } : {}),
                            ...(policy.body.repo.worktreeName !== undefined ? { worktreeName: policy.body.repo.worktreeName } : {}),
                            ...(policy.body.repo.executionDir !== undefined ? { executionDir: policy.body.repo.executionDir } : {}),
                            signal: anchorAbort.signal,
                        });
                        if (checked.kind !== 'registered')
                            throw new Error(checked.reason);
                    }
                    const anchorFields = await prepareDeliveryWorktree({
                        chainId: task.chainId,
                        taskId: task.id,
                        repoDir: approvedRepoDir,
                        chainWorkspaceDir: chain?.workspaceDir ?? sessionCwd,
                        ...(executionBranch ? { targetBranch: executionBranch } : { targetBranch: policy.body.repo.targetBranch }),
                        executionMode,
                        storageDir: this.storageDir,
                        baseSha,
                        sourceTaskId,
                        ...(executionDirectory ? { executionDirectory } : {}),
                        ...(existingAnchor ? { existingAnchor } : {}),
                        signal: anchorAbort.signal,
                    });
                    await this.kanban.bindRuntimeDeliveryAnchor(runtimeIdentity, anchorFields, anchorAbort.signal);
                    state = await this.kanban.snapshot();
                    const boundAnchor = deliveryAnchorForRepo(state.runtime, task.id, approvedRepoDir);
                    if (!boundAnchor || boundAnchor.worktreeDir !== anchorFields.worktreeDir) {
                        throw new Error('delivery worktree anchor was not durably projected after binding');
                    }
                    const worktreeDirs = [boundAnchor.worktreeDir];
                    for (const binding of additionalBindings) {
                        const source = reworkSources?.get(binding.repoDir);
                        const additionalBaseSha = source?.commit ?? binding.baselineSha;
                        if (!additionalBaseSha)
                            throw new Error('[anchor-missing-for-repo] ' + binding.repoDir + ' has no approved baseline SHA; restore the approved policy and retry');
                        const additionalMode = binding.executionMode ?? 'checkout';
                        if (additionalMode === 'in-repo-worktree' && !binding.worktreeName) {
                            throw new Error('[anchor-missing-for-repo] ' + binding.repoDir + ' in-repo-worktree policy is missing worktreeName; restore the approved policy and retry');
                        }
                        const additionalExecutionDirectory = source?.anchor.worktreeDir ?? approvedWorktreePath(binding);
                        if (binding.baseBranch !== undefined || binding.executionDir !== undefined) {
                            const checkedAdditional = await checkRegisteredWorktree({
                                targetRepoDir: binding.repoDir,
                                worktreeDir: additionalExecutionDirectory ?? await realpath(binding.repoDir),
                                workspaceDir: chain?.workspaceDir ?? sessionCwd,
                                targetBranch: binding.targetBranch,
                                ...(binding.baseBranch !== undefined ? { baseBranch: binding.baseBranch } : {}),
                                ...(binding.executionMode !== undefined ? { executionMode: binding.executionMode } : {}),
                                ...(binding.worktreeName !== undefined ? { worktreeName: binding.worktreeName } : {}),
                                ...(binding.executionDir !== undefined ? { executionDir: binding.executionDir } : {}),
                                signal: anchorAbort.signal,
                            });
                            if (checkedAdditional.kind !== 'registered')
                                throw new Error(checkedAdditional.reason);
                        }
                        const existingAdditionalAnchor = deliveryAnchorForRepo(state.runtime, task.id, binding.repoDir);
                        const additionalAnchorFields = await prepareDeliveryWorktree({
                            chainId: task.chainId,
                            taskId: task.id,
                            repoDir: binding.repoDir,
                            chainWorkspaceDir: chain?.workspaceDir ?? sessionCwd,
                            targetBranch: source?.anchor.branch ?? binding.targetBranch,
                            executionMode: additionalMode,
                            storageDir: this.storageDir,
                            baseSha: additionalBaseSha,
                            sourceTaskId,
                            ...(additionalExecutionDirectory ? { executionDirectory: additionalExecutionDirectory } : {}),
                            ...(existingAdditionalAnchor ? { existingAnchor: existingAdditionalAnchor } : {}),
                            signal: anchorAbort.signal,
                        });
                        await this.kanban.bindRuntimeDeliveryAnchor(runtimeIdentity, additionalAnchorFields, anchorAbort.signal);
                        state = await this.kanban.snapshot();
                        const boundAdditional = deliveryAnchorForRepo(state.runtime, task.id, binding.repoDir);
                        if (!boundAdditional || boundAdditional.worktreeDir !== additionalAnchorFields.worktreeDir) {
                            throw new Error('[anchor-missing-for-repo] ' + binding.repoDir + ' delivery worktree anchor was not durably projected after binding; retry the task');
                        }
                        worktreeDirs.push(boundAdditional.worktreeDir);
                    }
                    await seedDeliveryChecklists({ state, chainId: task.chainId, worktreeDirs, signal: anchorAbort.signal });
                    // Role sessions live at the chain workspace so the Host workspace
                    // attachment and identity check have one stable cwd. Each bound
                    // worktree remains an execution fact exposed in the prompt/tools.
                    dRepo = canonicalRepoDir;
                }
                catch (error) {
                    const detail = error instanceof Error ? error.message : String(error);
                    logToDispatcherLog(this.configProvider, '[delivery-anchor] task=' + taskId + ' failed closed: ' + detail);
                    await this.stopRuntimeForError(runtimeIdentity, new Error('delivery-anchor-unavailable: ' + detail));
                    return;
                }
                finally {
                    unsubscribeAnchor();
                    clearInterval(anchorHeartbeat);
                    anchorAdmission.release();
                }
            }
            // v2 role sessions require a durable creation receipt and a matching stored header.
            // An earlier claim is not a creation receipt: spawn may have failed before or after storage acquisition.
            const sessionId = task.resumeSessionId ?? task.sessionId;
            let persistence;
            try {
                persistence = this.ctx.get('sessionPersistence');
            }
            catch {
                persistence = undefined;
            }
            // Only the receipt for the current session incarnation is authoritative.
            // Receipts of earlier incarnations stay in the log after a human rotation.
            const sessionReceipts = state.events.filter((event) => event.taskId === taskId
                && event.kind === 'task/session-created'
                && typeof event.payload['sessionId'] === 'string'
                && event.payload['sessionId'] === sessionId);
            // v2 的“会话是否已存在”只认持久化事实：有回执或存储里有该会话才算存在过。
            // claimed/attempts 只是调度痕迹，create 可能在其之前或之后失败，不能当作成立证据。
            let v2SessionExists = false;
            {
                let reason = null;
                if (sessionId !== task.sessionId || task.resumeSessionId !== null)
                    reason = 'session-identity-unknown: task session binding conflicts with v2 identity';
                else if (typeof persistence?.stat !== 'function' || typeof persistence.flush !== 'function') {
                    reason = 'session-persistence-unavailable: cannot verify or durably record the V2 session';
                }
                else if (sessionReceipts.length > 1 || (sessionReceipts.length === 1 && (sessionReceipts[0]?.payload['sessionId'] !== sessionId || sessionReceipts[0]?.chainId !== task.chainId
                    || sessionReceipts[0]?.author !== 'system'))) {
                    reason = 'session-identity-unknown: creation receipt conflicts with task session';
                }
                else {
                    try {
                        const stored = await persistence.stat(SessionId(sessionId));
                        v2SessionExists = !!stored;
                        if (sessionReceipts.length === 1) {
                            if (!stored)
                                reason = 'session-missing: creation receipt exists but stored session is absent';
                            else if (stored.header.id !== sessionId || stored.header.cwd !== sessionCwd) {
                                reason = 'session-identity-unknown: stored session header conflicts with task';
                            }
                        }
                        else if (stored) {
                            // 存储里已有该会话（上次 create 成功但回执未写入或回执丢失）：这是“确认曾经创建”，
                            // 走 resume，而不是再 create 一次。header 同样要对账：无回执时更不能盲用，
                            // 否则别处的同名会话会被当成本卡的会话继续跑。
                            if (stored.header.id !== sessionId || stored.header.cwd !== sessionCwd) {
                                reason = 'session-identity-unknown: stored session header conflicts with task';
                            }
                            else {
                                logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' stored session exists without receipt; resuming');
                            }
                        }
                    }
                    catch (error) {
                        reason = 'session-identity-unknown: persistence stat failed: ' + String(error);
                    }
                }
                if (reason) {
                    logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' stopped: ' + reason);
                    if (reason.startsWith('session-persistence-unavailable:'))
                        await stopBeforeExecution(reason);
                    else
                        await stopBeforeExecution(reason + '. Reconcile the stored session binding before continuing.', 'session-protocol', 'activity-unknown');
                    return;
                }
                logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' decision=' + (sessionReceipts.length === 1 ? 'resume' : 'create') + ' session=' + sessionId);
            }
            const hasRunHistory = sessionReceipts.length === 1 || v2SessionExists;
            let agent;
            let context = '';
            let ocrUnavailable = false;
            let runtimeContext = null;
            const runtimeUserInputs = new Map();
            // 当前候选的思考等级（候选经 LLM 目录裁剪；undefined = 模型不接受 effort，请求里不得出现该字段）。
            let activeEffort = this.configProvider.getEffective().roles?.models?.[task.assignee]?.reasoningEffort ?? 'high';
            let activeSelection;
            // setup 家族（effort waterfall → approval/sandbox 种子 → preset mountOrRecompose → installRoleTools
            // → installCleanFsTools → markRoleComposition → PT/DT 护栏 → P/W 护栏 → git 凭据注入）已整体外迁
            // runner-setup.ts（createTaskSetup 工厂）；V 与 runner 的 setup 差异是刻意行为，不互相吸收。
            const getRuntimeActivationContext = (messages) => {
                if (!runtimeContext)
                    return null;
                for (const message of messages) {
                    if (!message || typeof message !== 'object')
                        continue;
                    const item = message;
                    if (item.source?.kind === 'user' && typeof item.source.rpcId === 'string') {
                        runtimeUserInputs.set(item.source.rpcId, item.content);
                    }
                }
                return {
                    roleContextDigest: runtimeContext.roleContextDigest,
                    taskFactsDigest: createHash('sha256').update(JSON.stringify({
                        digest: runtimeContext.taskFactsDigest,
                        userInputs: [...runtimeUserInputs.entries()],
                    })).digest('hex'),
                    contractRefs: runtimeContext.contractRefs,
                    ...(runtimeContext.reviewTarget ? { reviewTarget: runtimeContext.reviewTarget } : {}),
                };
            };
            const setup = createTaskSetup({ ctx: this.ctx, kanban: this.kanban, wiki: this.wiki, configProvider: this.configProvider }, {
                task, taskId, isDExecute, dRepo, sessionCwd, getModelSelection: () => activeSelection,
                runtimeIdentity, getRuntimeActivationContext,
            });
            // 跨实例创建准入占位（见 session-admission.ts）。声明在 try 之外：
            // catch 块必须能看到它，否则创建失败时占位不会被释放。
            let admission;
            let admissionHeartbeat;
            try {
                // 跨实例创建准入：必须在 claim 之前取占位。
                // 取不到占位说明另一个实例正在为本卡创建会话 —— 本实例直接放弃，
                // 绝不能 claim/block 这张共享卡（那会改变正在合法创建实例的任务终态）。
                if (!hasRunHistory) {
                    const configured = this.configProvider.getEffective().storageDir;
                    const storageDir = (typeof configured === 'string' && configured.length > 0
                        ? configured
                        : '$DSH_HOME/storages/kanban')
                        .replace('$DSH_HOME', process.env.DSH_HOME ?? process.cwd());
                    admission = acquireCreationAdmission(storageDir, taskId);
                    if (!admission.acquired) {
                        if (admission.reason === 'busy') {
                            // 正常并发：另一个实例正在为本卡创建会话。本实例直接放弃，
                            // 绝不能 claim/block 这张共享卡（那会改变正在合法创建实例的任务终态）。
                            logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' skipped: another dispatcher instance holds the creation admission');
                            return;
                        }
                        // 环境缺陷（存储不支持硬链接 / I/O 故障）：不能伪装成并发跳过 ——
                        // 那样任务会被无限静默跳过。显式阻断并给出可执行的原因。
                        const reason = admission.reason === 'unsupported'
                            ? 'session-admission-unsupported: the storage filesystem does not support hard links, so cross-instance session creation cannot be made exclusive'
                            : 'session-admission-failed: cannot create the cross-instance session admission placeholder';
                        logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' blocked: ' + reason);
                        await stopBeforeExecution(reason);
                        return;
                    }
                    logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' admission acquired');
                    // 会话创建可能耗时数分钟（模型拉起、preset 安装、setup 副作用）；
                    // 期间必须刷新占位，否则它会被当成陈旧占位被另一实例回收 → 放行第二个创建者。
                    admissionHeartbeat = setInterval(() => admission?.heartbeat(), 60_000);
                    admissionHeartbeat.unref?.();
                    // The earlier stat may predate another instance's complete
                    // create/flush/receipt cycle. Recheck while holding admission;
                    // a stale dispatch must not create again or claim the shared task.
                    // The next dispatch resolves existing/mismatched identity normally.
                    if (await persistence.stat(SessionId(sessionId))) {
                        logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' skipped: stored session appeared before creation admission');
                        return;
                    }
                }
                // claim 后任何异常（buildContext/spawn）→ failTask（attempts+1）→ 调度器重派/看门狗熔断；
                // 不留 "running 无 agent" 悬挂。
                if (!runtimeIdentity) {
                    await this.kanban.claimTask(taskId, 'system');
                    console.error('[dsh-swarm][debug] runner claimed ' + taskId + ' attempts=' + task.attempts);
                }
                // OCR is optional: an unavailable review engine must not prevent independent DT review.
                if (task.assignee === 'dt') {
                    const dParent = (task.parents ?? [])
                        .map((parentId) => state.tasks.get(parentId))
                        .find((parent) => parent?.assignee === 'd' && parent.mode === 'execute');
                    const parentTarget = dParent ? resolveTargetRepoDir(dParent, state) : null;
                    const ocrCwd = parentTarget?.kind === 'resolved' ? parentTarget.repoDir : sessionCwd;
                    try {
                        ocrUnavailable = !(await this.probeOcrFn({ cwd: ocrCwd ?? undefined })).installed;
                    }
                    catch {
                        ocrUnavailable = true;
                    }
                    if (ocrUnavailable)
                        logToDispatcherLog(this.configProvider, '[ocr-precheck] dt task=' + taskId + ' OCR unavailable; proceeding with independent review');
                }
                // 模型候选链：primary + fallbacks，model/provider 不可用时静默切换下一候选；
                // 全部候选不可用 → block(model-unavailable) 抛给用户；非 model 错误 → failTask（原逻辑）。
                const builtCandidates = buildModelCandidates(this.configProvider.getEffective(), task.assignee, this.defaultModel);
                // 派发前预校验（LLM 目录）：不存在的 provider/model 组合、模型未声明的 reasoningEffort
                // 直接剔除，不再打进网络白烧会话（UNKNOWN_MODEL / UNSUPPORTED_REASONING_EFFORT 秒退实证形态——
                // 必须前置拦截）。
                // fail-open：llm 服务未就绪/目录探测失败 → 全放行，不阻断派发。
                // 全部候选被拒 → block(model-unavailable) 终态（与 spawn 全候选失败同语义，等人工修配置）。
                let candidates = builtCandidates;
                if (builtCandidates.length > 0) {
                    // llm 服务可能尚未接线（runner 只依赖 agents+kanban 就绪）——缺失/异常一律 fail-open。
                    let llmRuntime;
                    try {
                        llmRuntime = this.ctx.get('llm');
                    }
                    catch {
                        llmRuntime = undefined;
                    }
                    const precheck = await filterCandidatesByCatalog(llmRuntime, builtCandidates);
                    if (precheck.rejected.length > 0) {
                        const detail = precheck.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`).join('；');
                        console.error('[dsh-swarm][debug] model precheck rejected task=' + taskId + ': ' + detail);
                        logToDispatcherLog(this.configProvider, '[model-precheck] task=' + taskId + ' rejected: ' + detail);
                    }
                    if (precheck.ok.length === 0) {
                        await stopBeforeExecution('model-unavailable: 配置的模型候选与 LLM 目录不匹配 —— '
                            + precheck.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`).join('；'), 'environment-unavailable', 'model-unavailable');
                        return;
                    }
                    candidates = precheck.ok;
                }
                let chainStartIndex = 0;
                // 跨实例创建准入：宿主 create() 到首次物化之间没有跨进程保护，
                // 两个 dispatcher 实例可为同一张卡各建一次会话。本插件用 storageDir 下的
                // O_EXCL 占位文件做原子互斥：取不到占位说明另一个实例正在为本卡创建会话，
                // 本实例 fail-closed（不建第二个会话）。
                const assertCurrentRuntimeDispatch = () => {
                    if (!runtimeIdentity)
                        return;
                    const currentState = this.kanban.snapshotSync();
                    const current = currentState.runtime.currentByTarget.get(runtimeTargetKey(runtimeIdentity.target));
                    const attempt = currentState.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                    if (currentState.tasks.get(taskId)?.status !== 'ready' || current?.roundId !== runtimeIdentity.roundId
                        || current.attemptId !== runtimeIdentity.attemptId || current.interruptionId || attempt?.status !== 'reserved') {
                        throw new SupersededDispatch('runtime dispatch became stale before session creation or resume');
                    }
                    const w3Blocker = this.kanban.runtimeW3AdmissionBlocker(taskId);
                    if (w3Blocker)
                        throw new W3AcceptancePendingError('W3 admission is no longer current: ' + w3Blocker);
                };
                const bindRuntimeAgent = (candidate) => {
                    if (!runtimeIdentity)
                        return candidate;
                    if (!hasRuntimeIdentityBinding(candidate)) {
                        throw new Error('live runtime Agent has no identity-aware setup binding; refusing blind reuse');
                    }
                    // 旧 attempt 已 settled 时无需再等 Host quiescence：它已无在跑工作。
                    // 这正是 2026-11-26 P 卡的死锁点（attempt settled、session 还活着）。
                    const prior = runtimeIdentityForAgent(candidate);
                    const priorAttempt = prior
                        ? this.kanban.snapshotSync().runtime.attempts.get(runtimeAttemptKey(prior))
                        : undefined;
                    bindRuntimeIdentity(candidate, runtimeIdentity, {
                        priorAttemptTerminal: priorAttempt?.status === 'settled',
                    });
                    return candidate;
                };
                if (candidates.length === 0) {
                    assertCurrentRuntimeDispatch();
                    // 无任何候选配置：不传 agentOptions（用部署默认），单次尝试
                    agent = hasRunHistory
                        ? bindRuntimeAgent(await resumeOrReuse(this.ctx.get('agents'), task.resumeSessionId ?? task.sessionId, { setup, role: task.assignee, taskId: task.id }))
                        : bindRuntimeAgent((await this.createWithAdmission(admission, taskId, () => this.ctx.get('agents').create({
                            sessionId: SessionId(sessionId),
                            meta: { cwd: sessionCwd },
                            setup,
                        }))).agent);
                }
                else {
                    const agents = this.ctx.get('agents');
                    let spawnError = null;
                    if (candidates.length > 0) {
                        try {
                            agent = await spawnWithCandidates({
                                candidates,
                                // hasRunHistory → resumeOrReuse 直接返回 AgentLike（内部已解包 .agent）；create 返回 { agent } 需解包。
                                // 统一归一化为 AgentLike，避免二次解包（h.agent=undefined → if(!agent) 误标 failed）。
                                spawn: async (candidate) => {
                                    assertCurrentRuntimeDispatch();
                                    activeEffort = candidate.reasoningEffort;
                                    activeSelection = candidate;
                                    const spawned = hasRunHistory
                                        ? await resumeOrReuse(agents, task.resumeSessionId ?? task.sessionId, { agentOptions: candidate, setup, role: task.assignee, taskId: task.id })
                                        : (await this.createWithAdmission(admission, taskId, () => (agents.create({ sessionId: SessionId(sessionId), meta: { cwd: sessionCwd }, agentOptions: candidate, setup })))).agent;
                                    return bindRuntimeAgent(spawned);
                                },
                                // 切换成功且非首选 → 发可审计 model/fallback 评论（记录证据，不弹用户）
                                onSpawned: async (_spawned, candidateIndex, candidate) => {
                                    chainStartIndex = candidateIndex;
                                    if (candidate !== candidates[0]) {
                                        try {
                                            await this.kanban.comment(taskId, '[model-fallback] 主模型不可用，静默切换 ' + candidate.provider + '/' + candidate.model + '（reasoningEffort=' + (candidate.reasoningEffort ?? 'high') + '）', 'system');
                                        }
                                        catch { /* 证据记录失败不影响执行 */ }
                                    }
                                },
                            });
                        }
                        catch (err) {
                            spawnError = err;
                        }
                    }
                    if (!agent) {
                        // 全部候选不可用 → block(model-unavailable)（不是 failed 重试；抛给用户处理）
                        if (isModelUnavailableError(spawnError)) {
                            await stopBeforeExecution('model-unavailable: all configured candidates failed', 'environment-unavailable', 'model-unavailable');
                            return;
                        }
                        throw spawnError;
                    }
                }
                if (agent && candidates.length > 0) {
                    registerModelChain(agent, {
                        candidates,
                        index: chainStartIndex,
                        taskId,
                        comment: async (body) => { await this.kanban.comment(taskId, body, 'system'); },
                    });
                }
                if (agent && !hasRunHistory) {
                    await persistence.flush();
                    const stored = await persistence.stat(SessionId(sessionId));
                    if (!stored || stored.header.id !== sessionId || stored.header.cwd !== sessionCwd) {
                        throw new Error('session creation durability verification failed for task ' + taskId);
                    }
                    await this.kanban.recordSessionCreated(taskId, sessionId, 'system', runtimeIdentity);
                    logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' created and flushed session=' + sessionId);
                }
                // 会话已落盘并写下回执 → 占位由外层 finally 释放，后续轮次按回执走 resume。
            }
            catch (err) {
                if (err instanceof W3AcceptancePendingError || err instanceof SupersededDispatch)
                    return;
                // claim/buildContext/spawn 失败也走 failed（attempts 递增）→ 调度器重派/看门狗熔断；不再让任务永久 claimed
                const detail = err instanceof Error ? err.stack ?? String(err) : String(err);
                console.error('[dsh-swarm][debug] runner spawn error ' + taskId + ': ' + detail);
                logToDispatcherLog(this.configProvider, '[runner-spawn] task=' + taskId + ' error: ' + detail);
                if (runtimeIdentity) {
                    await this.stopRuntimeForError(runtimeIdentity, err);
                    return;
                }
                // 创建失败必须释放占位，否则下一次重派会被自己的陈旧占位挡住。
                try {
                    await this.kanban.failTask(taskId, 'runner-error: ' + String(err), 'system', { infra: true });
                }
                catch (failErr) {
                    // 防御：任务可能已被其他路径完成/归档（终态），failTask 会抛非法转换；记录并继续
                    console.error('[dsh-swarm][debug] runner spawn failTask skipped: ' + String(failErr));
                }
                return;
            }
            finally {
                // 无论从哪条路径退出（正常完成、spawn 异常、OCR 预检提前返回、模型候选耗尽提前返回），
                // 占位与心跳都必须清理 —— 否则任务会被自己的占位永久挡住。
                if (admissionHeartbeat) {
                    clearInterval(admissionHeartbeat);
                    admissionHeartbeat = undefined;
                }
                admission?.release();
            }
            if (!agent)
                return; // 防御：候选链耗尽已在上方 block(model-unavailable)/throw 处理
            // 本轮增量事件基线——agent 拿到之后、followup 之前记录。
            // 0.1.2（DSH-0.1.2-A4-03）：Session.events 已移除 → followup 前记录 seq 基线，
            // snapshotEvents(eventsBase) 即「本轮新增事件」（排除旧 incarnation 持久化事件），
            // 供 protocol_violation 时识别 comment-only 收尾（交付滞留 comments，会话10事故形态）。
            const eventsBase = Number(agent.session.seq);
            // 归组：角色会话 attach 到 cwd 对应工作区（无则询问创建；失败不阻断）
            const attachId = task.resumeSessionId ?? task.sessionId;
            await attachSessionToWorkspace(this.ctx, attachId, sessionCwd, 'task ' + task.id + ' ' + task.assignee + '/' + task.mode);
            try {
                const contextSnapshot = await this.kanban.snapshot();
                const contextTask = contextSnapshot?.tasks.get(taskId) ?? task;
                if (!contextSnapshot.tasks.has(taskId)
                    || contextTask.chainId !== task.chainId
                    || contextTask.assignee !== task.assignee
                    || contextTask.mode !== task.mode
                    || contextSnapshot.chains.get(contextTask.chainId)?.executionContractVersion !== 2) {
                    throw new ContractContextUnavailableError('execution-contract-v2 latest task snapshot unavailable or changed role identity; refusing stale or legacy prompt fallback');
                }
                const contextState = contextSnapshot;
                if (contextTask.assignee === 'dt' && contextTask.mode === 'review-impl') {
                    const inputFailure = await this.kanban.verifyReviewInputs(contextTask);
                    if (inputFailure) {
                        throw new ContractContextUnavailableError(`${inputFailure.code}: ${inputFailure.nextAction}`);
                    }
                }
                const additions = runnerContextAdditions(contextTask.assignee, Boolean(runtimeIdentity), ocrUnavailable);
                context = buildContext(this.configProvider, contextTask, contextState, hasRunHistory) + additions;
                if (runtimeIdentity) {
                    const activationState = contextSnapshot ?? await this.kanban.snapshot();
                    const activeContracts = activationState.contracts?.active.get(contextTask.chainId);
                    const contractRefs = activeContracts
                        ? [activeContracts.policyRef, ...(activeContracts.planRef ? [activeContracts.planRef] : [])]
                            .map(ref => `${ref.id}@${ref.revision}:${ref.digest}`)
                        : [];
                    const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
                    const reviewTarget = contextTask.assignee === 'pt' || contextTask.assignee === 'dt'
                        ? resolveCurrentReviewTarget(contextState, contextTask, contextTask.assignee)
                        : null;
                    if (reviewTarget && !('target' in reviewTarget)) {
                        throw new Error('runtime review target is unavailable before activation');
                    }
                    runtimeContext = {
                        roleContextDigest: digest({ role: contextTask.assignee, mode: contextTask.mode, context }),
                        taskFactsDigest: digest({
                            chain: { id: contextTask.chainId, specCardId: activationState.chains.get(contextTask.chainId)?.specCardId ?? null },
                            task: { id: contextTask.id, title: contextTask.title, body: contextTask.body, parents: contextTask.parents, assignee: contextTask.assignee, mode: contextTask.mode },
                            contractRefs, context,
                        }),
                        contractRefs,
                        ...(reviewTarget && 'target' in reviewTarget ? { reviewTarget: reviewTarget.target } : {}),
                    };
                }
                const staticFallback = await roleContractFallbackFor(agent, contextTask.assignee);
                let followupText = context;
                if (runtimeIdentity) {
                    const retained = {
                        role: contextTask.assignee,
                        taskId: contextTask.id,
                        attemptKey: runtimeAttemptKey(runtimeIdentity),
                        text: context,
                    };
                    const registered = await registerRetainedCardContext(agent, retained);
                    // The required Host snapshot carries this exact full L2, and the stream
                    // guard verifies it reaches every frozen request. Repeating the same text
                    // in the followup would deliver the current card facts twice.
                    if (registered) {
                        followupText = buildContext(this.configProvider, contextTask, contextState, hasRunHistory, 'snapshot-action');
                    }
                }
                const content = [{ type: 'text', text: followupText }];
                if (staticFallback)
                    content.push({ type: 'text', text: '## 角色固定规则（系统提示降级）\n' + staticFallback });
                // Keep the fallback durable without changing the runtime card/activation digests.
                if (runtimeIdentity)
                    bindRuntimeActivation(agent, runtimeIdentity, getRuntimeActivationContext);
                agent.followup({ role: 'user', id: randomUUID(), content, source: { kind: 'user' } });
                console.error('[dsh-swarm][debug] runner followup sent ' + taskId);
                await agent.whenIdle();
                console.error('[dsh-swarm][debug] runner whenIdle resolved ' + taskId);
                // 网关合成拒答兜底（2026-09-22）：jz 网关语义缓存（from-cache）/ 安全护栏（from-security-guard）
                // 会对首轮任务 prompt 合成 usage 全 0 的拒答，角色会话拿拒答当结论空闲退出
                // （protocol_violation 源头之一，销服一体 W2 卡会话 5 例实证）。检测到即自动
                // followup「继续未完成的任务」重试一次（限一次，防护栏连续拦截打穿重派链）；
                // 重试后再拦则照旧走终态判据（running → protocol_violation 显形）。
                // 读取容错对齐 session-events.ts 约定（snapshotEvents → events → []）；
                // seq > eventsBase 过滤本轮增量（防 resume 时历史 from-cache 标记误触发；fake/宿主
                // 变体无 seq 时 Number→NaN，比较恒 false → 检测跳过，不误伤）。
                const sessionLike = agent.session;
                const turnEvents = typeof sessionLike.snapshotEvents === 'function'
                    ? sessionLike.snapshotEvents(eventsBase)
                    : (sessionLike.events ?? []);
                const hasGuardSynthesizedReply = turnEvents.filter((e) => (Number(e?.seq) || 0) > eventsBase).some(isGuardSynthesizedReply);
                if (hasGuardSynthesizedReply && !runtimeIdentity) {
                    console.error('[dsh-swarm][debug] runner guard-synthesized reply detected (from-cache/from-security-guard) ' + taskId + ' — auto followup retry once');
                    agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: '继续未完成的任务：上一条回复是网关安全护栏/语义缓存误拦的合成拒答，并非你的真实结论。请忽略它，从中断处继续执行任务，直至按协议收敛终态（kanban_complete 或 kanban_block）。' }], source: { kind: 'user' } });
                    console.error('[dsh-swarm][debug] runner guard-retry followup sent ' + taskId);
                    await agent.whenIdle();
                    console.error('[dsh-swarm][debug] runner guard-retry whenIdle resolved ' + taskId);
                }
                const finalEvents = typeof sessionLike.snapshotEvents === 'function'
                    ? sessionLike.snapshotEvents(eventsBase) : (sessionLike.events ?? []);
                const runtimeTurnInfo = lastTurnEnd(finalEvents, eventsBase);
                const turns = finalEvents.filter(e => eventType(e) === 'turn/end').length;
                const bytes = content.reduce((total, block) => total + Buffer.byteLength(block.text, 'utf8'), 0);
                if (turns > 5 || bytes > 30_000) {
                    logToDispatcherLog(this.configProvider, `[context-bloat] task=${taskId} role=${task.assignee} turns=${turns} bytes=${bytes}`);
                }
                // A cache total is complete only when every counted model call reports that field.
                const turnUsage = sumTurnUsage(finalEvents, eventsBase);
                logToDispatcherLog(this.configProvider, `[prompt-usage] task=${taskId} role=${task.assignee} round=${hasRunHistory ? 'followup' : 'first'}`
                    + ` promptChars=${content.reduce((total, block) => total + block.text.length, 0)} promptBytes=${bytes} turns=${turns}`
                    + ` calls=${turnUsage.calls} input=${turnUsage.input} cached=${turnUsage.cacheReadSamples ? turnUsage.cached : 'unknown'}`
                    + ` cacheWrite=${turnUsage.cacheWriteSamples ? turnUsage.cacheWrite : 'unknown'} out=${turnUsage.out}`
                    + ` cacheReadSamples=${turnUsage.cacheReadSamples} cacheWriteSamples=${turnUsage.cacheWriteSamples}`);
                // 终态判据（session 10 事故修复）：whenIdle resolve 后一次 snapshot，只看任务真实状态——
                // 不再扫 session.events 全历史工具名（旧 incarnation 的 kanban_* 事件会污染判据，
                // 「历史上调过工具名」≠「本轮成功提交」，骗过检查后卡永驻 running）。
                // 确定态（done/archived/blocked/failed，TaskStatus 全集见 src/domain/types.ts）→ 防御日志 skip：
                // blocked 上再 block 抛非法转换；failed 交调度器重派，不做 violation block。
                // 非确定态（running/ready/todo/triage）→ protocol_violation 流程（证据链保留）。
                const fresh = await this.kanban.snapshot();
                const cur = fresh.tasks.get(taskId);
                if (runtimeIdentity) {
                    const attempt = fresh.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                    const evidenceRefs = finalEvents.flatMap(event => typeof event.seq === 'number'
                        ? [`session:${runtimeIdentity.sessionId}:seq:${event.seq}`] : []);
                    if (cur && ['done', 'archived', 'blocked', 'failed'].includes(cur.status)) {
                        if (attempt && (attempt.status === 'reserved' || attempt.status === 'active')) {
                            await this.kanban.settleRuntimeAttempt(runtimeIdentity, cur.status === 'done' ? 'success' : cur.status === 'blocked' ? 'failure' : 'unknown', evidenceRefs, cur.status === 'blocked' ? { code: 'task-blocked' } : null);
                        }
                        return;
                    }
                    if (attempt && (attempt.status === 'reserved' || attempt.status === 'active')) {
                        const background = await this.liveBackgroundActivity(agent, runtimeIdentity.sessionId);
                        if (background !== 'none') {
                            logToDispatcherLog(this.configProvider, `[runtime-background] task=${taskId} status=${background}; keep attempt active while owned background work remains`);
                            return;
                        }
                    }
                    if (runtimeTurnInfo?.kind === 'error') {
                        if (attempt?.status === 'active' && runtimeTurnInfo.turn === attempt.turn
                            && ['TRANSPORT', 'TIMEOUT', 'SERVER', 'RATE_LIMIT'].includes(runtimeTurnInfo.code ?? '')
                            && turns === 1) {
                            await this.kanban.settleRuntimeAttempt(runtimeIdentity, 'failure', evidenceRefs, {
                                code: 'transient-model-turn', category: 'environment-unavailable',
                                detail: `${runtimeTurnInfo.code}: ${runtimeTurnInfo.message ?? 'model request failed'}`.slice(0, 2000),
                            });
                            return;
                        }
                        await this.stopRuntimeForError(runtimeIdentity, new Error((runtimeTurnInfo.code ?? 'UNKNOWN') + ': ' + (runtimeTurnInfo.message ?? 'turn error')), evidenceRefs);
                        return;
                    }
                    if (attempt?.status === 'active' && runtimeTurnInfo?.kind === 'completed') {
                        const reminders = Math.max(0, Math.min(fresh.runtime.adoptedChains.get(task.chainId)?.closeoutReminders ?? 0, 3));
                        for (let index = 0; index < reminders; index++) {
                            logToDispatcherLog(this.configProvider, `[closeout-reminder] task=${taskId} attempt=${attempt.identity.attemptId} index=${index + 1}/${reminders}`);
                            agent.followup({
                                role: 'user',
                                id: randomUUID(),
                                content: [{
                                        type: 'text',
                                        text: '你已结束本轮但尚未调用 kanban_complete 或 kanban_block。请立即按当前卡事实调用 kanban_complete 提交交付，或调用 kanban_block 说明真实阻塞；不要只输出文本。',
                                    }],
                                source: { kind: 'user' },
                            });
                            await agent.whenIdle();
                            const afterReminder = await this.kanban.snapshot();
                            const afterTask = afterReminder.tasks.get(taskId);
                            if (afterTask && ['done', 'archived', 'blocked', 'failed'].includes(afterTask.status)) {
                                const afterAttempt = afterReminder.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                                if (afterAttempt && (afterAttempt.status === 'reserved' || afterAttempt.status === 'active')) {
                                    await this.kanban.settleRuntimeAttempt(runtimeIdentity, afterTask.status === 'done' ? 'success' : afterTask.status === 'blocked' ? 'failure' : 'unknown', evidenceRefs, afterTask.status === 'blocked' ? { code: 'task-blocked' } : null);
                                }
                                return;
                            }
                            const afterAttempt = afterReminder.runtime.attempts.get(runtimeAttemptKey(runtimeIdentity));
                            if (!afterAttempt || afterAttempt.status !== 'active')
                                return;
                        }
                    }
                    if (attempt && (attempt.status === 'reserved' || attempt.status === 'active')) {
                        const isReserved = attempt.status === 'reserved';
                        await this.kanban.interruptRuntime(runtimeIdentity, {
                            id: randomUUID(),
                            identity: runtimeIdentity,
                            target: runtimeIdentity.target,
                            code: isReserved ? 'activity-unknown' : runtimeTurnInfo?.cancellationSource === 'user' ? 'user-cancelled' : 'closeout-missing',
                            category: isReserved ? 'session-protocol' : 'session-protocol',
                            source: 'host',
                            confidence: isReserved || !runtimeTurnInfo ? 'unknown' : 'verified',
                            detail: isReserved
                                ? 'Host returned idle without an admitted pre-step; no model execution is recorded.'
                                : runtimeTurnInfo?.cancellationSource === 'user'
                                    ? 'The user stopped the active session before task completion.'
                                    : 'The admitted session returned idle without a task completion or formal blocker.',
                            evidenceRefs,
                        });
                    }
                    return;
                }
                const settled = !!cur &&
                    (cur.status === 'done' || cur.status === 'archived' || cur.status === 'blocked' || cur.status === 'failed');
                if (settled) {
                    console.error('[dsh-swarm][debug] runner skip block ' + taskId + ' status=' + (cur ? cur.status : 'gone'));
                }
                else {
                    // 环境中止识别：读本轮最后一轮 turn/end（拒答重试会产生第二轮，取 seq 最大者）。
                    // whenIdle resolve 只说明会话空闲，不区分「正常收敛」与「模型/网关错误秒退」——
                    // 后者按原判据会误记 protocol_violation（UNKNOWN_MODEL 误判实证：claim→block 1.3s、
                    // 0 次模型调用、0 token）。turn 以 error 结束 → 按 classifyTurnError 分流
                    // （config → block(model-unavailable) 终态；transient → failTask(infra) 靠 tick 重派；
                    // unknown → failTask 计预算有界重试），一律不写 protocol_violation、不烧 PV 预算。
                    // 只有 turn 正常 completed（或无 turn 事件的测试桩/宿主变体兜底）才进入下方协议违规
                    // 判据——PV 从此只剩真实语义：模型正常收敛但未调 terminal 工具（comment-only 等）。
                    const finalTurnEvents = typeof sessionLike.snapshotEvents === 'function'
                        ? sessionLike.snapshotEvents(eventsBase)
                        : (sessionLike.events ?? []);
                    const turnInfo = lastTurnEnd(finalTurnEvents, eventsBase);
                    if (turnInfo?.kind === 'error') {
                        const cls = classifyTurnError(turnInfo.code, turnInfo.message ?? '');
                        const detail = (turnInfo.code ?? 'UNKNOWN') + ': ' + (turnInfo.message ?? 'unknown turn error');
                        console.error('[dsh-swarm][debug] turn abort(' + cls + ') ' + taskId + ': ' + detail);
                        logToDispatcherLog(this.configProvider, '[turn-abort] task=' + taskId + ' ' + cls
                            + (cls === 'config' ? ' → blocked model-unavailable: ' : ' → failed(infra=' + (cls === 'transient') + '): ') + detail);
                        if (cls === 'config') {
                            await stopBeforeExecution('model-unavailable: turn aborted (' + detail + ')。'
                                + describeConfigError(turnInfo.code, turnInfo.message ?? ''), 'environment-unavailable', 'model-unavailable');
                        }
                        else {
                            await this.kanban.failTask(taskId, 'turn-abort: ' + detail, 'system', { infra: cls === 'transient' });
                        }
                    }
                    else {
                        // 协议违规护栏：连续 protocol_violation 阻塞 ≥ maxProtocolViolations（默认 2）后，
                        // 下一次违规直接 gave_up（不再恢复，走 [blocked-final] 证据链抛给主 agent）。任意角色（含 pt/dt）统一。
                        const maxPV = this.configProvider.getEffective().dispatcher?.maxProtocolViolations ?? 2;
                        const priorViolations = fresh.events.filter((e) => e.taskId === taskId && ((e.kind === 'task/blocked' && String(e.payload['reason'] ?? '').startsWith('protocol_violation'))
                            || (e.kind === 'runtime/interrupted' && String(e.payload['detail'] ?? '').startsWith('protocol_violation')))).length;
                        const finalBlock = priorViolations >= maxPV;
                        const reason = finalBlock
                            ? 'gave_up: protocol_violation after ' + maxPV + ' review cycles without complete/block'
                            : 'protocol_violation: idle without complete/block';
                        if (finalBlock) {
                            await this.kanban.blockTask(taskId, reason, 'system', {
                                fact: signedFailureFact('real-quality-failure', 'protocol-violation-exhausted', reason, 'Review the repeated closeout protocol failures and decide whether to resume or rework this card.'),
                            });
                        }
                        else {
                            await stopBeforeExecution(reason, 'session-protocol', 'closeout-missing');
                        }
                        // comment-only 收尾显形——放 block 之后（保证 block 一定先发生，
                        // 告警只追加在已阻塞卡上，不影响终态判据与 [blocked-final] 证据链快照）。
                        // 本轮增量事件命中 kanban_comment（经 toolName 兼容读取落盘/live 两形态）且未成功提交
                        // （能走到这里即终态判据已确认非确定态）→ 交付内容很可能滞留 comments，显形告警。
                        const commentOnly = agent.session.snapshotEvents(eventsBase).some((e) => toolName(e) === 'kanban_comment');
                        if (commentOnly) {
                            await this.kanban.comment(taskId, '[comment-only-closeout] 本轮仅用 kanban_comment 交付（无 complete/block）。交付内容可能滞留 comments（如角色工具缺失/会话被错误复用）；请人工核对 comments 与产物后解除阻塞重派。', 'system');
                        }
                        if (finalBlock) {
                            // [blocked-final] 证据链：block 时间线 + 复核/评论时间线 + 最终 reason（system 确定性写入）
                            const evs = fresh.events.filter((e) => e.taskId === taskId);
                            const blockTimeline = evs
                                .filter((e) => e.kind === 'task/blocked')
                                .map((e) => `  - seq=${e.seq} at=${e.at} author=${e.author} reason=${String(e.payload['reason'] ?? '')}`)
                                .join('\n');
                            const reviewTimeline = evs
                                .filter((e) => e.kind === 'task/commented')
                                .map((e) => `  - seq=${e.seq} at=${e.at} author=${e.author}: ${String(e.payload['body'] ?? '')}`)
                                .join('\n');
                            await this.kanban.comment(taskId, [
                                '[blocked-final] 协议违规超护栏，任务不再自动恢复（人工解除后仍按 gave_up 终态处理）。',
                                '## block 时间线',
                                blockTimeline,
                                '## 复核/评论时间线',
                                reviewTimeline || '  - (无复核评论)',
                                '最终原因: ' + reason,
                            ].join('\n'), 'system');
                        }
                    }
                }
            }
            catch (err) {
                console.error('[dsh-swarm][debug] runner error ' + taskId + ': ' + String(err));
                if (err instanceof ContractContextUnavailableError && runtimeIdentity) {
                    // A V2 contract view that cannot be assembled is a plugin/runtime
                    // refusal, not a requirement-side obstacle. Persist an interruption
                    // on the same card so the main user can continue the original task
                    // after the persisted chain facts are repaired; never fall back to
                    // the legacy prompt or enter the closed blocked-disposition path.
                    const detail = err.message;
                    await this.kanban.comment(taskId, [
                        '[contract-context-unavailable] V2 角色合同无法构建，已停止本次派发：' + detail,
                        '这是插件/运行时侧中断，不是需求侧阻塞；修复后在本卡会话输入 /resume（可附描述）继续。',
                    ].join('\n'), 'system');
                    await this.kanban.interruptRuntime(runtimeIdentity, {
                        id: randomUUID(), identity: runtimeIdentity, target: runtimeIdentity.target,
                        code: 'runtime-unavailable', category: 'runtime-assembly',
                        source: 'gate', confidence: 'verified',
                        detail: 'contract-context-unavailable: ' + detail, evidenceRefs: [],
                    });
                    return;
                }
                if (runtimeIdentity) {
                    await this.stopRuntimeForError(runtimeIdentity, err);
                    return;
                }
                if (state.runtime.adoptedChains.has(task.chainId)) {
                    // A V2 card never returns to the legacy `failed` main state. A run
                    // that cannot assemble its contract is a runtime interruption: the
                    // card keeps its work and is continued from the conversation, not
                    // written as a requirement-side block.
                    const detail = err instanceof Error ? err.message : String(err);
                    await this.kanban.comment(taskId, [
                        '[contract-context-unavailable] V2 角色合同无法构建，已停止本次派发：' + detail,
                        '这是插件/运行时侧中断，不是需求侧阻塞；修复后在本卡会话输入 /resume（可附描述）继续。',
                    ].join('\n'), 'system');
                    await this.kanban.interruptRuntime(null, {
                        id: randomUUID(), identity: null,
                        target: { kind: 'task', chainId: task.chainId, taskId },
                        code: 'runtime-unavailable', category: 'runtime-assembly',
                        source: 'gate', confidence: 'verified',
                        detail: 'contract-context-unavailable: ' + detail, evidenceRefs: [],
                    });
                    return;
                }
                // 失败语义（统一）：发 failed 事件（attempts 递增），由调度器重派或看门狗熔断；不直接 block。
                // 防御：任务可能已被完成/归档（终态），failTask 会抛非法转换（done --task/failed-->）
                try {
                    await this.kanban.failTask(taskId, 'runner-error: ' + String(err), 'system', { infra: isInfraError(err) });
                }
                catch (failErr) {
                    console.error('[dsh-swarm][debug] runner failTask skipped: ' + String(failErr));
                }
            }
        }
        finally {
            if (task.assignee === 'dt')
                unregisterDtTaskChain(task.id);
        }
    }
    async liveBackgroundActivity(agent, sessionId) {
        try {
            const jobs = this.ctx.get('jobs');
            if (jobs && typeof jobs.list === 'function') {
                const owned = jobs.list(sessionId);
                if (!Array.isArray(owned))
                    return 'unknown';
                if (owned.some(job => job?.status === 'running' || job?.status === 'stopping'))
                    return 'active';
            }
        }
        catch {
            return 'unknown';
        }
        try {
            const terminals = this.ctx.get('terminals');
            if (terminals) {
                if (typeof terminals.hasOwnerActivity === 'function' && terminals.hasOwnerActivity(agent))
                    return 'active';
                if (typeof terminals.list === 'function' && terminals.list(agent).length > 0)
                    return 'active';
            }
        }
        catch {
            return 'unknown';
        }
        try {
            const subagents = this.ctx.get('subagents');
            if (subagents && typeof subagents.listDescendants === 'function') {
                const descendants = await subagents.listDescendants(sessionId);
                if (!Array.isArray(descendants))
                    return 'unknown';
                if (descendants.some(entry => entry?.kind === 'child' && entry.activity === 'running'))
                    return 'active';
                if (descendants.some(entry => entry?.kind === 'diagnostic'))
                    return 'unknown';
            }
        }
        catch (error) {
            if (!(typeof error === 'object' && error !== null && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND')) {
                return 'unknown';
            }
        }
        return 'none';
    }
    async stopRuntimeForError(identity, error, evidenceRefs = []) {
        const detail = error instanceof Error ? error.message : String(error);
        const state = await this.kanban.snapshot();
        const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
        const task = identity.target.kind === 'task' ? state.tasks.get(identity.target.taskId) : undefined;
        if (!attempt || attempt.status === 'settled')
            return;
        if (task && ['done', 'archived', 'blocked', 'failed'].includes(task.status)) {
            await this.kanban.settleRuntimeAttempt(identity, task.status === 'done' ? 'success' : task.status === 'blocked' ? 'failure' : 'unknown', evidenceRefs, task.status === 'blocked'
                ? { code: 'task-blocked', category: 'unknown', detail: 'Task was blocked before the runtime attempt settled.' }
                : null);
            return;
        }
        if (task && classifyTurnError(null, detail) === 'config') {
            await this.kanban.interruptRuntime(identity, {
                id: randomUUID(), identity, target: identity.target, code: 'model-unavailable',
                category: 'environment-unavailable', source: 'host', confidence: 'verified',
                detail: 'model-unavailable: ' + detail + '。' + describeConfigError(null, detail), evidenceRefs,
            });
            return;
        }
        const infrastructure = classifyTurnError(null, detail) === 'transient';
        // A delivery anchor failure is a host storage/filesystem condition (worktree
        // preparation, admission, durable binding), not a runtime assembly defect.
        // It must reach the environment-unavailable recovery classification so the
        // interrupted card continues through the recovery path instead of waiting
        // on an assembly diagnosis.
        const environmentUnavailable = infrastructure || detail.startsWith('delivery-anchor-');
        const interruption = {
            id: randomUUID(),
            identity,
            target: identity.target,
            code: infrastructure ? 'runtime-unavailable' : 'unknown',
            category: environmentUnavailable ? 'environment-unavailable' : 'runtime-assembly',
            source: 'host',
            confidence: 'verified',
            detail: detail.slice(0, 2000),
            evidenceRefs,
        };
        await this.kanban.interruptRuntime(identity, interruption);
    }
    /**
     * 在真正创建会话前复核跨实例准入。
     *
     * 陈旧回收只把**占位路径**易主，无法通知旧持有者（它手里的准入对象仍然「有效」）。
     * 若不复核，旧持有者会与接管者同时为同一张卡创建会话 —— 正是本机制最初要防的事故形态。
     * 复核失败即放弃创建（fail-closed），不建第二个会话。
     */
    async createWithAdmission(admission, taskId, create) {
        if (admission && !admission.verify()) {
            logToDispatcherLog(this.configProvider, '[session-start] task=' + taskId + ' skipped: the creation admission was reclaimed by another instance');
            throw new SessionAdmissionLostError();
        }
        return create();
    }
    /** D(execute) 目标仓库在会话工作空间外时，跑 D 前询问用户是否允许。
     *  经 ctx.userQuestions（GUI 弹窗）单次询问；无询问通道或拒绝 → 返回 false（由调用方 claim+block 等待人工放行）。 */
    async requestRepoPermission(repo, sessionCwd) {
        const uq = this.ctx.get?.('userQuestions');
        if (!uq?.ask)
            return false;
        try {
            // 超时护栏：用户长时间不答（无 UI 应答者）不得卡死调度器 tick → 超时按未授权处理（claim+block 等人工放行）
            const ans = await Promise.race([
                uq.ask({
                    questions: [{
                            id: 'd-repo-permission',
                            header: 'D 执行授权',
                            question: 'D（唯一执行者）需要在会话工作空间外的目标仓库 ' + repo + ' 执行 git 写操作（worktree/commit/push）。是否允许？',
                            detail: '会话工作空间：' + sessionCwd + '。允许后 D 以 full-access 执行且本次不再逐次询问；不允许则阻塞 D 任务等待你在 GUI 放行。',
                            options: [
                                { label: '允许', description: '授权 D 在该仓库执行（本次任务内不再询问）' },
                                { label: '不允许', description: '阻塞 D 任务，等待人工处理' },
                            ],
                        }],
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('repo-permission-ask timeout')), 120_000)),
            ]);
            return ans.answers?.[0]?.selected?.[0] === '允许';
        }
        catch {
            return false; // 询问失败（无 UI/超时）→ 视为未授权，走 block 等人工放行
        }
    }
}
