import { waiveReviewAndCancel } from '../services/review-waiver.js';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRuntimeView } from '../dispatcher/runtime-view.js';
import { computeRuntimeStatistics } from '../domain/runtime-statistics.js';
import { buildLlmCatalog, filterCandidatesByCatalog } from '../services/llm-catalog.js';
import { ROLES } from '../domain/config-override.js';
import { INSTALL_GUIDANCE, OCR_PACKAGE, OCR_PACKAGE_VERSION, managedProviderReady, probeOcr, wireManagedProvider } from '../services/ocr-cli.js';
import { runtimeControlFor } from '../services/runtime-control.js';
import { runtimeIndexToWire } from '../domain/runtime-execution.js';
import { serveKanbanEvents } from './kanban-sse.js';
import { resolveReviewTarget } from '../domain/review-target.js';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { logToDispatcherLog } from '../dispatcher/dispatcher-log.js';
import { acceptanceIssuesActionDigest, acceptancePassActionDigest } from '../domain/human-acceptance.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { completionPreflightRequiresAuthoritativeGate } from '../domain/kanban-service.js';
/** dsh-swarm 独占 /kanban 路径：路由条目带此标记，用于识别自有条目与他人条目。 */
const ROUTE_OWNER = '@joekytc/dsh-swarm';
/** 宿主 webserver 的重复注册错误文案（dsh-host-webserver：duplicate prefix route "<path>"）。 */
function isDuplicatePrefixRouteError(error, path) {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes('duplicate prefix route') && message.includes(`"${path}"`);
}
/**
 * 注册 /kanban prefix 路由。
 * 上一实例若在 disposer 生效前被替换（宿主热重载、进程内代码替换），它注册的路由会留在宿主表里
 * 且无人回收——新实例注册同路径必然撞 duplicate prefix route，整个插件激活失败。
 * dsh-swarm 独占 /kanban，故接管自身遗留的孤儿条目：条目必须带本插件 owner 标记，
 * 或其 handler 就是本插件的 /kanban 处理器（老版本注册时没有 owner 标记）。
 * 带他人 owner 标记、或与本插件无关的条目一律不碰；非 duplicate 错误也绝不吞掉。
 */
function registerKanbanRoute(webServer, route, onReclaim) {
    try {
        return webServer.register(route);
    }
    catch (error) {
        if (!isDuplicatePrefixRouteError(error, route.path))
            throw error;
        const stale = webServer.prefixes?.get(route.path);
        const owner = stale?.owner;
        const staleHandler = stale?.handler;
        const isOwnOrphan = owner === ROUTE_OWNER
            || (owner === undefined && staleHandler === route.handler);
        if (!stale || !isOwnOrphan)
            throw error;
        webServer.prefixes?.delete(route.path);
        onReclaim?.('[kanban-route] reclaimed an orphan /kanban route left by a previous instance');
        return webServer.register(route);
    }
}
function json(res, status, body) {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}
const resolveNpmInvocation = (env, platform) => {
    const npmCli = env.npm_execpath;
    if (npmCli)
        return { command: process.execPath, argsPrefix: [npmCli] };
    if (platform === 'win32') {
        return { command: env.ComSpec || 'cmd.exe', argsPrefix: ['/d', '/s', '/c', 'npm.cmd'] };
    }
    return { command: 'npm', argsPrefix: [] };
};
const defaultOcrInstaller = (onSpawn) => new Promise((resolve) => {
    const invocation = resolveNpmInvocation(process.env, process.platform);
    const options = { timeout: 600_000, ...(process.platform === 'win32' ? { windowsHide: true } : {}) };
    const child = execFile(invocation.command, [...invocation.argsPrefix, 'install', '-g', `${OCR_PACKAGE}@${OCR_PACKAGE_VERSION}`], options, (err, stdout, stderr) => {
        if (err) {
            const hint = process.platform === 'win32'
                ? 'npm 未找到：请确认 npm.cmd 在 PATH 中，或手动执行 `npm install -g ' + OCR_PACKAGE + '`。'
                : '';
            resolve({ ok: false, log: [hint, err.message, String(stderr ?? '')].filter(Boolean).join('\n').trim() });
        }
        else
            resolve({ ok: true, log: String(stdout ?? '') });
    });
    onSpawn?.(child);
});
/** Test seam for the default installer; production routes still use the same function. */
export const runDefaultOcrInstallerForTest = (onSpawn) => defaultOcrInstaller(onSpawn);
/** 模块级单飞安装任务态：同一插件进程同时只允许一个 npm 全局安装在跑。 */
let installJob = null;
/** 安装关键事件落盘（与 dispatcher.log 同文件同格式，写失败静默——日志只是观测面）。 */
function logOcrEvent(configProvider, msg) {
    try {
        const storageDir = configProvider.getEffective().storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? process.cwd());
        writeFileSync(join(storageDir, 'dispatcher.log'), new Date().toISOString() + ' ' + msg + '\n', { flag: 'a' });
    }
    catch { /* 忽略写失败 */ }
}
async function runOcrInstall(deps, configProvider) {
    const job = installJob;
    if (!job)
        return;
    try {
        const r = await (deps?.installer ?? defaultOcrInstaller)((child) => { job.child = child; });
        if (!job.running)
            return; // 已取消：cancelled 是终态，迟到的安装结果不覆盖
        job.running = false;
        job.log = r.log;
        if (r.ok) {
            job.result = 'ok';
            const probe = await (deps?.probeFn ?? probeOcr)();
            job.version = probe.version;
            logOcrEvent(configProvider, '[ocr-install] ok' + (probe.version ? ' version=' + probe.version : ''));
        }
        else {
            job.result = 'failed';
            logOcrEvent(configProvider, '[ocr-install] failed');
        }
    }
    catch (err) {
        if (!job.running)
            return;
        job.running = false;
        job.result = 'failed';
        job.log = String(err);
        logOcrEvent(configProvider, '[ocr-install] failed: ' + String(err));
    }
}
/** wire 降级文案：解析不到该提供方接入信息时，引导终端手动配置（不写半套 ocr 配置）。 */
const OCR_WIRE_DEGRADED = '未能从 dsh 解析该提供方的接入信息（baseUrl/apiKey）——请在终端手动执行 ocr config provider 完成托管配置；委托模式不受影响';
/**
 * 从宿主设置解析所选提供方的接入信息（baseUrl/协议/apiKey）。
 * 事实核查结论（实现期探查）：llm 服务的公开 API 不暴露连接事实，但同进程可经
 * settings 服务的 describe() 读到模型适配器的 provider profile——形如
 * { providers: { <id>: { baseURL, api, apiKey | apiKeyEnv } } }（apiKeyEnv 指向凭据引用名）。
 * 踩坑：apiKeyEnv 名下的 key 不一定在进程 env——Models 页写入的凭据存在
 * credentials 服务的 managed store（ctx.credentials）里；解析顺序须先进程 env、
 * 再 ctx.credentials.resolve（env → managed store → $DSH_HOME/.env，per-call 不缓存）。
 * 命中 profile 但字段不全时跳过该 descriptor 继续尝试下一个（多 descriptor 场景勿误降级），
 * 绝不回传半套配置；全部不合才返回 null 走降级。apiKey 只透传给 ocr config，不落日志。
 */
async function resolveDshProviderAccess(ctx, providerId) {
    try {
        const settings = ctx.get('settings');
        const creds = ctx.get('credentials');
        const descriptors = settings?.describe?.() ?? [];
        for (const d of descriptors) {
            const providers = d.value?.providers;
            const profile = providers?.[providerId];
            if (!profile || typeof profile !== 'object')
                continue;
            const baseUrl = typeof profile.baseURL === 'string' ? profile.baseURL : '';
            const api = typeof profile.api === 'string' ? profile.api : '';
            const protocol = api.startsWith('openai') ? 'openai' : api.includes('anthropic') ? 'anthropic' : '';
            let apiKey = typeof profile.apiKey === 'string' ? profile.apiKey : '';
            if (!apiKey && typeof profile.apiKeyEnv === 'string') {
                apiKey = process.env[profile.apiKeyEnv] ?? '';
                if (!apiKey && creds?.resolve) {
                    const r = await creds.resolve(credentialRef(profile.apiKeyEnv));
                    apiKey = r?.value ?? '';
                }
            }
            if (baseUrl && protocol && apiKey)
                return { baseUrl, protocol, apiKey };
            continue; // 字段不全：换下一个 descriptor，勿在此误降级
        }
        return null;
    }
    catch {
        return null;
    }
}
/** 看板 HTTP 桥（Web GUI 浏览器半消费）：GET /kanban/board 读快照；POST /kanban/action 执行状态操作；
 *  GET/PUT /kanban/config 配置读写（无 reset：各用户模型配置不同，无公共默认值）；GET /kanban/llm-catalog 模型目录；
 *  GET /kanban/ocr/status + POST /kanban/ocr/install(/cancel) + GET install/state + POST /kanban/ocr/wire ocr 评审引擎运维。
 *  仅在 webServer 服务存在时挂载（CLI/headless/测试裸 Context 不挂）。 */
export function registerKanbanHttp(ctx, provider, configProvider, llm, config, ocrDeps) {
    // 可选服务：经 ctx.get 读取（cordis 4 直接属性读取需 inject；get 不需要）
    const webServer = ctx.get('webServer');
    if (!webServer)
        return;
    const mergeFlights = new Map();
    // 路由生命周期归插件 fiber：webServer.register 的 disposer 必须随插件卸载执行，
    // 否则热重载后旧 prefix 路由残留在宿主表里，新实例注册同路径即撞 duplicate prefix route。
    const route = {
        kind: 'prefix',
        path: '/kanban',
        owner: ROUTE_OWNER,
        async handler(req, res) {
            try {
                if (req.method === 'GET' && req.url?.startsWith('/kanban/board')) {
                    const state = await provider.service.snapshot();
                    json(res, 200, {
                        chains: [...state.chains.values()],
                        tasks: [...state.tasks.values()],
                        specCards: [...state.specCards.values()],
                        handoffs: [...state.handoffs.entries()].map(([k, v]) => ({ id: k, ...v })),
                        auditWarnings: [...state.auditWarnings.entries()].map(([k, v]) => ({ chainId: k, ...v })),
                        runtime: runtimeIndexToWire(state.runtime),
                        runtimePolicyDigests: Object.fromEntries([...state.runtime.adoptedChains.entries()].map(([chainId, policy]) => [chainId, canonicalDigest(policy)])),
                        acceptances: state.acceptances ? {
                            candidates: [...state.acceptances.candidates.entries()],
                            drafts: [...state.acceptances.drafts.entries()],
                            acceptances: [...state.acceptances.acceptances.entries()],
                            batches: [...state.acceptances.batches.entries()],
                            // The confirmations the trusted human channel issued. The board
                            // presents one back when it records an acceptance; without it
                            // the acceptance is refused, so the constant actor string is
                            // never the human proof.
                            confirmations: state.events
                                .filter(event => event.kind === 'acceptance/confirmation-granted')
                                .map(event => ({
                                chainId: event.chainId,
                                round: event.payload['round'],
                                candidateDigest: event.payload['candidateDigest'],
                                confirmation: event.payload['confirmation'],
                            })),
                        } : undefined,
                        events: state.events,
                        lastSeq: state.events.at(-1)?.seq ?? -1,
                    });
                    return;
                }
                if (req.method === 'GET' && req.url?.startsWith('/kanban/events')) {
                    const heartbeatMs = (config?.ui.sseHeartbeatSeconds ?? 20) * 1000;
                    await serveKanbanEvents(req, res, provider.service, { heartbeatMs });
                    return;
                }
                // The shared runtime view of one task. The board and the conversation
                // read the same projection, so the two surfaces cannot disagree about
                // the lifecycle, the stop reason or the available actions.
                if (req.method === 'GET' && req.url?.startsWith('/kanban/runtime-view')) {
                    const taskId = new URL(req.url, 'http://localhost').searchParams.get('taskId') ?? '';
                    const state = await provider.service.snapshot();
                    const task = state.tasks.get(taskId);
                    if (!task) {
                        json(res, 404, { error: 'unknown task: ' + taskId });
                        return;
                    }
                    json(res, 200, { runtime: buildRuntimeView(state, task) });
                    return;
                }
                // The chain-level recovery statistics. The board and the conversation
                // read the same computation, and the metric denominators are the
                // persisted events of the new protocol only.
                if (req.method === 'GET' && req.url?.startsWith('/kanban/runtime-statistics')) {
                    const chainId = new URL(req.url, 'http://localhost').searchParams.get('chainId') ?? '';
                    const state = await provider.service.snapshot();
                    if (!state.chains.has(chainId)) {
                        json(res, 404, { error: 'unknown chain: ' + chainId });
                        return;
                    }
                    json(res, 200, { statistics: computeRuntimeStatistics(state, chainId) });
                    return;
                }
                if (req.method === 'POST' && req.url?.startsWith('/kanban/action')) {
                    const body = JSON.parse((await readBody(req)) || '{}');
                    let admittedPeerId;
                    // The legacy action bridge predates Connection admission. Protect new
                    // adopted V2 targets using the server's task/chain mapping, never an
                    // actor or a caller-supplied chain alone. Continue and acceptance have
                    // their own stronger, action-specific provenance checks below.
                    if (body.type !== 'continue' && body.type !== 'rotate-session' && body.type !== 'acceptance-draft'
                        && body.type !== 'acceptance-submit' && body.type !== 'acceptance-pass') {
                        const state = provider.service.snapshotSync();
                        const taskId = body.taskId == null ? '' : String(body.taskId);
                        const task = state.tasks.get(taskId);
                        const chainIds = [body.chainId == null ? null : String(body.chainId).trim(), task?.chainId ?? null];
                        if (chainIds.some(id => isHistoricalChain(id ? state.chains.get(id) : null))) {
                            json(res, 409, { error: 'legacy-chain-read-only' });
                            return;
                        }
                        const requiresAdmission = body.type === 'retry-closeout'
                            || body.type === 'confirm-merge' || chainIds.some(id => id !== null
                            && state.chains.get(id)?.executionContractVersion === 2
                            && state.runtime.adoptedChains.get(id)?.deliveryAnchorVersion === 1);
                        if (requiresAdmission) {
                            const connection = ctx.get('connection');
                            if (typeof connection?.admit !== 'function') {
                                json(res, 503, { error: 'runtime human-source admission unavailable' });
                                return;
                            }
                            let admission;
                            try {
                                admission = connection.admit(req);
                            }
                            catch {
                                json(res, 503, { error: 'runtime human-source admission unavailable' });
                                return;
                            }
                            if (admission?.rejection === 401 || admission?.rejection === 403) {
                                json(res, admission.rejection, { error: 'runtime operator not admitted' });
                                return;
                            }
                            const peer = admission?.peer;
                            const peerId = typeof peer?.id === 'string' ? peer.id.trim() : '';
                            const owner = connection.browserPeer ?? connection.operator;
                            const ownerId = typeof owner?.id === 'string' ? owner.id.trim() : '';
                            if (!peerId || !ownerId || admission?.rejection !== undefined) {
                                json(res, 503, { error: 'runtime human-source admission unavailable' });
                                return;
                            }
                            if (peerId !== ownerId) {
                                json(res, 403, { error: 'runtime peer does not match the authenticated operator' });
                                return;
                            }
                            admittedPeerId = peerId;
                        }
                    }
                    if (body.type === 'continue') {
                        const connection = ctx.get('connection');
                        if (typeof connection?.admit !== 'function') {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        let admission;
                        try {
                            admission = connection.admit(req);
                        }
                        catch {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        if (admission?.rejection === 401 || admission?.rejection === 403) {
                            json(res, admission.rejection, { error: 'runtime operator not admitted' });
                            return;
                        }
                        const peer = admission?.peer;
                        const peerId = typeof peer?.id === 'string' ? peer.id.trim() : '';
                        const owner = connection.browserPeer ?? connection.operator;
                        const ownerId = typeof owner?.id === 'string' ? owner.id.trim() : '';
                        if (!peerId || !ownerId || admission?.rejection !== undefined) {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        if (peerId !== ownerId) {
                            json(res, 403, { error: 'runtime peer does not match the authenticated operator' });
                            return;
                        }
                        const continueHost = {
                            agents: ctx.get('agents'),
                            terminals: ctx.get('terminals'),
                            jobs: ctx.get('jobs'),
                            subagents: ctx.get('subagents'),
                        };
                        const result = await runtimeControlFor(provider.service).continueFromBoard({
                            requestId: String(body.requestId ?? ''),
                            target: body.target,
                            expectedInterruptionId: String(body.expectedInterruptionId ?? ''),
                            ...(body.continuationNote === undefined ? {} : { continuationNote: body.continuationNote }),
                        }, continueHost);
                        if (!result.ok) {
                            const status = result.code === 'ambiguous-target' ? 400
                                : result.code === 'unavailable' ? 503
                                    : result.code === 'permission-denied' ? 403 : 409;
                            json(res, status, { error: result.code, detail: result.detail });
                            return;
                        }
                        json(res, 200, { ok: true, roundId: result.roundId, delivery: result.delivery });
                        return;
                    }
                    if (body.type === 'rotate-session') {
                        const connection = ctx.get('connection');
                        if (typeof connection?.admit !== 'function') {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        let admission;
                        try {
                            admission = connection.admit(req);
                        }
                        catch {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        if (admission?.rejection === 401 || admission?.rejection === 403) {
                            json(res, admission.rejection, { error: 'runtime operator not admitted' });
                            return;
                        }
                        const peer = admission?.peer;
                        const peerId = typeof peer?.id === 'string' ? peer.id.trim() : '';
                        const owner = connection.browserPeer ?? connection.operator;
                        const ownerId = typeof owner?.id === 'string' ? owner.id.trim() : '';
                        if (!peerId || !ownerId || admission?.rejection !== undefined || peerId !== ownerId) {
                            json(res, 503, { error: 'runtime human-source admission unavailable' });
                            return;
                        }
                        const host = {
                            agents: ctx.get('agents'),
                            terminals: ctx.get('terminals'),
                            jobs: ctx.get('jobs'),
                            subagents: ctx.get('subagents'),
                        };
                        const persistence = ctx.get('sessionPersistence');
                        const result = await runtimeControlFor(provider.service).rotateSessionFromBoard({
                            requestId: String(body.requestId ?? ''),
                            taskId: String(body.taskId ?? ''),
                            reason: String(body.reason ?? ''),
                        }, host, persistence);
                        if (!result.ok) {
                            const status = result.code === 'ambiguous-target' ? 400
                                : result.code === 'unavailable' ? 503
                                    : result.code === 'permission-denied' ? 403
                                        : result.code === 'session-recoverable' ? 409 : 409;
                            json(res, status, { error: result.code, detail: result.detail });
                            return;
                        }
                        json(res, 200, { ok: true, sessionId: result.sessionId, roundId: result.roundId, delivery: result.delivery });
                        return;
                    }
                    if (body.type === 'upgrade-runtime-policy') {
                        if (!admittedPeerId) {
                            json(res, 503, { error: 'authenticated browser admission unavailable' });
                            return;
                        }
                        const chainId = String(body.chainId ?? '').trim();
                        const requestId = String(body.requestId ?? '').trim();
                        const expectedPolicyDigest = String(body.expectedPolicyDigest ?? '').trim();
                        const reason = String(body.reason ?? '').trim();
                        if (!chainId || !requestId || !expectedPolicyDigest || !reason || !body.policySnapshot) {
                            json(res, 400, { error: 'chainId, requestId, expectedPolicyDigest, reason and policySnapshot required' });
                            return;
                        }
                        try {
                            const policy = await runtimeControlFor(provider.service).upgradePolicyFromBoard({
                                chainId, requestId, expectedPolicyDigest, reason, policySnapshot: body.policySnapshot,
                                ...(body.expectedInterruptionId ? { expectedInterruptionId: String(body.expectedInterruptionId) } : {}),
                            });
                            json(res, 200, { ok: true, policySnapshot: policy });
                        }
                        catch (err) {
                            const error = String(err instanceof Error ? err.message : err);
                            const status = error.startsWith('permission denied') ? 403
                                : error.includes('requires an adopted V2 chain') ? 404 : 409;
                            json(res, status, { error });
                        }
                        return;
                    }
                    // confirm-audit 是链级 action（无 taskId），提前分流处理
                    if (body.type === 'confirm-audit') {
                        const chainId = String(body.chainId ?? '').trim();
                        if (!chainId) {
                            json(res, 400, { error: 'chainId required' });
                            return;
                        }
                        await provider.service.confirmAudit(chainId, 'human');
                        json(res, 200, { ok: true });
                        return;
                    }
                    if (body.type === 'retry-closeout') {
                        const chainId = String(body.chainId ?? '').trim();
                        if (!chainId) {
                            json(res, 400, { error: 'chainId required' });
                            return;
                        }
                        if (!provider.onMergeConfirmed) {
                            json(res, 503, { error: 'dispatcher merge handler not ready' });
                            return;
                        }
                        let flight = mergeFlights.get(chainId);
                        if (!flight) {
                            flight = (async () => {
                                const state = await provider.service.snapshot();
                                const chain = state.chains.get(chainId);
                                if (!chain)
                                    return { ok: false, status: 404, error: 'unknown chain: ' + chainId };
                                if (chain.executionContractVersion !== 2 || chain.status !== 'awaiting-merge-confirm') {
                                    return { ok: false, status: 409, error: 'only a V2 chain awaiting closeout can be retried' };
                                }
                                try {
                                    const result = await provider.onMergeConfirmed(chainId);
                                    return result === 'failed'
                                        ? { ok: false, status: 409, error: 'closeout remains incomplete; inspect the chain details before retrying' }
                                        : { ok: true, result };
                                }
                                catch {
                                    return { ok: false, status: 409, error: 'closeout retry failed; inspect the chain details' };
                                }
                            })();
                            mergeFlights.set(chainId, flight);
                        }
                        const currentFlight = flight;
                        const result = await currentFlight;
                        if (mergeFlights.get(chainId) === currentFlight)
                            mergeFlights.delete(chainId);
                        if (!result.ok) {
                            json(res, result.status, { error: result.error });
                            return;
                        }
                        json(res, 200, { ok: true, result: result.result });
                        return;
                    }
                    if (body.type === 'confirm-merge') {
                        const chainId = String(body.chainId ?? '').trim();
                        const reason = String(body.reason ?? '').trim();
                        if (!chainId || !reason) {
                            json(res, 400, { error: 'chainId and reason required' });
                            return;
                        }
                        if (!provider.onMergeConfirmed) {
                            json(res, 503, { error: 'dispatcher merge handler not ready' });
                            return;
                        }
                        let flight = mergeFlights.get(chainId);
                        if (!flight) {
                            flight = (async () => {
                                const state = await provider.service.snapshot();
                                const chain = state.chains.get(chainId);
                                if (!chain)
                                    return { ok: false, status: 404, error: 'unknown chain: ' + chainId };
                                if (chain.status !== 'awaiting-merge-confirm') {
                                    return { ok: false, status: 409, error: `chain is ${chain.status}; only awaiting-merge-confirm can be confirmed` };
                                }
                                try {
                                    await provider.service.confirmMerge(chainId, reason, 'human');
                                    const result = await provider.onMergeConfirmed(chainId);
                                    if (result === 'failed') {
                                        return { ok: false, status: 409, error: 'merge failed; chain remains awaiting; repair the cause and confirm again' };
                                    }
                                    return { ok: true, result };
                                }
                                catch {
                                    return { ok: false, status: 409, error: 'merge confirmation did not run; refresh the chain and inspect its current state' };
                                }
                            })();
                            mergeFlights.set(chainId, flight);
                        }
                        const currentFlight = flight;
                        const result = await currentFlight;
                        if (mergeFlights.get(chainId) === currentFlight)
                            mergeFlights.delete(chainId);
                        if (!result.ok) {
                            json(res, result.status, { error: result.error });
                            return;
                        }
                        json(res, 200, { ok: true, result: result.result });
                        return;
                    }
                    // 整链硬删除（仅 human；GUI 二次确认）：purge 无事件流，客户端需自行 resync。
                    // E/F：删链后联动 dispatcher（游标同步钳回）+ V 编排 entry 清理，防运行中实例跳过后续新链事件。
                    if (body.type === 'delete') {
                        const chainId = String(body.chainId ?? '').trim();
                        if (!chainId) {
                            json(res, 400, { error: 'chainId required' });
                            return;
                        }
                        await provider.service.deleteChain(chainId, 'human');
                        if (provider.onChainDeleted)
                            await provider.onChainDeleted(chainId);
                        json(res, 200, { ok: true });
                        return;
                    }
                    // 人工恢复被 blocked 的链（2026-09-15 恢复能力，仅 human）：链级 action，在 taskId 守卫前分流。
                    // 非 blocked 链 → 409（fail-closed）；reason 必填（审计留痕）。
                    if (body.type === 'reopen-chain') {
                        const chainId = String(body.chainId ?? '').trim();
                        const reason = String(body.reason ?? '').trim();
                        if (!chainId || !reason) {
                            json(res, 400, { error: 'chainId and reason required' });
                            return;
                        }
                        try {
                            await provider.service.reopenChain(chainId, reason, 'human');
                        }
                        catch (err) {
                            json(res, 409, { error: String(err instanceof Error ? err.message : err) });
                            return;
                        }
                        json(res, 200, { ok: true });
                        return;
                    }
                    // 链级人工验收（Task 8A）：看板与对话共用同一提交服务。
                    // 讨论草稿只留痕不推进；显式提交一批问题才建一组返工 D 与 DT 复审；
                    // 全部必验项通过才记录接受。模型自称"用户已通过"不是凭据。
                    if (body.type === 'acceptance-draft'
                        || body.type === 'acceptance-submit'
                        || body.type === 'acceptance-pass') {
                        // The Connection host authenticates the browser operator and
                        // checks Host/Origin for routes outside its own /api prefix.
                        const connection = ctx.get('connection');
                        if (typeof connection?.admit !== 'function') {
                            json(res, 503, { error: 'acceptance human-source admission unavailable' });
                            return;
                        }
                        let admission;
                        try {
                            admission = connection.admit(req);
                        }
                        catch {
                            json(res, 503, { error: 'acceptance human-source admission unavailable' });
                            return;
                        }
                        if (admission?.rejection === 401 || admission?.rejection === 403) {
                            json(res, admission.rejection, { error: 'acceptance operator not admitted' });
                            return;
                        }
                        const peer = admission?.peer;
                        const admittedPeerId = typeof peer?.id === 'string' ? peer.id.trim() : '';
                        const browserOwner = connection.browserPeer ?? connection.operator;
                        const operatorId = typeof browserOwner?.id === 'string' ? browserOwner.id.trim() : '';
                        if (!admittedPeerId || !operatorId) {
                            json(res, 503, { error: 'acceptance human-source admission unavailable' });
                            return;
                        }
                        if (admittedPeerId !== operatorId) {
                            json(res, 403, { error: 'acceptance peer does not match the authenticated operator' });
                            return;
                        }
                        const chainId = String(body.chainId ?? '').trim();
                        if (!chainId) {
                            json(res, 400, { error: 'chainId required' });
                            return;
                        }
                        const round = Number(body.round);
                        const candidateDigest = String(body.candidateDigest ?? '').trim();
                        if (!Number.isSafeInteger(round) || round < 1 || !candidateDigest) {
                            json(res, 400, { error: 'round and candidateDigest required' });
                            return;
                        }
                        try {
                            if (body.type === 'acceptance-draft') {
                                const notes = Array.isArray(body.notes)
                                    ? body.notes.filter((note) => typeof note === 'string')
                                    : [];
                                const issues = Array.isArray(body.issues) ? body.issues.flatMap(issue => {
                                    if (!issue || typeof issue !== 'object')
                                        return [];
                                    const value = issue;
                                    return typeof value['ref'] === 'string' && typeof value['detail'] === 'string'
                                        ? [{ ref: value['ref'].trim(), detail: value['detail'].trim() }] : [];
                                }) : [];
                                // The per-scenario results come from the human's own judgement.
                                // The service normalizes them against the approved candidate,
                                // so an unknown ref is dropped and an unjudged scenario stays
                                // pending.
                                const rawResults = Array.isArray(body.results) ? body.results : [];
                                const results = rawResults.map((entry) => {
                                    const record = entry && typeof entry === 'object' ? entry : {};
                                    const status = String(record['status'] ?? 'pending');
                                    return {
                                        ref: String(record['ref'] ?? '').trim(),
                                        status: (['passed', 'failed', 'pending', 'unverifiable'].includes(status)
                                            ? status : 'pending'),
                                        detail: String(record['detail'] ?? '').trim(),
                                        evidenceRefs: [],
                                        updatedAt: Date.now(),
                                    };
                                });
                                await provider.service.saveAcceptanceDraft({
                                    chainId, round, candidateDigest, notes, issues, results,
                                }, 'human');
                                json(res, 200, { ok: true });
                                return;
                            }
                            if (body.type === 'acceptance-submit') {
                                const rawIssues = Array.isArray(body.issues) ? body.issues : [];
                                const issues = rawIssues.map((issue) => {
                                    const record = issue && typeof issue === 'object' ? issue : {};
                                    return {
                                        ref: String(record['ref'] ?? '').trim(),
                                        detail: String(record['detail'] ?? '').trim(),
                                    };
                                });
                                const source = {
                                    kind: 'host-connection',
                                    peerId: admittedPeerId,
                                    requestId: randomUUID(),
                                    actionDigest: acceptanceIssuesActionDigest({ chainId, round, candidateDigest, issues }),
                                };
                                const batch = await provider.service.submitAcceptanceIssues({
                                    chainId, round, candidateDigest, issues,
                                    reworkTitle: 'D 返工（人工验收问题）', reworkBody: '',
                                    dtTitle: 'DT 复审（人工验收问题）', dtBody: '',
                                }, 'human', source);
                                json(res, 200, { ok: true, batch: batch.batch });
                                return;
                            }
                            const rawResults = Array.isArray(body.results) ? body.results : [];
                            const candidate = provider.service.snapshotSync().acceptances?.candidates.get(chainId);
                            if (!candidate) {
                                json(res, 409, { error: 'this chain is not awaiting human acceptance' });
                                return;
                            }
                            // The per-scenario results come from the persisted candidate and
                            // the human's recorded results; the client cannot invent a
                            // scenario ref that the approved candidate does not contain.
                            const submitted = rawResults.map((entry) => {
                                const record = entry && typeof entry === 'object' ? entry : {};
                                const status = String(record['status'] ?? 'pending');
                                return {
                                    ref: String(record['ref'] ?? '').trim(),
                                    status: (['passed', 'failed', 'pending', 'unverifiable'].includes(status)
                                        ? status : 'pending'),
                                    detail: String(record['detail'] ?? '').trim(),
                                    evidenceRefs: [],
                                    updatedAt: Date.now(),
                                };
                            });
                            const results = candidate.scenarios.map((scenario) => {
                                const match = submitted.find((entry) => entry.ref === scenario.ref);
                                return {
                                    ref: scenario.ref,
                                    status: match?.status ?? 'pending',
                                    detail: match?.detail ?? '',
                                    evidenceRefs: [],
                                    updatedAt: Date.now(),
                                };
                            });
                            const source = {
                                kind: 'host-connection',
                                peerId: admittedPeerId,
                                requestId: randomUUID(),
                                actionDigest: acceptancePassActionDigest({ chainId, round, candidateDigest, results }),
                            };
                            const confirmation = await provider.service.grantAcceptanceConfirmation({
                                chainId, round, candidateDigest, results, source,
                            }, 'human');
                            await provider.service.recordHumanAcceptance({
                                chainId, round, candidateDigest, results,
                                confirmation,
                            }, 'human');
                            json(res, 200, { ok: true });
                            return;
                        }
                        catch (err) {
                            json(res, 409, { error: String(err instanceof Error ? err.message : err) });
                            return;
                        }
                    }
                    // rename 是链级或任务级 action（chainId 或 taskId 二选一），在 taskId 守卫前分流
                    if (body.type === 'rename') {
                        const title = String(body.title ?? '').trim();
                        if (!title) {
                            json(res, 400, { error: 'title required' });
                            return;
                        }
                        if (body.chainId)
                            await provider.service.updateChainTitle(String(body.chainId), title, 'human');
                        else if (body.taskId)
                            await provider.service.renameTask(String(body.taskId), title, 'human');
                        else {
                            json(res, 400, { error: 'chainId or taskId required' });
                            return;
                        }
                        json(res, 200, { ok: true });
                        return;
                    }
                    const t = body.taskId;
                    if (!t) {
                        json(res, 400, { error: 'taskId required' });
                        return;
                    }
                    switch (body.type) {
                        case 'block': {
                            const reason = String(body.reason ?? '').trim();
                            if (!reason) {
                                json(res, 400, { error: 'reason required' });
                                return;
                            }
                            await provider.service.blockTask(t, reason, 'human');
                            break;
                        }
                        case 'unblock': {
                            const reason = String(body.reason ?? '').trim();
                            if (!reason) {
                                json(res, 400, { error: 'reason required' });
                                return;
                            }
                            const disposition = String(body.disposition ?? '').trim();
                            if (!['continue', 'external-fixed', 'redirect', 'abandon'].includes(disposition)) {
                                json(res, 400, { error: 'disposition must be continue | external-fixed | redirect | abandon' });
                                return;
                            }
                            const taskId = String(t).trim();
                            const state = provider.service.snapshotSync();
                            const task = state.tasks.get(taskId);
                            const adopted = task ? state.runtime.adoptedChains.get(task.chainId) : undefined;
                            if (adopted?.blockedDispositionVersion === 1) {
                                if (!admittedPeerId) {
                                    json(res, 503, { error: 'runtime human-source admission unavailable' });
                                    return;
                                }
                                const host = {
                                    agents: ctx.get('agents'),
                                    terminals: ctx.get('terminals'),
                                    jobs: ctx.get('jobs'),
                                    subagents: ctx.get('subagents'),
                                };
                                const result = await runtimeControlFor(provider.service).applyBlockedDispositionFromBoard({
                                    requestId: String(body.requestId ?? ''),
                                    taskId,
                                    expectedBlockEpochId: String(body.expectedBlockEpochId ?? ''),
                                    disposition: disposition,
                                    reason,
                                }, admittedPeerId, host);
                                if (!result.ok) {
                                    const status = result.code === 'ambiguous-target' ? 400
                                        : result.code === 'unavailable' ? 503
                                            : result.code === 'permission-denied' ? 403 : 409;
                                    json(res, status, { error: result.code, detail: result.detail });
                                    return;
                                }
                                json(res, 200, { ok: true, roundId: result.roundId, disposition: result.disposition });
                                return;
                            }
                            if (disposition === 'abandon') {
                                await provider.service.replaceBlockedTask(t, reason, 'human');
                                break;
                            }
                            await provider.service.unblockTask(t, {
                                disposition: disposition, reason,
                            }, 'human');
                            break;
                        }
                        case 'waive-review': {
                            // 人工评审豁免（2026-09-15 恢复能力，仅 human）：目标根卡由 resolveReviewTarget 推导
                            //（评审卡→返工链→root），前端无需重复实现；非 failed/gave-up 目标 → 409（防误豁免）。
                            const reason = String(body.reason ?? '').trim();
                            if (!reason) {
                                json(res, 400, { error: 'reason required' });
                                return;
                            }
                            const state = await provider.service.snapshot();
                            const reviewTask = state.tasks.get(t);
                            if (!reviewTask) {
                                json(res, 404, { error: 'unknown task: ' + t });
                                return;
                            }
                            const target = resolveReviewTarget(state, reviewTask, reviewTask.chainId);
                            if (!target) {
                                json(res, 409, { error: 'review target not resolvable for ' + t });
                                return;
                            }
                            const waiverHost = {
                                agents: ctx.get('agents'),
                                terminals: ctx.get('terminals'),
                                jobs: ctx.get('jobs'),
                                subagents: ctx.get('subagents'),
                            };
                            try {
                                const result = await waiveReviewAndCancel(provider.service, t, target.root.id, reason, 'human', ctx.get('agents'), waiverHost);
                                json(res, 200, { ok: true, ...result });
                                return;
                            }
                            catch (err) {
                                json(res, 409, { error: String(err instanceof Error ? err.message : err) });
                                return;
                            }
                            break;
                        }
                        case 'retry': {
                            // retry 走 runner（failed→claim→spawn/resume），而非只 claim 造成 running 悬挂
                            const state = await provider.service.snapshot();
                            const task = state.tasks.get(t);
                            if (!task) {
                                json(res, 404, { error: 'unknown task: ' + t });
                                return;
                            }
                            if (task.status !== 'failed') {
                                json(res, 409, { error: 'invalid state: task ' + t + ' is ' + task.status + ', only failed tasks can be retried' });
                                return;
                            }
                            if (!provider.runner) {
                                json(res, 503, { error: 'dispatcher not ready' });
                                return;
                            }
                            void provider.runner.runTask(t).catch((err) => { console.error('[dsh-swarm] retry dispatch failed: ' + String(err)); });
                            break;
                        }
                        case 'complete': {
                            if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
                                json(res, 400, { error: 'dryRun must be boolean' });
                                return;
                            }
                            const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
                            if (!summary) {
                                json(res, 400, { error: 'summary required' });
                                return;
                            }
                            const state = await provider.service.snapshot();
                            const task = state.tasks.get(t);
                            const chain = task ? state.chains.get(task.chainId) : undefined;
                            if (task && chain?.executionContractVersion === 2) {
                                const preflight = await provider.service.preflightCompletion(t, {
                                    summary, metadata: body.metadata ?? {}, completedAt: Date.now(),
                                }, 'human', { recordRejection: body.dryRun !== true });
                                if (body.dryRun === true) {
                                    json(res, 200, preflight);
                                    return;
                                }
                                if (!preflight.ok) {
                                    if (completionPreflightRequiresAuthoritativeGate(preflight)) {
                                        try {
                                            await provider.service.completeTask(t, {
                                                summary, metadata: body.metadata ?? {}, completedAt: Date.now(),
                                            }, 'human');
                                        }
                                        catch (error) {
                                            json(res, 409, { error: String(error instanceof Error ? error.message : error), preflight });
                                            return;
                                        }
                                        break;
                                    }
                                    json(res, 422, { ...preflight, error: 'completion preflight failed' });
                                    return;
                                }
                            }
                            if (body.dryRun === true) {
                                json(res, 409, { error: 'preview requires a current V2 task' });
                                return;
                            }
                            await provider.service.completeTask(t, { summary, metadata: body.metadata ?? {}, completedAt: Date.now() }, 'human');
                            break;
                        }
                        case 'archive':
                            await provider.service.archiveTask(t, 'human');
                            break;
                        case 'comment': {
                            const bodyText = String(body.body ?? '').trim();
                            if (!bodyText) {
                                json(res, 400, { error: 'body required' });
                                return;
                            }
                            await provider.service.comment(t, bodyText, 'human');
                            break;
                        }
                        default:
                            json(res, 400, { error: 'unknown action: ' + String(body.type) });
                            return;
                    }
                    json(res, 200, { ok: true });
                    return;
                }
                if (req.method === 'GET' && req.url?.startsWith('/kanban/config')) {
                    json(res, 200, configProvider.snapshot());
                    return;
                }
                if (req.method === 'PUT' && req.url?.startsWith('/kanban/config')) {
                    const raw = JSON.parse((await readBody(req)) || '{}');
                    // 归一化缺省字段，保证缺字段走 400 校验失败而非 500。
                    // reviewEngine/imDelivery/chainFallback 缺省时回退当前 effective（再兜底默认）：旧客户端
                    // bundle 不带这些字段时保存不清空既有配置；chainFallback 属部署配置只读，原样回填。
                    const cur = configProvider.getEffective();
                    const fb = cur.reviewEngine;
                    const cfb = cur.roles.chainFallback;
                    const snapshot = {
                        wikiVault: { baseUrl: raw.wikiVault?.baseUrl ?? '', pagePrefix: raw.wikiVault?.pagePrefix ?? '' },
                        roles: {
                            models: Object.fromEntries(Object.entries(raw.roles?.models ?? {}).map(([k, m]) => [
                                k,
                                // 旧客户端 bundle 不带 fallbacks 字段：回填当前 effective 链，避免保存时误清降级链。
                                m.fallbacks === undefined
                                    ? { ...m, fallbacks: cur.roles.models?.[k]?.fallbacks ?? [] }
                                    : m,
                            ])),
                        },
                        chainFallback: {
                            provider: raw.chainFallback?.provider ?? cfb?.provider ?? '',
                            model: raw.chainFallback?.model ?? cfb?.model ?? '',
                            reasoningEffort: raw.chainFallback?.reasoningEffort ?? cfb?.reasoningEffort ?? 'high',
                        },
                        reviewEngine: {
                            mode: raw.reviewEngine?.mode ?? fb?.mode ?? 'delegate',
                            managed: {
                                provider: raw.reviewEngine?.managed?.provider ?? fb?.managed?.provider ?? '',
                                model: raw.reviewEngine?.managed?.model ?? fb?.managed?.model ?? '',
                            },
                        },
                        imDelivery: { fallbackBotId: raw.imDelivery?.fallbackBotId ?? cur.imDelivery?.fallbackBotId ?? '' },
                    };
                    // 模型配置保存口预检（堵源头）：角色模型与 managed 评审组合 (provider, model, effort)
                    // 与 LLM 目录比对，确认不匹配 → 400 附明细。与派发前预检（agent-runner 消费同一目录）
                    // 同口径——跨层拼接的死组合（provider/model 来自不同层）在保存时即被拦下，不再流入派发。
                    // fail-open：llm 运行时缺失/目录探测失败放行（网络抖动 ≠ 配置错误），不阻断无关字段保存。
                    const toProbe = [];
                    for (const role of ROLES) {
                        const m = snapshot.roles.models[role];
                        if (m?.provider?.trim() && m?.model?.trim()) {
                            toProbe.push({ provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort });
                            // 降级候选同口径预检：死组合保存时拦下，不流入派发。
                            for (const f of m.fallbacks ?? []) {
                                if (f.provider?.trim() && f.model?.trim())
                                    toProbe.push({ provider: f.provider, model: f.model, reasoningEffort: f.reasoningEffort });
                            }
                        }
                    }
                    if (snapshot.reviewEngine.mode === 'managed' && snapshot.reviewEngine.managed.provider.trim() && snapshot.reviewEngine.managed.model.trim()) {
                        toProbe.push({ provider: snapshot.reviewEngine.managed.provider, model: snapshot.reviewEngine.managed.model });
                    }
                    const catalogProbe = await filterCandidatesByCatalog(llm, toProbe);
                    if (catalogProbe.rejected.length > 0) {
                        json(res, 400, {
                            error: 'validation failed',
                            fields: catalogProbe.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`),
                        });
                        return;
                    }
                    const r = configProvider.applyOverride(snapshot);
                    if (!r.ok) {
                        json(res, 400, { error: 'validation failed', fields: r.errors });
                        return;
                    }
                    json(res, 200, { ok: true, effective: r.effective, sources: r.sources });
                    return;
                }
                if (req.method === 'GET' && req.url?.startsWith('/kanban/llm-catalog')) {
                    json(res, 200, await buildLlmCatalog(llm));
                    return;
                }
                // ocr 运维面：cancel 前置于 install（POST 前缀匹配防遮蔽），install/state 与 install 以 method 区分
                if (req.method === 'POST' && req.url?.startsWith('/kanban/ocr/install/cancel')) {
                    if (!installJob?.running) {
                        json(res, 200, { ok: false, error: 'no-install-running' });
                        return;
                    }
                    installJob.child?.kill('SIGTERM');
                    installJob.running = false;
                    installJob.result = 'cancelled';
                    logOcrEvent(configProvider, '[ocr-install] cancelled');
                    json(res, 200, { ok: true });
                    return;
                }
                if (req.method === 'POST' && req.url?.startsWith('/kanban/ocr/install')) {
                    if (installJob?.running) {
                        json(res, 409, { error: 'install-in-progress' });
                        return;
                    }
                    installJob = { id: 'ocr-install-' + Date.now(), running: true, child: null, log: '' };
                    logOcrEvent(configProvider, '[ocr-install] start');
                    void runOcrInstall(ocrDeps, configProvider);
                    json(res, 200, { ok: true, id: installJob.id });
                    return;
                }
                if (req.method === 'GET' && req.url?.startsWith('/kanban/ocr/install/state')) {
                    json(res, 200, installJob
                        ? { running: installJob.running, result: installJob.result, version: installJob.version, log: installJob.log }
                        : { running: false, log: '' });
                    return;
                }
                if (req.method === 'GET' && req.url?.startsWith('/kanban/ocr/status')) {
                    const probe = await (ocrDeps?.probeFn ?? probeOcr)();
                    json(res, 200, {
                        installed: probe.installed,
                        version: probe.version,
                        mode: configProvider.getEffective().reviewEngine.mode,
                        // kbMode 随状态端点透出：前端据此显示 local 模式下独立评审不落 wiki 的提示
                        kbMode: configProvider.mode,
                        managedReady: ocrDeps?.managedReadyFn ? ocrDeps.managedReadyFn() : managedProviderReady(),
                    });
                    return;
                }
                if (req.method === 'POST' && req.url?.startsWith('/kanban/ocr/wire')) {
                    const body = JSON.parse((await readBody(req)) || '{}');
                    const providerId = String(body.provider ?? '').trim();
                    const model = String(body.model ?? '').trim();
                    if (!providerId || !model) {
                        json(res, 400, { error: 'provider and model required' });
                        return;
                    }
                    const probe = await (ocrDeps?.probeFn ?? probeOcr)();
                    if (!probe.installed) {
                        json(res, 200, { ok: false, log: INSTALL_GUIDANCE });
                        return;
                    }
                    const access = await resolveDshProviderAccess(ctx, providerId);
                    if (!access) {
                        json(res, 200, { ok: false, log: OCR_WIRE_DEGRADED });
                        return;
                    }
                    const r = ocrDeps?.wirer
                        ? await ocrDeps.wirer({ provider: providerId, model })
                        : await wireManagedProvider({ baseUrl: access.baseUrl, protocol: access.protocol, apiKey: access.apiKey, model });
                    logOcrEvent(configProvider, '[ocr-wire] ' + (r.ok ? 'ok' : 'fail'));
                    json(res, 200, { ok: r.ok, log: r.log });
                    return;
                }
                json(res, 404, { error: 'not found' });
            }
            catch (err) {
                json(res, 500, { error: String(err) });
            }
        },
    };
    ctx.effect(() => registerKanbanRoute(webServer, route, (msg) => {
        console.warn('[dsh-swarm] ' + msg);
        logToDispatcherLog(configProvider, msg);
    }), 'dsh-swarm: kanban http route');
}
