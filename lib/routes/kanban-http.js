import { waiveReviewAndCancel } from '../services/review-waiver.js';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildLlmCatalog, filterCandidatesByCatalog } from '../services/llm-catalog.js';
import { ROLES } from '../domain/config-override.js';
import { INSTALL_GUIDANCE, OCR_PACKAGE, OCR_PACKAGE_VERSION, managedProviderReady, probeOcr, wireManagedProvider } from '../services/ocr-cli.js';
import { serveKanbanEvents } from './kanban-sse.js';
import { resolveReviewTarget } from '../domain/review-target.js';
import { logToDispatcherLog } from '../dispatcher/dispatcher-log.js';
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
const defaultOcrInstaller = (onSpawn) => new Promise((resolve) => {
    const child = execFile('npm', ['install', '-g', `${OCR_PACKAGE}@${OCR_PACKAGE_VERSION}`], { timeout: 600_000 }, (err, stdout, stderr) => {
        if (err)
            resolve({ ok: false, log: `${err.message}\n${String(stderr ?? '')}`.trim() });
        else
            resolve({ ok: true, log: String(stdout ?? '') });
    });
    onSpawn?.(child);
});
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
                if (req.method === 'POST' && req.url?.startsWith('/kanban/action')) {
                    const body = JSON.parse((await readBody(req)) || '{}');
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
                            try {
                                const result = await waiveReviewAndCancel(provider.service, t, target.root.id, reason, 'human', ctx.get('agents'));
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
                            const summary = String(body.summary ?? '').trim();
                            if (!summary) {
                                json(res, 400, { error: 'summary required' });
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
