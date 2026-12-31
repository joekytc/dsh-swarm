import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { EventWaker } from './event-waker.js';
import { VOrchestrator } from './v-orchestrator.js';
import { AgentRunner } from './agent-runner.js';
import { Watchdog } from './watchdog.js';
import { ChainAuditor } from './chain-auditor.js';
import { activeSessionPresetOf, sessionPresetOf } from './session-preset.js';
import { mergeDAfterReview, reconcilePendingMerges } from './merge-gate.js';
import { buildWorktreeIdleVerifier } from './merge-activity.js';
import { redactGitError } from './merge-git.js';
import { closeoutAuditProof, verifyCloseoutAuditRecovery } from './merge-proof.js';
import { logToFile } from './dispatcher-log.js';
import { reconcileOrchestrations, startupRewakeExecutingChains } from './reconcile.js';
import { deliverVerificationResult, verificationDeliveryDue } from './verification-delivery.js';
import { buildPlanningChildGuard, buildSubagentTreeGuard, buildSwarmSessionGuard, buildStandaloneDtGuard, buildStandalonePtGuard, buildStandaloneWGuard, buildCompletedRoleSessionGuard, registerStandaloneReviewerTools } from '../roles/toolsets.js';
import { syncKbLinks } from '../wiki/kb-linkage.js';
import { reconcileChainPublications } from '../services/contract-publication.js';
import { inventoryUnavailable, runtimeControlFor } from '../services/runtime-control.js';
import { registerRoleResumeCommands } from './role-resume-command.js';
import { resolveContract } from '../domain/contract-policy.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { Dispatcher } from './dispatcher.js';
import { assertRoleRuntimeContextActive, assertNoPendingRoleRuntimeCleanup, ensureRoleRuntimeLifecycle, registerRoleRuntimeCleanup, retryPendingRoleRuntimeCleanup, setRoleRuntimeInstallation } from '../roles/runtime-lifecycle.js';
/** 读取部署默认模型（settings 的 agent-default-model 优先，其次 dsh-agent-default-model），角色未单独配置时回退使用。 */
export function resolveDefaultModel(ctx) {
    try {
        const settings = ctx.get('settings');
        const m = settings?.get('agent-default-model');
        if (m?.provider && m?.model) {
            return m.reasoningEffort
                ? { provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort }
                : { provider: m.provider, model: m.model };
        }
    }
    catch {
        // settings 不可用则继续尝试 agentDefaultModel
    }
    try {
        const svc = ctx.get('agentDefaultModel');
        const sel = svc?.currentSelection();
        return sel?.provider && sel?.model ? sel : undefined;
    }
    catch {
        return undefined;
    }
}
const BASH_RESULT_LIMIT_BYTES = 8 * 1024;
const BASH_PREVIEW_LINES = 20;
/** bash/pwsh 输出超限时全文落盘，模型只收到首尾行与文件路径；仅按工具名白名单对 shell 工具生效。 */
function offloadOversizedBash(name, decision) {
    if ((name !== 'bash' && name !== 'pwsh') || decision.kind !== 'accept' || !decision.content)
        return decision;
    const text = decision.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= BASH_RESULT_LIMIT_BYTES)
        return decision;
    const dir = join(tmpdir(), 'dsh-swarm-bash-results');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${Date.now()}-${randomUUID()}.log`);
    writeFileSync(file, text, 'utf8');
    const lines = text.split('\n');
    const preview = [
        `[bash output ${bytes} bytes; full log: ${file}]`,
        ...lines.slice(0, BASH_PREVIEW_LINES),
        '…',
        ...lines.slice(-BASH_PREVIEW_LINES),
    ].join('\n');
    return { kind: 'accept', content: [{ type: 'text', text: preview }] };
}
/** 注册 bash 大输出落盘策略（宿主 bash 工具，按 exec.name 限定）。 */
export function registerBashResultOffload(ctx) {
    const unregister = ctx.on('tools/post-execute', async (exec, _result, next) => offloadOversizedBash(exec.name, await next()));
    let active = true;
    return () => {
        if (!active)
            return;
        unregister();
        active = false;
    };
}
/** Log wake failures and always settle; strict callers also receive wake failures. */
export function makeWakeImpl(wakeV, logFile, onSettled, options) {
    return async (chainId) => {
        try {
            await wakeV(chainId);
        }
        catch (err) {
            console.error('[dsh-swarm][debug] wakeV error chain=' + chainId + ': ' + String(err));
            logToFile(logFile, '[wakeV] error chain=' + chainId + ': ' + String(err));
            if (options?.strict)
                throw err;
        }
        finally {
            onSettled();
        }
    };
}
/** 构造调度层全部组件（纯构造、零副作用装配）：构造语句按原 startDispatcherInner 相对顺序
 *  （kanban → wiki → defaultModel → orchestrations/saveOrchs → vOrch → auditor → waker →
 *  runner → watchdog → dispatcher）。 */
export function buildDispatcherRuntime(ctx, configProvider, storageDir, logFile, provider, agents) {
    const config = configProvider.getEffective();
    const kanban = provider.service;
    // 双模式：local 走 LocalWikiClient（互链读写落本地库），remote 用配置的 WikiVaultClient（同款分支）。
    // 消费方（AgentRunner/VOrchestrator）字段仍标 WikiVaultClient——local 为 LocalWikiClient（read/write/search 同面），同款断言。
    const wiki = (configProvider.mode === 'local'
        ? new LocalWikiClient(ensureLocalKbRoot())
        : new WikiVaultClient(() => configProvider.getEffective().wikiVault));
    const defaultModel = resolveDefaultModel(ctx);
    console.info('[dsh-swarm] role default model = ' + (defaultModel ? defaultModel.provider + '/' + defaultModel.model : 'none'));
    const orchFile = join(storageDir, 'orchestration.json');
    const orchestrations = new Map();
    try {
        const raw = JSON.parse(readFileSync(orchFile, 'utf8'));
        for (const [k, v] of raw)
            orchestrations.set(k, v);
    }
    catch { /* 首次启动无文件 */ }
    const saveOrchsStrict = () => {
        writeFileSync(orchFile, JSON.stringify([...orchestrations.entries()], null, 2));
    };
    const saveOrchs = () => {
        try {
            saveOrchsStrict();
        }
        catch { /* preserve historical best-effort persistence */ }
    };
    const vOrch = new VOrchestrator(ctx, kanban, agents, configProvider, orchestrations, wiki, defaultModel);
    // W3 执行收尾核对——合入请求前核对主会话是否越权写工作区产物；
    // 发现越权 → chain/audit-warning，最终汇报仍需 chain/completed 后生成。
    const auditor = new ChainAuditor({
        kanban,
        workspacesRoot: join(storageDir, 'workspaces'),
        verifyPublication: async (state, taskId) => {
            const readPage = (pagePath) => wiki.read(pagePath);
            return await provider.verifyCompletedW3Publication(state, taskId, readPage)
                || await verifyCloseoutAuditRecovery(state, taskId, readPage, (ref) => provider.readCloseoutReviewArtifact(ref));
        },
        listLiveAgents: () => (ctx.get('agents')?.list?.() ?? []),
        // preset 判定统一走 session-preset.ts（引擎真相优先）：只读 header 会把
        // 「蜂群模式」标签会话（header=宿主默认 ptc）误判成主会话越权。
        readPreset: (agent) => sessionPresetOf(ctx, agent),
    });
    const waker = new EventWaker(ctx, config);
    vOrch.onOrchChange = saveOrchs;
    const wakeBestEffort = makeWakeImpl(vOrch.wakeV.bind(vOrch), logFile, saveOrchs);
    const wakeAcceptance = makeWakeImpl(vOrch.wakeV.bind(vOrch), logFile, saveOrchsStrict, { strict: true });
    waker.setWakeImpl((chainId, acceptance) => acceptance ? wakeAcceptance(chainId) : wakeBestEffort(chainId));
    const runner = new AgentRunner(ctx, kanban, configProvider, wiki, defaultModel, { storageDir });
    const watchdog = new Watchdog(kanban, config.dispatcher, agents, logFile);
    const dispatcher = new Dispatcher({
        kanban,
        runner,
        waker,
        watchdog,
        maxRetries: config.dispatcher.maxRetries,
        stateFile: join(dirname(orchFile), 'dispatcher-state.json'), // 与事件日志同目录
        logFile,
        agents, // 启动 reconcile 热重载豁免判据（宿主 agents 注册表）
        stallProbe: vOrch, // 防线①：链级停滞探针（orchestrationOf/isWakeInFlight/wake）
        autoRecover: async ({ taskId, chainId, interruptionId }) => {
            const hostAgents = ctx.get('agents');
            const jobs = ctx.get('jobs');
            const subagents = ctx.get('subagents');
            const terminals = ctx.get('terminals');
            if (!hostAgents || !jobs || !subagents) {
                const missing = [
                    !hostAgents ? 'agents' : null, !jobs ? 'jobs' : null, !subagents ? 'subagents' : null,
                ].filter((name) => name !== null);
                logToFile(logFile, `[auto-recovery] task=${taskId} skipped: host quiescence inventory unavailable (${missing.join(', ')})`);
                try {
                    const state = kanban.snapshotSync();
                    const marker = '[host-inventory-unavailable]';
                    if (!state.events.some(event => event.taskId === taskId && event.kind === 'task/commented'
                        && typeof event.payload['body'] === 'string' && event.payload['body'].startsWith(marker))) {
                        await kanban.comment(taskId, `${marker} Missing host services: ${missing.join(', ')}. `
                            + 'Automatic recovery is paused pending host reconciliation; no task was re-dispatched.', 'system');
                    }
                }
                catch { /* the dispatcher log remains the audit fallback */ }
                return 'not-attempted';
            }
            const control = runtimeControlFor(kanban);
            const state = kanban.snapshotSync();
            const task = state.tasks.get(taskId);
            const target = { kind: 'task', chainId, taskId };
            const current = state.runtime.currentByTarget.get(JSON.stringify(['task', chainId, taskId]));
            const interruption = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : undefined;
            if (task && interruption?.code === 'activity-unknown'
                && interruption.category === 'session-protocol'
                && interruption.detail.startsWith('session-missing:')) {
                const sessionPersistence = ctx.get('sessionPersistence');
                if (task.status !== 'interrupted' || !interruption.identity
                    || interruption.identity.sessionId !== task.sessionId) {
                    logToFile(logFile, `[auto-recovery] task=${taskId} interruption=${interruptionId} session-missing does not belong to the current session incarnation`);
                    return 'declined';
                }
                if (!sessionPersistence || typeof sessionPersistence.stat !== 'function') {
                    logToFile(logFile, `[auto-recovery] task=${taskId} interruption=${interruptionId} session-missing but session storage is unavailable`);
                    return 'not-attempted';
                }
                const rotated = await control.rotateSessionFromAutoRecovery({
                    requestId: `auto:${interruptionId}`,
                    taskId,
                    reason: `auto-recovery: session-missing ${interruption.detail.slice(0, 160)}`,
                }, { agents: hostAgents, jobs, subagents, ...(terminals ? { terminals } : {}) }, sessionPersistence);
                if (rotated.ok)
                    return;
                logToFile(logFile, `[auto-recovery] task=${taskId} interruption=${interruptionId} rotation declined: ${rotated.code} ${rotated.detail}`);
                if (rotated.code !== 'session-recoverable') {
                    return rotated.code === 'activity-unknown' ? 'not-attempted' : 'declined';
                }
            }
            const result = await control.continueFromBoard({
                requestId: `auto:${interruptionId}`,
                target,
                expectedInterruptionId: interruptionId,
            }, { agents: hostAgents, jobs, subagents, ...(terminals ? { terminals } : {}) });
            if (!result.ok) {
                logToFile(logFile, `[auto-recovery] task=${taskId} interruption=${interruptionId} code=${result.code} detail=${result.detail}`);
                return result === inventoryUnavailable ? 'not-attempted' : 'declined';
            }
        },
        deliverVerification: async ({ taskId, chainId }) => {
            const snapshot = await kanban.snapshot();
            const task = snapshot.tasks.get(taskId);
            if (!task)
                return;
            const delivery = verificationDeliveryDue(snapshot, task);
            if (!delivery)
                return;
            await deliverVerificationResult({
                kanban, agents: ctx.get('agents'), delivery,
                log: message => logToFile(logFile, message),
            });
        },
    });
    return {
        kanban, wiki, defaultModel, orchestrations, saveOrchs,
        vOrch, auditor, runner, watchdog, dispatcher, waker, logFile, storageDir,
    };
}
const roleGuardsRegistered = new WeakMap();
const pendingRoleGuardDisposers = new WeakMap();
function disposeRoleGuards(disposers) {
    let failed = false;
    let error;
    for (let index = disposers.length - 1; index >= 0; index--) {
        try {
            disposers[index]();
            disposers.splice(index, 1);
        }
        catch (caught) {
            if (!failed) {
                failed = true;
                error = caught;
            }
        }
    }
    return { failed, error };
}
function retainPendingRoleGuardDisposers(root, disposers) {
    if (disposers.length === 0)
        return;
    const pending = pendingRoleGuardDisposers.get(root);
    if (!pending) {
        pendingRoleGuardDisposers.set(root, disposers);
    }
    else if (pending !== disposers) {
        pending.push(...disposers.splice(0));
    }
}
function retryPendingRoleGuardDisposers(root) {
    const pending = pendingRoleGuardDisposers.get(root);
    if (!pending)
        return;
    const cleanup = disposeRoleGuards(pending);
    if (cleanup.failed) {
        throw new Error('global role guard cleanup pending; presets cannot be installed on this root: ' + String(cleanup.error));
    }
    if (pending.length === 0)
        pendingRoleGuardDisposers.delete(root);
}
function disposeRolePresetResources(disposers) {
    let failed = false;
    let error;
    for (let index = disposers.length - 1; index >= 0; index--) {
        try {
            disposers[index]();
            disposers.splice(index, 1);
        }
        catch (caught) {
            if (!failed) {
                failed = true;
                error = caught;
            }
        }
    }
    return { failed, error };
}
/** 注册 standalone/child role 全局执行护栏；成功前不得安装可启动这些角色的 preset。 */
export function registerGlobalRoleGuards(ctx, configProvider, kanban) {
    assertRoleRuntimeContextActive(ctx);
    assertNoPendingRoleRuntimeCleanup(ctx);
    const key = ctx;
    // ToolRuntime.guard normally binds its returned Cordis effect to the caller fiber.
    // Root ownership lets the explicit shared lifecycle keep guards alive until preset teardown settles.
    const toolsSvc = ctx.root.get('tools');
    if (!toolsSvc || typeof toolsSvc.guard !== 'function')
        throw new Error('required global ToolGuard unavailable');
    const priorRegistration = roleGuardsRegistered.get(key);
    if (priorRegistration?.lifecycleCleanupStarted) {
        throw new Error('global role guard cleanup belongs to an inactive Context; retry through a fresh Context under the same root');
    }
    retryPendingRoleGuardDisposers(ctx.root);
    let registration = roleGuardsRegistered.get(key);
    if (!registration) {
        ensureRoleRuntimeLifecycle(ctx);
        const guardDisposers = [];
        const registerGuard = (guard) => {
            const dispose = toolsSvc.guard(guard);
            if (typeof dispose !== 'function')
                throw new Error('global ToolGuard registration failed');
            guardDisposers.push(dispose);
        };
        const readPreset = (agent) => sessionPresetOf(ctx, agent);
        const getPagePrefix = () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/';
        let disposeResumeCommands;
        try {
            // `/resume` must exist on every live task-role session, including Host-resumed
            // ones that only mount their preset. This is not a ToolGuard; its cleanup
            // runs in the same ordered lifecycle before the guards are released.
            try {
                disposeResumeCommands = registerRoleResumeCommands({ ctx, kanban });
            }
            catch (error) {
                console.warn('[dsh-swarm] role /resume command wiring failed: ' + String(error));
            }
            // planning child 身份闸最先注册：命中 standard child + live swarm 父链时复用 swarm 只读硬闸。
            const agents = () => ctx.get('agents');
            registerGuard(buildPlanningChildGuard({
                readPreset: (agent) => activeSessionPresetOf(ctx, agent),
                readParentPreset: (agent) => activeSessionPresetOf(ctx, agent),
                resolveParentAgent: (sessionId) => {
                    try {
                        return agents()?.get?.(sessionId);
                    }
                    catch {
                        return undefined;
                    }
                },
            }));
            const provider = ctx.get('kanban');
            registerGuard(buildCompletedRoleSessionGuard(kanban, {
                kbMode: configProvider.mode,
                pagePrefix: getPagePrefix,
                trustedPublication: typeof provider?.contractPublicationService === 'function',
            }));
            registerGuard(buildSubagentTreeGuard({ readPreset, getPagePrefix }));
            registerGuard(buildSwarmSessionGuard({ readPreset }));
            registerGuard(buildStandaloneWGuard({ readPreset, kbMode: configProvider.mode }));
            registerGuard(buildStandalonePtGuard({ readPreset }));
            registerGuard(buildStandaloneDtGuard({
                getWikiWritePresets: () => configProvider.getEffective().wikiWritePresets ?? [],
                getPagePrefix,
                readPreset,
            }));
        }
        catch (error) {
            try {
                disposeResumeCommands?.();
            }
            catch { /* rollback best effort */ }
            const cleanup = disposeRoleGuards(guardDisposers);
            if (cleanup.failed) {
                retainPendingRoleGuardDisposers(ctx.root, guardDisposers);
                console.error('[dsh-swarm] partial global role guard rollback failed: ' + String(cleanup.error));
            }
            throw error;
        }
        const nextRegistration = {
            guardDisposers,
            reviewerDisposers: [],
            reviewerToolsRegistered: false,
            lifecycleCleanupStarted: false,
        };
        try {
            registerRoleRuntimeCleanup(ctx, () => {
                nextRegistration.lifecycleCleanupStarted = true;
                const cleanup = disposeRoleGuards(nextRegistration.guardDisposers);
                if (cleanup.failed) {
                    retainPendingRoleGuardDisposers(ctx.root, nextRegistration.guardDisposers);
                    throw new Error('global role guard disposal failed: ' + String(cleanup.error));
                }
                roleGuardsRegistered.delete(key);
            }, 'guard');
            registerRoleRuntimeCleanup(ctx, () => {
                nextRegistration.reviewerToolsRegistered = false;
                const cleanup = disposeRolePresetResources(nextRegistration.reviewerDisposers);
                if (cleanup.failed)
                    throw new Error('standalone reviewer cleanup failed: ' + String(cleanup.error));
            }, 'preset');
            registerRoleRuntimeCleanup(ctx, () => {
                const dispose = disposeResumeCommands;
                disposeResumeCommands = undefined;
                dispose?.();
            }, 'preset');
        }
        catch (error) {
            try {
                disposeResumeCommands?.();
            }
            catch { /* rollback best effort */ }
            const cleanup = disposeRoleGuards(guardDisposers);
            if (cleanup.failed) {
                retainPendingRoleGuardDisposers(ctx.root, guardDisposers);
                console.error('[dsh-swarm] global role guard cleanup registration rollback failed: ' + String(cleanup.error));
            }
            throw error;
        }
        registration = nextRegistration;
        roleGuardsRegistered.set(key, registration);
    }
    if (!registration.reviewerToolsRegistered && registration.reviewerDisposers.length > 0) {
        throw new Error('standalone reviewer tool cleanup pending; presets cannot be installed on this context');
    }
    if (registration.reviewerToolsRegistered)
        return;
    const firstReviewerDisposer = registration.reviewerDisposers.length;
    const hasCordisEventApi = typeof ctx.on === 'function';
    try {
        // Partial unit-test contexts may expose guards without a Cordis event API.
        // A real Cordis host must also provide the reviewer registry before presets install.
        if (hasCordisEventApi && typeof toolsSvc.register !== 'function') {
            throw new Error('standalone reviewer tool registry unavailable');
        }
        if (typeof toolsSvc.register === 'function') {
            registerStandaloneReviewerTools(ctx, configProvider, (dispose) => registration.reviewerDisposers.push(dispose));
            if (!hasCordisEventApi)
                throw new Error('global tools post-execute lifecycle unavailable');
            registration.reviewerDisposers.push(registerBashResultOffload(ctx));
        }
        registration.reviewerToolsRegistered = true;
    }
    catch (error) {
        const reviewerDisposers = registration.reviewerDisposers.splice(firstReviewerDisposer);
        const cleanup = disposeRolePresetResources(reviewerDisposers);
        if (reviewerDisposers.length > 0)
            registration.reviewerDisposers.push(...reviewerDisposers);
        if (cleanup.failed)
            console.error('[dsh-swarm] partial standalone reviewer registration rollback failed: ' + String(cleanup.error));
        throw error;
    }
}
/** Role presets are made available only after their global execution guards are live. */
export function installRolePresetsAfterGuards(ctx, configProvider, kanban, installPresets) {
    const recovery = retryPendingRoleRuntimeCleanup(ctx);
    if (recovery) {
        // Bind ownership before creating the recovery continuation. A disposed Context must
        // fail synchronously here, leaving the pending cleanup to its legal fresh owner.
        setRoleRuntimeInstallation(ctx, recovery);
        const installation = recovery.then(async () => {
            registerGlobalRoleGuards(ctx, configProvider, kanban);
            return await installPresets();
        });
        setRoleRuntimeInstallation(ctx, installation);
        return installation;
    }
    registerGlobalRoleGuards(ctx, configProvider, kanban);
    const installation = installPresets();
    setRoleRuntimeInstallation(ctx, installation);
    return installation;
}
/** Dispatcher ticks start only after the asynchronous runtime preset registration is complete. */
export async function startDispatcherAfterRolePresets(installation, start, signal) {
    await installation;
    if (signal?.aborted)
        return undefined;
    return start();
}
/** 进程级调度器槽位。
 *
 *  插件热重载会重新 import 本模块并再次调用 startDispatcher，但模块级状态随之重置，
 *  上一实例的 dispatcher/watchdog 定时器仍在跑：两个实例会互相抢 delivery anchor
 *  准入（busy 空转），旧实例的看门狗还会用旧判定把刚 claim 的新一轮判成 stale 回收。
 *  槽位挂在 globalThis 上（Symbol.for 保证跨模块实例同一 key），新实例启动前先停旧实例。 */
const RUNTIME_SLOT = Symbol.for('dsh-swarm.dispatcher.runtime');
export function claimRuntimeSlot(teardown, logFile) {
    const host = globalThis;
    const previous = host[RUNTIME_SLOT];
    if (previous !== undefined && previous !== teardown) {
        try {
            previous.stop();
            logToFile(logFile, '[startDispatcher] previous dispatcher instance stopped before replacement');
        }
        catch (err) {
            logToFile(logFile, '[startDispatcher] previous dispatcher instance stop failed: ' + String(err));
        }
    }
    host[RUNTIME_SLOT] = teardown;
}
export function releaseRuntimeSlot(teardown) {
    const host = globalThis;
    if (host[RUNTIME_SLOT] === teardown)
        delete host[RUNTIME_SLOT];
}
/** Only a durable system request backed by the active approval can start unattended recovery. */
function startupCloseoutTask(state, chainId) {
    const chain = state.chains.get(chainId);
    if (chain?.status !== 'awaiting-merge-confirm' || chain.executionContractVersion !== 2)
        return;
    const request = state.events.findLast(event => event.chainId === chainId && event.kind === 'chain/merge-requested');
    const taskId = request?.payload['dTaskId'];
    if (request?.author !== 'system' || request.taskId !== null || typeof taskId !== 'string')
        return;
    const task = state.tasks.get(taskId);
    if (task?.chainId !== chainId || task.status !== 'done' || task.assignee !== 'd' || task.mode !== 'execute')
        return;
    const contract = state.contracts && resolveContract(state.contracts, chainId);
    if (!contract?.ok || !contract.value.plan)
        return;
    const warning = state.auditWarnings.get(chainId);
    if (warning && warning.confirmedAt === null && warning.resolvedAt === null)
        return;
    for (const current of state.runtime.currentByTarget.values()) {
        if (current.target.chainId === chainId && current.interruptionId
            && state.runtime.interruptions.get(current.interruptionId)?.code === 'user-cancelled')
            return;
    }
    for (const operation of state.runtime.finalization.values()) {
        if (operation.target.chainId === chainId && operation.result === 'unknown')
            return;
    }
    // An audit or a receipt for another repository cannot settle an ambiguous push.
    const uncertain = new Set();
    for (const event of state.events) {
        if (event.chainId !== chainId || event.kind !== 'chain/closeout-stage')
            continue;
        if (event.author !== 'system' || event.taskId !== taskId || event.seq <= request.seq)
            return;
        if (event.payload['stage'] === 'remote-uncertain')
            uncertain.add(canonicalDigest(event.payload['binding']));
        if (event.payload['stage'] === 'remote-verified')
            uncertain.delete(canonicalDigest(event.payload['binding']));
    }
    return uncertain.size === 0 ? taskId : undefined;
}
export function startDispatcher(ctx, configProvider) {
    const storageDir = resolve(configProvider.getEffective().storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir()));
    const logFile = join(storageDir, 'dispatcher.log');
    const provider = ctx.get('kanban');
    const agents = ctx.get('agents');
    logToFile(logFile, '[startDispatcher] invoked provider=' + Boolean(provider) + ' agents=' + Boolean(agents));
    if (!provider) {
        logToFile(logFile, '[startDispatcher] SKIPPED: kanban provider missing');
        return;
    }
    try {
        registerGlobalRoleGuards(ctx, configProvider, provider.service);
        if (!agents) {
            logToFile(logFile, '[startDispatcher] global role guards ready; dispatcher skipped because agents service is missing');
            return;
        }
        startDispatcherInner(ctx, configProvider, storageDir, logFile, provider, agents);
    }
    catch (err) {
        logToFile(logFile, '[startDispatcher] FAILED: ' + String(err));
        console.error('[dsh-swarm][debug] startDispatcher failed: ' + String(err));
    }
}
/** 调度器装配主体（startDispatcher 的容错包裹内执行，异常落盘不阻断插件加载）。
 *  config = 启动时快照，仅喂静态依赖（EventWaker/Watchdog/maxRetries）；
 *  wiki 与模型链读点走 configProvider.getEffective() 热生效。
 *  分两批：构造批（buildDispatcherRuntime，纯组件构造）+ 装配批（副作用注册，顺序即契约）。 */
function startDispatcherInner(ctx, configProvider, storageDir, logFile, provider, agents) {
    // ── 构造批：纯组件对象（无任何 start 类调用）──
    const { kanban, wiki, orchestrations, saveOrchs, vOrch, auditor, runner, watchdog, dispatcher } = buildDispatcherRuntime(ctx, configProvider, storageDir, logFile, provider, agents);
    /**
     * 审计前先让已盖章的发布页回到回执正文：互链钩子曾把「关联文档」区块
     * 追加到发布页上，导致回执摘要与落盘正文不一致，收尾审计因此无法自证。
     * 还原只认摘要证明（候选正文摘要必须等于回执 contentDigest），不猜内容。
     */
    async function reconcileAndAudit(chainId, workspaceDir) {
        const state = await kanban.snapshot();
        const reconciled = await reconcileChainPublications({
            state,
            chainId,
            readPage: (pagePath) => wiki.read(pagePath),
            writePage: async (pagePath, content) => { await wiki.write(pagePath, content); },
        });
        if (reconciled.restored.length > 0 || reconciled.unrepairable.length > 0) {
            logToFile(logFile, '[merge-gate] published page reconcile chain=' + chainId
                + ' restored=' + reconciled.restored.join(',')
                + ' unrepairable=' + reconciled.unrepairable.join(','));
        }
        const evidence = await auditor.check(chainId, workspaceDir);
        logToFile(logFile, '[merge-gate] audit chain=' + chainId + ' findings=' + evidence.length);
        return evidence;
    }
    /**
     * 交付 worktree 的宿主活动只读核验：活体会话清单交给唯一判定源。
     * 清单不可读 → 无法证明空闲 → 保持合并（fail-closed），不猜测放行。
     */
    const verifyWorktreeIdle = buildWorktreeIdleVerifier(ctx.get('agents'));
    // Share the audit and its receipts as well as the downstream Git operation.
    const closeoutFlights = new Map();
    let stopped = false;
    // ── 装配批（逐条保序，顺序即契约）──
    kanban.setOnChainExecutionDone(async (chainId) => {
        // 传入本链发起工作区（Chain.workspaceDir），审计仅扫描该工作区内的会话，排除其他项目主会话
        const chainState = await kanban.snapshot();
        const workspaceDir = chainState.chains.get(chainId)?.workspaceDir ?? null;
        const evidence = await reconcileAndAudit(chainId, workspaceDir);
        if (evidence.length > 0) {
            console.warn('[dsh-swarm] chain audit warning: ' + chainId + ' evidence=' + evidence.length);
            await kanban.auditWarning(chainId, evidence, 'system');
            return;
        }
        // 审计通过后自动收尾：目标分支与合入授权来自开工时批准的计划，无需人工再点一次。
        const chain = chainState.chains.get(chainId);
        if (!chain || chain.executionContractVersion !== 2)
            return;
        const result = await runAutomaticCloseout(chainId);
        logToFile(logFile, '[merge-gate] auto closeout chain=' + chainId + ' result=' + result);
    });
    // HTTP 确认动作与自动收尾共用同一段收尾逻辑，区别只在触发来源。
    provider.onMergeConfirmed = async (chainId) => {
        return runAutomaticCloseout(chainId);
    };
    /**
     * 收尾：核验审计与合入证明 → 记录审计阶段 → 合入并验证远端 → 同步与清理 → 链完成。
     * 人工入口与自动入口共用同一段逻辑，区别只在触发来源。
     */
    function runAutomaticCloseout(chainId, startup = false) {
        const existing = closeoutFlights.get(chainId);
        if (existing)
            return existing;
        const flight = closeoutOnce(chainId, startup).finally(() => closeoutFlights.delete(chainId));
        closeoutFlights.set(chainId, flight);
        return flight;
    }
    async function closeoutOnce(chainId, startup) {
        try {
            const state = await kanban.snapshot();
            const requestedTask = startup ? startupCloseoutTask(state, chainId) : undefined;
            if (stopped || (startup && !requestedTask))
                return 'skipped';
            const chain = state.chains.get(chainId);
            if (!chain || chain.executionContractVersion !== 2) {
                logToFile(logFile, '[merge-gate] closeout aborted chain=' + chainId + ' reason=chain-not-v2');
                return 'failed';
            }
            if (chain.status !== 'awaiting-merge-confirm' && chain.status !== 'executing') {
                logToFile(logFile, '[merge-gate] closeout aborted chain=' + chainId + ' reason=chain-status-' + chain.status);
                return 'failed';
            }
            if (chain.status === 'executing') {
                // 自动收尾在链进入执行完成态后触发：先请求合入再执行，保证状态与人工路径一致。
                await kanban.requestChainMerge(chainId);
            }
            const proof = closeoutAuditProof(state, chainId);
            if (proof && startup && proof.taskId !== requestedTask)
                return 'skipped';
            if (!proof) {
                await kanban.auditWarning(chainId, [{
                        source: 'closeout-binding',
                        detail: '无法核验交付、评审、发布或目标分支绑定；修复后重试收尾。',
                        paths: [],
                    }], 'system');
                return 'failed';
            }
            let evidence;
            try {
                evidence = await reconcileAndAudit(chainId, chain.workspaceDir ?? null);
            }
            catch (error) {
                // 审计本身出错时也要留痕：否则收尾会静默失败，人和后续恢复都看不到原因。
                const detail = '收尾审计未完成：' + redactGitError(error);
                logToFile(logFile, '[merge-gate] audit failed chain=' + chainId + ' ' + redactGitError(error));
                await kanban.auditWarning(chainId, [{ source: 'audit-error', detail, paths: [] }], 'system');
                return 'failed';
            }
            if (evidence.length > 0) {
                logToFile(logFile, '[merge-gate] closeout blocked chain=' + chainId
                    + ' findings=' + evidence.length + ' sources=' + evidence.map(item => item.source).join(','));
                await kanban.auditWarning(chainId, evidence, 'system');
                return 'failed';
            }
            const fresh = await kanban.snapshot();
            if (stopped || (startup && startupCloseoutTask(fresh, chainId) !== requestedTask))
                return 'skipped';
            const freshProof = closeoutAuditProof(fresh, chainId);
            if (!freshProof) {
                logToFile(logFile, '[merge-gate] closeout aborted chain=' + chainId + ' reason=proof-unavailable');
                return 'failed';
            }
            if (freshProof.evidenceDigest !== proof.evidenceDigest) {
                logToFile(logFile, '[merge-gate] closeout aborted chain=' + chainId + ' reason=proof-changed'
                    + ' before=' + proof.evidenceDigest + ' after=' + freshProof.evidenceDigest);
                return 'failed';
            }
            for (const item of [proof, ...(proof.additional ?? [])]) {
                if (existsSync(item.binding.worktreeDir)) {
                    await kanban.recordCloseoutStage(chainId, item.taskId, 'audit-verified', item.binding, item.evidenceDigest);
                }
            }
            if (stopped || (startup && startupCloseoutTask(await kanban.snapshot(), chainId) !== requestedTask))
                return 'skipped';
            const result = await mergeDAfterReview(kanban, chainId, verifyWorktreeIdle);
            logToFile(logFile, '[merge-gate] chain=' + chainId + ' result=' + result);
            return result;
        }
        catch (error) {
            console.error('[dsh-swarm][debug] confirmed merge failed ' + chainId + ': ' + redactGitError(error));
            logToFile(logFile, '[merge-gate] error chain=' + chainId + ' ' + redactGitError(error));
            return 'failed';
        }
    }
    const linkageTimers = new Map();
    const linkageQueues = new Map();
    function enqueueLinkage(taskId, chainId, retry = 0) {
        const operationKey = `linkage:${taskId}`;
        const previous = linkageQueues.get(chainId) ?? Promise.resolve();
        const work = previous.then(async () => {
            if (stopped || linkageTimers.has(taskId))
                return;
            const snap = await kanban.snapshot();
            const task = snap.tasks.get(taskId);
            const chain = snap.chains.get(chainId);
            const policy = snap.runtime.adoptedChains.get(chainId);
            const obligation = snap.runtime.finalization.get(operationKey);
            if (stopped || !policy || chain?.executionContractVersion !== 2 || chain.status === 'aborted' || chain.status === 'blocked'
                || task?.chainId !== chainId || task.status !== 'done' || task.assignee !== 'w' || task.mode !== 'kb'
                || obligation?.kind !== 'linkage' || obligation.result !== 'pending'
                || obligation.target.kind !== 'task' || obligation.target.chainId !== chainId || obligation.target.taskId !== taskId
                || [...snap.runtime.currentByTarget.values()].some(current => current.target.chainId === chainId
                    && current.interruptionId && snap.runtime.interruptions.get(current.interruptionId)?.code === 'user-cancelled'))
                return;
            try {
                const linkage = await syncKbLinks(wiki, snap, taskId, () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/');
                if (stopped)
                    return;
                if (linkage.result === 'success') {
                    const evidence = linkage.skipped && !linkage.written && !linkage.existing
                        ? ['kb-linkage:not-applicable']
                        : [`kb-linkage:written=${linkage.written}`, `kb-linkage:existing=${linkage.existing}`];
                    await kanban.settleFinalization({ operationKey, result: 'success', evidenceRefs: [`task:${taskId}`, ...evidence] });
                    return;
                }
                logToFile(logFile, `[kb-linkage] pending task=${taskId} result=${linkage.result}`);
            }
            catch (error) {
                logToFile(logFile, `[kb-linkage] pending task=${taskId} error=${redactGitError(error)}`);
            }
            const delay = policy.retryDelaysMs[retry];
            if (stopped || delay === undefined || retry + 1 >= policy.maxAttemptsPerRound)
                return;
            linkageTimers.set(taskId, setTimeout(() => {
                linkageTimers.delete(taskId);
                void enqueueLinkage(taskId, chainId, retry + 1);
            }, delay));
        }).catch(error => logToFile(logFile, `[kb-linkage] task=${taskId} error=${redactGitError(error)}`))
            .finally(() => { if (linkageQueues.get(chainId) === work)
            linkageQueues.delete(chainId); });
        linkageQueues.set(chainId, work);
        return work;
    }
    const closeoutTimers = new Map();
    const closeoutQueues = new Map();
    /**
     * Settle the chain closeout that a W completion registered.
     *
     * The card is already complete; the obligation only says that the chain
     * still owes its audit and merge. The merge request is a durable local fact
     * and therefore idempotent, so the recovery path can repeat it after a
     * process exit without producing a second request.
     */
    function enqueueCloseout(taskId, chainId, retry = 0) {
        const operationKey = `closeout:${taskId}`;
        const previous = closeoutQueues.get(chainId) ?? Promise.resolve();
        const work = previous.then(async () => {
            if (stopped || closeoutTimers.has(taskId))
                return;
            const snap = await kanban.snapshot();
            const task = snap.tasks.get(taskId);
            const chain = snap.chains.get(chainId);
            const policy = snap.runtime.adoptedChains.get(chainId);
            const obligation = snap.runtime.finalization.get(operationKey);
            if (stopped || !policy || chain?.executionContractVersion !== 2 || chain.status === 'aborted' || chain.status === 'blocked'
                || task?.chainId !== chainId || task.status !== 'done' || task.assignee !== 'w' || task.mode !== 'kb'
                || obligation?.kind !== 'closeout' || obligation.result !== 'pending'
                || obligation.target.kind !== 'task' || obligation.target.chainId !== chainId || obligation.target.taskId !== taskId)
                return;
            const chainTasks = [...snap.tasks.values()].filter(candidate => candidate.chainId === chainId);
            if (chainTasks.some(candidate => !['done', 'archived'].includes(candidate.status))) {
                // Another card of the chain still has work: the closeout belongs to
                // that card, not to this one.
                await kanban.settleFinalization({
                    operationKey, result: 'success',
                    evidenceRefs: [`task:${taskId}`, 'closeout:not-applicable'],
                });
                return;
            }
            if (chain.status === 'completed') {
                await kanban.settleFinalization({
                    operationKey, result: 'success',
                    evidenceRefs: [`task:${taskId}`, 'closeout:completed'],
                });
                return;
            }
            try {
                if (chain.status === 'executing')
                    await kanban.requestChainMerge(chainId);
                const result = await runAutomaticCloseout(chainId);
                logToFile(logFile, `[merge-gate] pending closeout chain=${chainId} result=${result}`);
                if (result === 'merged') {
                    await kanban.settleFinalization({
                        operationKey, result: 'success',
                        evidenceRefs: [`task:${taskId}`, 'closeout:merged'],
                    });
                    return;
                }
                if (result === 'skipped')
                    return;
            }
            catch (error) {
                logToFile(logFile, `[merge-gate] pending closeout chain=${chainId} error=${redactGitError(error)}`);
            }
            const delay = policy.retryDelaysMs[retry];
            if (stopped || delay === undefined || retry + 1 >= policy.maxAttemptsPerRound)
                return;
            closeoutTimers.set(taskId, setTimeout(() => {
                closeoutTimers.delete(taskId);
                void enqueueCloseout(taskId, chainId, retry + 1);
            }, delay));
        }).catch(error => logToFile(logFile, `[merge-gate] pending closeout task=${taskId} error=${redactGitError(error)}`))
            .finally(() => { if (closeoutQueues.get(chainId) === work)
            closeoutQueues.delete(chainId); });
        closeoutQueues.set(chainId, work);
        return work;
    }
    kanban.setOnTaskCompleted(async (taskId) => {
        const task = kanban.snapshotSync().tasks.get(taskId);
        if (task) {
            await enqueueLinkage(taskId, task.chainId);
            await enqueueCloseout(taskId, task.chainId);
        }
    });
    // Global guards, standalone reviewer tools, and post-execute handlers share the role runtime lifecycle.
    provider.runner = runner; // HTTP retry 复用同一执行器（failed→claim→spawn/resume）
    const teardown = {
        stop: () => {
            stopped = true;
            for (const timer of linkageTimers.values())
                clearTimeout(timer);
            linkageTimers.clear();
            for (const timer of closeoutTimers.values())
                clearTimeout(timer);
            closeoutTimers.clear();
            dispatcher.stop();
            watchdog.stop();
            vOrch.dispose();
        },
    };
    ctx.on('dispose', () => {
        releaseRuntimeSlot(teardown);
        teardown.stop();
    });
    claimRuntimeSlot(teardown, logFile);
    dispatcher.start(2000);
    watchdog.start(configProvider.getEffective().dispatcher.heartbeatIntervalSeconds * 1000);
    logToFile(logFile, '[startDispatcher] dispatcher started (tick=2000ms)');
    // Restart worker: a process exit after the completion batch can leave the
    // mechanical post-completion obligations pending. Only those obligations are
    // settled here — the completion itself, the quality gates and the merge
    // approval are never re-run.
    for (const obligation of kanban.pendingFinalizations()) {
        if (obligation.kind === 'linkage' && obligation.target.kind === 'task') {
            void enqueueLinkage(obligation.target.taskId, obligation.target.chainId);
        }
        if (obligation.kind === 'closeout' && obligation.target.kind === 'task') {
            void enqueueCloseout(obligation.target.taskId, obligation.target.chainId);
        }
    }
    void dispatcher.tick();
    // 整链硬删除联动：purge 收缩事件流后新事件 seq 可能低于运行中实例游标 → 游标同步钳回（不重启发跳过）；
    // V 编排 entry 同步剔除。kanban-http 的 delete 分支调用 provider.onChainDeleted。
    provider.onChainDeleted = async (chainId) => {
        await dispatcher.onPurge();
        orchestrations.delete(chainId);
        saveOrchs();
        logToFile(logFile, '[chain-deleted] cursor synced + orch entry removed chain=' + chainId);
    };
    // 启动 reconcile：历史残留/外部 purge 留下的死链编排 entry，按事件流存活链剔除
    void (async () => {
        try {
            const snap = await kanban.snapshot();
            const removed = reconcileOrchestrations(orchestrations, new Set(snap.chains.keys()));
            if (removed.length > 0) {
                saveOrchs();
                logToFile(logFile, '[orch-reconcile] removed dead entries: ' + removed.join(','));
            }
            // 启动补扫（2026-09-21）：EventWaker 纯事件驱动——实例重启后游标已越过「已完成但未推进」
            // 的 wakeable 事件（如 PT completed）时编排轮被吞（历史事件不重放），executing 链静默停滞
            // （销服一体 V3.0 链实测：PT done 后 W2 永不建卡）。启动时对全部 executing 链补一次 wakeV
            // （幂等：wakeV 按 orchestration/链快照决策 + 在途合并；无可推进阶段时无害空转）。
            await startupRewakeExecutingChains(snap, (chainId) => vOrch.wakeV(chainId), (message) => logToFile(logFile, message));
            // 启动只重扫等待收尾的链；不修补旧 completed 链。
            const awaitingMerge = await reconcilePendingMerges(kanban, snap, logFile);
            if (awaitingMerge.length > 0) {
                logToFile(logFile, '[merge-reconcile] awaiting human confirmation: ' + awaitingMerge.join(','));
            }
            // A crash can precede the first audit receipt. Always re-audit eligible requests.
            for (const chainId of awaitingMerge) {
                try {
                    const recovered = await runAutomaticCloseout(chainId, true);
                    logToFile(logFile, '[merge-reconcile] resumed closeout chain=' + chainId + ' result=' + recovered);
                }
                catch (err) {
                    logToFile(logFile, '[merge-reconcile] resume failed chain=' + chainId + ' ' + redactGitError(err));
                }
            }
        }
        catch (err) {
            logToFile(logFile, '[orch-reconcile] failed: ' + String(err));
        }
    })();
}
