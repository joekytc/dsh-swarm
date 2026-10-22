import { SessionId } from '@deepseek-ai/dsh-session';
import { randomUUID } from 'node:crypto';
import { probeOcr } from '../services/ocr-cli.js';
import { registerDtTaskChain, unregisterDtTaskChain } from '../roles/toolsets.js';
import { buildModelCandidates, isModelUnavailableError, spawnWithCandidates } from './model-candidates.js';
import { registerModelChain } from './model-chain.js';
import { toolName, isGuardSynthesizedReply, lastTurnEnd, eventType } from './session-events.js';
import { logToDispatcherLog } from './dispatcher-log.js';
import { filterCandidatesByCatalog } from '../services/llm-catalog.js';
import { attachSessionToWorkspace, resolveOrCreateWorkspace } from './workspace-attach.js';
import { classifyPathContainment, resolveTargetRepoDir } from './target-repo.js';
import { buildContext } from './task-context.js';
import { createTaskSetup } from './runner-setup.js';
import { resumeOrReuse } from './session-identity.js';
/** 目标仓库在会话工作空间外、已 claim+block 等待用户授权且尚未建会话的任务集合（key=taskId）。
 *  人工放行后再次调度会重新询问；已授权后从集合移除。仅进程内记忆，重启后从事件日志恢复（block 事件仍在）。 */
const permissionBlockedTasks = new Set();
/** 瞬时基础设施错误（会话 live 锁/网络超时）与任务质量失败区分——infra 不计入 attempts 重试预算。 */
function isInfraError(err) {
    return /cannot prepare session|while it is live|timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|socket/i.test(String(err));
}
/** turn 级错误分类（环境中止 ≠ 角色不收敛）：config（模型/effort/模板变量，重派必撞 → block 等人工修）/
 *  transient（配额、限流、网络类 → failTask(infra)）/ unknown（计入 attempts 有界重试）。
 *  三种去向都不写 protocol_violation、不烧 PV 护栏预算——环境错误不是角色协议违规。 */
export function classifyTurnError(code, message) {
    if (code === 'UNKNOWN_MODEL' || code === 'UNSUPPORTED_REASONING_EFFORT' || code === 'INVALID_REQUEST')
        return 'config';
    if (/UNKNOWN_MODEL|UNSUPPORTED_REASONING_EFFORT|unknown prompt variable|no configured model|model-unavailable|不支持 reasoningEffort|模板变量/i.test(message))
        return 'config';
    if ((code ?? '').includes('QUOTA') || /quota|rate.?limit|\b429\b|insufficient balance/i.test(message) || isInfraError(message))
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
    constructor(ctx, kanban, configProvider, wiki, defaultModel, deps) {
        this.ctx = ctx;
        this.kanban = kanban;
        this.configProvider = configProvider;
        this.wiki = wiki;
        this.defaultModel = defaultModel;
        this.probeOcrFn = deps?.probeOcrFn ?? probeOcr;
    }
    async runTask(taskId) {
        const state = await this.kanban.snapshot();
        const task = state.tasks.get(taskId);
        if (!task)
            throw new Error('unknown task: ' + taskId);
        // todo（V 建卡默认态，无父任务即就绪）/ ready / failed（重试）均可调度；其余状态拒
        if (task.status !== 'ready' && task.status !== 'todo' && task.status !== 'failed')
            throw new Error('task not schedulable: ' + task.status);
        // 0.1.0 delegation：DT 任务运行期注册 chainId（全局子代理 guard 的
        // wiki review namespace 同步解析源）；runTask 结束注销。
        if (task.assignee === 'dt')
            registerDtTaskChain(task.id, task.chainId);
        try {
            // 归组：角色会话 cwd 恒为主 agent 工作空间（Chain.workspaceDir）。
            // 缺失时询问用户注册工作区；仍不可得 → block('workspace-unknown')，绝不静默落 kanban 存储目录。
            const chain = state.chains.get(task.chainId);
            let sessionCwd = chain?.workspaceDir ?? null;
            if (!sessionCwd) {
                sessionCwd = await resolveOrCreateWorkspace(this.ctx, null, 'task ' + task.id + ' ' + task.assignee + '/' + task.mode);
            }
            if (!sessionCwd) {
                await this.kanban.comment(taskId, `链未绑定工作区（Chain.workspaceDir 缺失且用户未提供工作区路径）。请重新 ${this.configProvider.getEffective().prefixRoutes.plan} 绑定主 agent 工作空间后重试。`, 'system');
                await this.kanban.claimTask(taskId, 'system');
                await this.kanban.blockTask(taskId, 'workspace-unknown: 链未绑定工作区（Chain.workspaceDir 缺失）', 'system');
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
                    await this.kanban.claimTask(taskId, 'system');
                    await this.kanban.blockTask(taskId, reason, 'system');
                    return;
                }
                dRepo = target.repoDir;
            }
            // D 目标仓库在会话工作空间外 → 跑 D 前先询问用户是否允许（一次授权，D 以 full-access 执行不再逐次提示）。
            // 不允许/无询问通道 → claim+block 等待人工放行（状态机要求 running 才能 block）；
            // 放行后再次调度会重新询问。授权前不创建会话，permissionBlockedTasks 避免误走 resume。
            if (isDExecute && dRepo) {
                const containment = classifyPathContainment(dRepo, sessionCwd);
                if (containment.kind === 'unresolved') {
                    const reason = 'target-repo-path-unresolved: 无法安全解析会话工作空间或已批准目标路径；请检查符号链接，必要时用 /openspec 新建链并配置有效仓库目标';
                    await this.kanban.comment(taskId, 'D 执行已暂停：' + reason, 'system');
                    await this.kanban.claimTask(taskId, 'system');
                    await this.kanban.blockTask(taskId, reason, 'system');
                    return;
                }
                // 后续 setup、凭据注入与权限提示只使用 realpath 目标，避免 symlink alias 绕过越界授权。
                dRepo = containment.targetPath;
                if (containment.kind === 'outside') {
                    const allowed = await this.requestRepoPermission(containment.targetPath, containment.workspacePath);
                    if (!allowed) {
                        await this.kanban.comment(taskId, 'D 执行需要访问会话工作空间外的目标仓库 ' + containment.targetPath + '（会话工作空间：' + containment.workspacePath + '）。请在 GUI 解除阻塞以允许（再次调度会重新询问），或中止该链路。', 'system');
                        await this.kanban.claimTask(taskId, 'system');
                        await this.kanban.blockTask(taskId, 'repo-outside-workspace: 目标仓库 ' + containment.targetPath + ' 在会话工作空间外，需用户授权', 'system');
                        permissionBlockedTasks.add(taskId);
                        return;
                    }
                    permissionBlockedTasks.delete(taskId);
                }
            }
            // resume 判定 = 有运行历史（attempts>0 或存在 claimed 事件）且不是尚无 session 的前置阻塞任务；
            // target-repo block 由持久事件识别，修复授权后必须 create，而非 resume 不存在的 session。
            const lastTargetRepoBlock = [...state.events].reverse().find((event) => event.taskId === taskId && event.kind === 'task/blocked' && String(event.payload['reason'] ?? '').startsWith('target-repo-'));
            const targetRepairNeedsSession = task.attempts === 0 && !!lastTargetRepoBlock &&
                !state.events.some((event) => event.taskId === taskId && event.kind === 'task/claimed' && event.seq > lastTargetRepoBlock.seq);
            const hasRunHistory = !permissionBlockedTasks.has(taskId) &&
                !targetRepairNeedsSession &&
                (task.attempts > 0 || state.events.some((e) => e.taskId === taskId && e.kind === 'task/claimed'));
            let agent;
            let context = '';
            // 当前候选的思考等级（候选经 LLM 目录裁剪；undefined = 模型不接受 effort，请求里不得出现该字段）。
            let activeEffort = this.configProvider.getEffective().roles?.models?.[task.assignee]?.reasoningEffort ?? 'high';
            // setup 家族（effort waterfall → approval/sandbox 种子 → preset mountOrRecompose → installRoleTools
            // → installCleanFsTools → markRoleComposition → PT/DT 护栏 → P/W 护栏 → git 凭据注入）已整体外迁
            // runner-setup.ts（createTaskSetup 工厂）；V 与 runner 的 setup 差异是刻意行为，不互相吸收。
            const setup = createTaskSetup({ ctx: this.ctx, kanban: this.kanban, wiki: this.wiki, configProvider: this.configProvider }, {
                task, taskId, isDExecute, dRepo, sessionCwd, getReasoningEffort: () => activeEffort,
            });
            try {
                // claim 后任何异常（buildContext/spawn）→ failTask（attempts+1）→ 调度器重派/看门狗熔断；
                // 不留 "running 无 agent" 悬挂。
                await this.kanban.claimTask(taskId, 'system');
                console.error('[dsh-swarm][debug] runner claimed ' + taskId + ' attempts=' + task.attempts);
                // DT spawn 前预检：评审角色依赖 ocr CLI，缺失时模型会在会话内穷尽探活最后才 block（真实事故，
                // 白烧 30+ 步整轮预算）。这里在 spawn 之前直接 block 终态等人工安装——不走 failTask（attempts+1
                // 会触发重派，而重派前 ocr 依旧缺失，纯烧重试预算）。插在 buildContext/模型候选与 create/resume
                // 分叉之前：resume 路径（有运行历史的复用/resume）同样先过预检。
                // probeOcr 内部已吞掉一切异常（网络/权限等一律降级为 installed=false，永不 throw），此处天然 fail-closed。
                if (task.assignee === 'dt') {
                    const dParent = (task.parents ?? [])
                        .map((parentId) => state.tasks.get(parentId))
                        .find((parent) => parent?.assignee === 'd' && parent.mode === 'execute');
                    const parentTarget = dParent ? resolveTargetRepoDir(dParent, state) : null;
                    const ocrCwd = parentTarget?.kind === 'resolved' ? parentTarget.repoDir : sessionCwd;
                    const probe = await this.probeOcrFn({ cwd: ocrCwd ?? undefined });
                    if (!probe.installed) {
                        await this.kanban.blockTask(taskId, 'review-tool-unavailable: ocr 未安装——需求澄清阶段经用户同意后项目本地安装固定版本 @alibaba-group/open-code-review@1.13.1；也可使用 GUI 配置面板安装固定版本全局兼容 CLI', 'system');
                        logToDispatcherLog(this.configProvider, '[ocr-precheck] dt task=' + taskId + ' blocked: ocr not installed');
                        return;
                    }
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
                        await this.kanban.blockTask(taskId, 'model-unavailable: 配置的模型候选与 LLM 目录不匹配 —— '
                            + precheck.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`).join('；'), 'system');
                        return;
                    }
                    candidates = precheck.ok;
                }
                let chainStartIndex = 0;
                if (candidates.length === 0) {
                    // 无任何候选配置：不传 agentOptions（用部署默认），单次尝试
                    agent = hasRunHistory
                        ? await resumeOrReuse(this.ctx.get('agents'), task.resumeSessionId ?? `kbn-${taskId}`, { setup, role: task.assignee, taskId: task.id })
                        : (await this.ctx.get('agents').create({
                            sessionId: SessionId(`kbn-${taskId}`),
                            meta: { cwd: sessionCwd },
                            setup,
                        })).agent;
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
                                    activeEffort = candidate.reasoningEffort;
                                    return hasRunHistory
                                        ? await resumeOrReuse(agents, task.resumeSessionId ?? `kbn-${taskId}`, { agentOptions: candidate, setup, role: task.assignee, taskId: task.id })
                                        : (await agents.create({ sessionId: SessionId(`kbn-${taskId}`), meta: { cwd: sessionCwd }, agentOptions: candidate, setup })).agent;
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
                            await this.kanban.blockTask(taskId, 'model-unavailable: all configured candidates failed', 'system');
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
            }
            catch (err) {
                // claim/buildContext/spawn 失败也走 failed（attempts 递增）→ 调度器重派/看门狗熔断；不再让任务永久 claimed
                console.error('[dsh-swarm][debug] runner spawn error ' + taskId + ': ' + String(err));
                try {
                    await this.kanban.failTask(taskId, 'runner-error: ' + String(err), 'system', { infra: isInfraError(err) });
                }
                catch (failErr) {
                    // 防御：任务可能已被其他路径完成/归档（终态），failTask 会抛非法转换；记录并继续
                    console.error('[dsh-swarm][debug] runner spawn failTask skipped: ' + String(failErr));
                }
                return;
            }
            if (!agent)
                return; // 防御：候选链耗尽已在上方 block(model-unavailable)/throw 处理
            permissionBlockedTasks.delete(taskId);
            // 本轮增量事件基线——agent 拿到之后、followup 之前记录。
            // 0.1.2（DSH-0.1.2-A4-03）：Session.events 已移除 → followup 前记录 seq 基线，
            // snapshotEvents(eventsBase) 即「本轮新增事件」（排除旧 incarnation 持久化事件），
            // 供 protocol_violation 时识别 comment-only 收尾（交付滞留 comments，会话10事故形态）。
            const eventsBase = Number(agent.session.seq);
            // 归组：角色会话 attach 到 cwd 对应工作区（无则询问创建；失败不阻断）
            const attachId = task.resumeSessionId ?? `kbn-${task.id}`;
            await attachSessionToWorkspace(this.ctx, attachId, sessionCwd, 'task ' + task.id + ' ' + task.assignee + '/' + task.mode);
            try {
                context = buildContext(this.configProvider, task, state, hasRunHistory);
                agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: context }], source: { kind: 'user' } });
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
                if (turnEvents.filter((e) => (Number(e?.seq) || 0) > eventsBase).some(isGuardSynthesizedReply)) {
                    console.error('[dsh-swarm][debug] runner guard-synthesized reply detected (from-cache/from-security-guard) ' + taskId + ' — auto followup retry once');
                    agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: '继续未完成的任务：上一条回复是网关安全护栏/语义缓存误拦的合成拒答，并非你的真实结论。请忽略它，从中断处继续执行任务，直至按协议收敛终态（kanban_complete 或 kanban_block）。' }], source: { kind: 'user' } });
                    console.error('[dsh-swarm][debug] runner guard-retry followup sent ' + taskId);
                    await agent.whenIdle();
                    console.error('[dsh-swarm][debug] runner guard-retry whenIdle resolved ' + taskId);
                }
                const finalEvents = typeof sessionLike.snapshotEvents === 'function'
                    ? sessionLike.snapshotEvents(eventsBase) : (sessionLike.events ?? []);
                const turns = finalEvents.filter(e => eventType(e) === 'turn/end').length;
                const bytes = Buffer.byteLength(context, 'utf8');
                if (turns > 5 || bytes > 30_000) {
                    logToDispatcherLog(this.configProvider, `[context-bloat] task=${taskId} role=${task.assignee} turns=${turns} bytes=${bytes}`);
                }
                // 终态判据（session 10 事故修复）：whenIdle resolve 后一次 snapshot，只看任务真实状态——
                // 不再扫 session.events 全历史工具名（旧 incarnation 的 kanban_* 事件会污染判据，
                // 「历史上调过工具名」≠「本轮成功提交」，骗过检查后卡永驻 running）。
                // 确定态（done/archived/blocked/failed，TaskStatus 全集见 src/domain/types.ts）→ 防御日志 skip：
                // blocked 上再 block 抛非法转换；failed 交调度器重派，不做 violation block。
                // 非确定态（running/ready/todo/triage）→ protocol_violation 流程（证据链保留）。
                const fresh = await this.kanban.snapshot();
                const cur = fresh.tasks.get(taskId);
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
                            await this.kanban.blockTask(taskId, 'model-unavailable: turn aborted (' + detail + ')。'
                                + describeConfigError(turnInfo.code, turnInfo.message ?? ''), 'system');
                        }
                        else {
                            await this.kanban.failTask(taskId, 'turn-abort: ' + detail, 'system', { infra: cls === 'transient' });
                        }
                    }
                    else {
                        // 协议违规护栏：连续 protocol_violation 阻塞 ≥ maxProtocolViolations（默认 2）后，
                        // 下一次违规直接 gave_up（不再恢复，走 [blocked-final] 证据链抛给主 agent）。任意角色（含 pt/dt）统一。
                        const maxPV = this.configProvider.getEffective().dispatcher?.maxProtocolViolations ?? 2;
                        const priorViolations = fresh.events.filter((e) => e.taskId === taskId && e.kind === 'task/blocked' &&
                            String(e.payload['reason'] ?? '').startsWith('protocol_violation')).length;
                        const finalBlock = priorViolations >= maxPV;
                        const reason = finalBlock
                            ? 'gave_up: protocol_violation after ' + maxPV + ' review cycles without complete/block'
                            : 'protocol_violation: idle without complete/block';
                        await this.kanban.blockTask(taskId, reason, 'system');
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
