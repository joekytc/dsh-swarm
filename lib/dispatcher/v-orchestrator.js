import { randomUUID } from 'node:crypto';
import { handleReviewCompletion } from './review-convergence.js';
import { resolveTaskParents } from '../domain/task-parents.js';
import { missingParentDelivery } from '../domain/delivery-contract.js';
import { buildRepoSlug } from '../domain/memory.js';
import { toolArgs, toolName, replayModel, turnEndOf } from './session-events.js';
import { classifyTurnError, describeConfigError } from './agent-runner.js';
import { formatTddPlanFull } from '../domain/tdd-plan.js';
import { getVAgent, sessionEventsOf } from './v-session.js';
import { R20_PHASE_EXPECT, R20_PHASE_ORDER, buildPhaseInstruction, extractPtPassSuggestions, extractPtReason, formatIssues, isVoidReview, } from './phase-model.js';
/** 会话最近一轮 turn/end 的错误（非 error 收场返回 null）；配置类判定统一走 classifyTurnError。 */
function lastTurnErrorOf(agent) {
    const events = sessionEventsOf(agent);
    for (let i = events.length - 1; i >= 0; i--) {
        const info = turnEndOf(events[i]);
        if (!info)
            continue;
        return info.kind === 'error' ? { code: info.code, message: info.message ?? '' } : null;
    }
    return null;
}
const SEVERITY_RANK = { low: 0, medium: 1, high: 2, critical: 3 };
const EXCLUSIVE_CONSTRAINTS = ['不加轮询', '定时器', '构建受限时用项目既有静态检查'];
/** 非阻塞建议只留 severity >= medium；两条独有约束无论级别保留。 */
function filterNonBlockingSuggestions(issues) {
    return issues.filter((issue) => {
        const text = [issue.title, issue.problem, issue.detail, issue.suggestion, issue.fix, issue.basis].filter(Boolean).join(' ');
        if (EXCLUSIVE_CONSTRAINTS.some((needle) => text.includes(needle)))
            return true;
        return SEVERITY_RANK[issue.severity] >= SEVERITY_RANK['medium'];
    });
}
export class VOrchestrator {
    ctx;
    kanban;
    agents;
    configProvider;
    orchestrations;
    wiki;
    defaultModel;
    constructor(ctx, kanban, agents, configProvider, orchestrations, wiki, defaultModel) { this.ctx = ctx; this.kanban = kanban; this.agents = agents; this.configProvider = configProvider; this.orchestrations = orchestrations; this.wiki = wiki; this.defaultModel = defaultModel; }
    currentPhase(chainId) {
        let o = this.orchestrations.get(chainId);
        if (!o) {
            o = { chainId, phase: 'p', sessionId: null, waitingOn: null };
            this.orchestrations.set(chainId, o);
        }
        return o;
    }
    /** stall 自动再唤醒上限（同一阶段连续零产出 → 自动重试 ≤3 次，间隔递增）后放弃并显形。 */
    static STALL_REWAKE_LIMIT = 3;
    /** stall 再唤醒基础延迟（按 stallCount 倍增：5s/10s/15s），给瞬时故障/采样波动恢复窗口。 */
    static STALL_REWAKE_DELAY_MS = 5_000;
    rewakeTimers = new Map();
    /** 已写能力缺失留痕的链（同进程只写一次，防每轮唤醒重复事件）。 */
    capabilityAlarmed = new Set();
    /** 同链 wakeV 并发防护：在途时后续唤醒合并为 pending，完成后补跑一次（事件不丢）。 */
    waking = new Set();
    pendingWake = new Set();
    /** orchestration 变更回调（dispatcher 注入 saveOrchs）——stall re-wake 路径绕过
     *  EventWaker，其 stallCount/phase 变化需自行落盘，防重启丢重试进度。 */
    onOrchChange;
    async wakeV(chainId) {
        if (this.waking.has(chainId)) {
            this.pendingWake.add(chainId);
            return;
        }
        this.waking.add(chainId);
        try {
            await this.wakeVInner(chainId);
        }
        finally {
            this.waking.delete(chainId);
            if (this.pendingWake.delete(chainId)) {
                queueMicrotask(() => { this.wakeV(chainId).catch(() => { }); });
            }
        }
    }
    /** stall 自动再唤醒（≤3 次）。同链 pending 幂等；建卡成功（stallCount=0）后到期的
     *  re-wake 自动作废（回调内按 stallCount 判空跳过）。 */
    scheduleRewake(chainId, stallCount) {
        if (this.rewakeTimers.has(chainId))
            return;
        const delay = VOrchestrator.STALL_REWAKE_DELAY_MS * stallCount;
        const timer = setTimeout(() => {
            this.rewakeTimers.delete(chainId);
            const orch = this.orchestrations.get(chainId);
            if (!orch || (orch.stallCount ?? 0) === 0)
                return; // 已建卡成功 → 作废
            this.wakeV(chainId).catch((err) => console.error('[dsh-swarm][debug] stall re-wake failed chain=' + chainId + ': ' + String(err)));
        }, delay);
        this.rewakeTimers.set(chainId, timer);
    }
    /** 清理待触发的 re-wake 定时器（插件 dispose 时调用）。 */
    dispose() {
        for (const t of this.rewakeTimers.values())
            clearTimeout(t);
        this.rewakeTimers.clear();
    }
    /** 链级看门狗（Dispatcher，防线①）探针：编排 entry；无 entry 返回 null。 */
    orchestrationOf(chainId) {
        return this.orchestrations.get(chainId) ?? null;
    }
    /** 链级看门狗探针：该链是否有在途唤醒 / 待补跑唤醒 / 待触发再唤醒——任一为真视为「有人在管」。 */
    isWakeInFlight(chainId) {
        return this.waking.has(chainId) || this.pendingWake.has(chainId) || this.rewakeTimers.has(chainId);
    }
    /** 链级看门狗重唤醒入口（Dispatcher 防线①）：复用 wakeV（同链并发合并/补跑幂等内建）。 */
    wake(chainId) {
        return this.wakeV(chainId);
    }
    async wakeVInner(chainId) {
        const orch = this.currentPhase(chainId);
        if (orch.phase === 'summary')
            return; // 链收尾由领域完成规则与人工确认后的 merge gate 产生
        const state = await this.kanban.snapshot();
        const chain = state.chains.get(chainId);
        if (!chain)
            throw new Error('unknown chain: ' + chainId);
        const specCard = chain.specCardId ? state.specCards.get(chain.specCardId) : null;
        if (chain.status === 'completed' || chain.status === 'aborted' || chain.status === 'blocked')
            return;
        // 旧链/手工建链无建链快照：留痕并按 local 继续，角色与闸不再探测。
        if (!chain.capabilities && !this.capabilityAlarmed.has(chainId)) {
            this.capabilityAlarmed.add(chainId);
            console.warn('[dsh-swarm] alarm-skip:capabilities-missing chain=' + chainId + ' — 按 local 处理');
            await this.kanban.noteCapabilityMissing(chainId);
        }
        // 2026-09-15 恢复能力：人工恢复（chain/reopened）后重置 V 内建 stall 计数——每个恢复事件只消费一次
        //（不可每轮无条件清零，否则 stall 计数失效、[create-failed] 永不触发）。给足重试额度，避免因历史
        // stallCount 残留立即再撞上限（LRN-20260902-002：事件永不再来=永久停滞）。
        const lastReopen = [...state.events].reverse().find((e) => e.kind === 'chain/reopened' && e.chainId === chainId);
        if (lastReopen && lastReopen.seq > (orch.reopenConsumedSeq ?? -1)) {
            orch.stallCount = 0;
            orch.reopenConsumedSeq = lastReopen.seq;
        }
        // 阻塞复核 pass（全量阻塞恢复）：链上有 status=blocked 且尚无 [blocked-review] 复核评论的任务
        // → 向 V 发一轮阻塞复核（本轮 V 唯一动作），V 用 kanban_comment 以 [blocked-review] 开头逐一
        // 评论给方向后待命；无此类任务则正常推进。扩展为所有 blocked（含 kb-insufficient 等），
        // 幂等由 hasBlockReview 保证（每次阻塞至多一轮复核评论，blocked→unblocked→再 blocked
        // 因新 block 事件 seq 更新才重新评论）。置于阶段门控之前：即使规格卡未批准（planning/draft），
        // 阻塞也可复核（恢复不依赖批准）。
        const blockedReview = [...state.tasks.values()].filter((t) => {
            if (t.chainId !== chainId || t.status !== 'blocked')
                return false;
            return !this.hasBlockReview(state, t);
        });
        if (blockedReview.length > 0) {
            const agent = await getVAgent({ ctx: this.ctx, kanban: this.kanban, agents: this.agents, configProvider: this.configProvider, defaultModel: this.defaultModel, wiki: this.wiki }, orch);
            const taskList = blockedReview.map((t) => {
                const lastBlock = [...state.events].reverse().find((e) => e.taskId === t.id && e.kind === 'task/blocked');
                return `${t.id} ${t.assignee}/${t.mode} blocked (reason: ${String(lastBlock?.payload['reason'] ?? '')})`;
            }).join('\n');
            const context = [
                '# V 编排轮次（阻塞复核）',
                `chain=${chainId}`,
                '## 阻塞任务',
                taskList,
                '## 立即动作（本轮唯一任务）',
                '对上述每个阻塞任务调用 kanban_comment 评论，正文以 [blocked-review] 开头给出协调方向：阻塞原因 + 阶段应交付 + 建议修复方向。',
                'gave_up 任务说明链路已停止，建议查看对应 [blocked-final] 证据链（block 时间线 + 复核/评论时间线 + 最终原因），给出终态解释。',
                '规则：只评论、不建卡、不改任务状态；已有 [blocked-review] 评论的任务不要重复评论。',
            ].join('\n\n');
            agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: context }], source: { kind: 'user' } });
            await agent.whenIdle();
            return; // 本轮 V 唯一动作是阻塞复核，不再推进阶段
        }
        // 阶段门控：V 仅规格卡 approved（链 executing）后才行动（从 p 起跑建执行链卡）；
        // draft/planning 时 V 待命，等 spec-card/approved 事件唤醒（event-waker 已订阅）。
        const approved = chain.status === 'executing' && specCard?.status === 'approved';
        if (!approved)
            return;
        // 阶段推进循环（举一反三）：跳过已完成（终态卡）阶段，
        // 停在需要建卡的阶段建卡并推进；避免「推进 phase 后不建下一卡」造成的流水线停滞。
        for (;;) {
            // 阶段门控（每轮按当前 phase 重查）：V 仅 approved 后行动（chain/executing 已确认）。
            const approvedHere = chain.status === 'executing' && specCard?.status === 'approved';
            if (!approvedHere)
                return;
            // pt 按需跳过：P 交付 pt_decision.needed=false → 不进 PT，直接推进 w2；needed=true/缺失 → 建 PT 卡。
            // 判定输入 = P(openspec) 卡的完成交接 metadata.pt_decision（V 只执行建卡、不自行判断）。
            // 仅当链上尚无 PT 卡（首次进入）时判定；已有 PT 卡（在途/终态，含复审卡）不再判定，
            // 由下方评审卡 completed 分流处理（pass→推进 / fail→返工），避免复审被误跳过。
            if (orch.phase === 'pt') {
                const fresh = await this.kanban.snapshot();
                const hasPtCard = [...fresh.tasks.values()].some((t) => t.chainId === chainId && t.assignee === 'pt' && t.mode === 'review-plan' && !isVoidReview(t, fresh.events));
                if (!hasPtCard) {
                    // 取「最新」P(openspec) 卡判定（at(-1)）：原 P(done) + 返工 P(blocked) 并存时，
                    // 首卡 find 会误取已 done 的原 P → 闸漏拦。最新卡为准，防 P blocked 时仍建 PT。
                    const pTask = [...fresh.tasks.values()]
                        .filter((t) => t.chainId === chainId && t.assignee === 'p' && t.mode === 'openspec')
                        .at(-1);
                    // 阻塞闸（修复 P blocked 时仍建 PT）：P(openspec) 未 done（blocked/running/failed/todo）时，
                    // 无计划产物可评审，盲目建 PT 只会空转浪费 token。此时把阻塞/未完成状态提给主 agent
                    // （system 评论，含 kb-insufficient 等 reason），等 P 恢复 done 后再建 PT。
                    if (pTask && pTask.status !== 'done' && pTask.status !== 'archived') {
                        if (pTask.status === 'blocked') {
                            const lastBlock = [...fresh.events].reverse().find((e) => e.taskId === pTask.id && e.kind === 'task/blocked');
                            const reason = lastBlock ? String(lastBlock.payload['reason'] ?? '') : '';
                            await this.kanban.comment(pTask.id, `[blocked-p] P 任务 ${pTask.id} 处于 blocked，暂不创建 PT 卡（避免无产物空转）。阻塞原因：${reason || '(未知)'}。请主 agent 处理后 unblock，P 恢复 done 后再评审。`, 'system');
                        }
                        return; // 等 P 终态（不建 PT、不推进 phase）
                    }
                    const pHandoff = pTask ? fresh.handoffs.get(pTask.id) : null;
                    const decision = pHandoff?.metadata?.['pt_decision'];
                    if (decision && decision.needed === false) {
                        orch.phase = this.advance(orch.phase);
                        orch.waitingOn = 'task/completed';
                        continue;
                    }
                }
            }
            const expect = R20_PHASE_EXPECT[orch.phase];
            if (expect === null)
                return; // summary：不再建卡
            const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
            const terminal = ['done', 'archived'];
            // 评审阶段（pt/dt）：已完成评审卡按 verdict 分流——
            //   pass → recordReview(passed)+推进下一阶段；fail → recordReview(failed)+返工（新评审卡）或超限 gave-up。
            if (orch.phase === 'pt' || orch.phase === 'dt') {
                const reviewCards = chainTasks.filter((t) => t.assignee === expect.assignee && t.mode === expect.mode && !isVoidReview(t, state.events));
                const latest = reviewCards.at(-1);
                if (latest && !terminal.includes(latest.status))
                    return; // 有在途评审卡 → 待命
                if (latest && terminal.includes(latest.status)) {
                    const outcome = await handleReviewCompletion({ kanban: this.kanban, configProvider: this.configProvider }, chainId, orch, latest, state);
                    if (outcome === 'advanced') {
                        orch.phase = this.advance(orch.phase);
                        orch.waitingOn = 'task/completed';
                        continue; // pass：推进 phase 后继续循环建下一阶段卡
                    }
                    return; // rework/gave-up：phase 不变，等返工链（不推进）
                }
                // 无评审卡 → 建卡（走下方通用建卡路径，但建卡后不推进 phase）
            }
            // 幂等：当前 phase 期望卡（R20_PHASE_EXPECT 匹配 assignee+mode）已存在且未终态 → 不重复建卡直接待命
            // （防插件重启后重复建卡、V 一轮连发多卡）。
            const existing = chainTasks.find((t) => t.assignee === expect.assignee && t.mode === expect.mode && !isVoidReview(t, state.events));
            if (existing && !terminal.includes(existing.status))
                return;
            // 仅当当前 phase 的 (assignee,mode) 在整个阶段序列唯一时，"已终态 existing 卡 = 本阶段自己的卡已完成"
            // 才成立；w2/w3 同为 (w,kb) 时 existing 可能是上一阶段（w2）的卡，不能据此推进（否则 w3 被误跳过）。
            const sameExpectCount = R20_PHASE_ORDER.filter((p) => {
                const e = R20_PHASE_EXPECT[p];
                return e !== null && e.assignee === expect.assignee && e.mode === expect.mode;
            }).length;
            if (existing && terminal.includes(existing.status) && sameExpectCount === 1) {
                // 该阶段工作已完成但 phase 未推进（firstMatch 历史缺陷等）→ 直接推进并继续循环建下一阶段卡
                orch.phase = this.advance(orch.phase);
                orch.waitingOn = 'task/completed';
                continue;
            }
            // 语义父任务：从链上已终态任务推断当前阶段的输入来源（如 pt→p、w2→p、d→w2、dt→d），
            // 使 V 建卡显式携带 parents；即便 V 漏填，createTask 兜底也会自动补上（双保险）。
            const parents = resolveTaskParents(state.tasks.values(), chainId, expect.assignee, expect.mode);
            // 前置校验（上游对下游负责，举一反三）：建下游卡前确认各语义父卡已交付其阶段关键交付物
            // （如 D 依赖 W2 的 kb_url+page_path）。父卡能到此步必然终态（done/archived）——completeTask
            // 交付契约闸已对所有 actor（含 human 强制收尾）在完成时拦截（缺交付物会先被标 blocked，
            // 不会被 resolve 成父卡），故此处仅剩 legacy（改闸前已落盘的 done-but-missing）。done 不可变、
            // 不能重标 blocked，发 system 评论记录断裂并停住：不建下游卡、不推进 phase，避免拖到下游执行时才报错。
            // 透传当前 baseUrl（local 模式为 '' → strict local 分支认可 kb_url="" 交付）；
            // wikiVault?. 防护测试 stub（getEffective() 返回 {} 时回退 undefined=宽松，行为同旧）。
            const missingParents = missingParentDelivery(state, parents, this.configProvider.getEffective().wikiVault?.baseUrl);
            if (missingParents.length > 0) {
                for (const mp of missingParents) {
                    await this.kanban.comment(mp.taskId, `[delivery-required] 上游 ${mp.assignee}/${mp.mode} 缺关键交付物：${mp.missing.join(', ')}，下游 ${expect.assignee}/${expect.mode} 卡未创建，请补交交付物或人工处理。`, 'system');
                }
                return;
            }
            // PT 阶段注入 P 判定需要计划评审的理由（供 V 写入 PT 卡 body 引用评审上下文）
            const ptReason = orch.phase === 'pt' ? extractPtReason(state, chainId) : '';
            // 2026-09-03 P/PT 定位决议：D 卡创建上下文注入 PT pass 留档的非阻塞建议（评审遗留建议随卡传递）。
            const ptSuggestions = orch.phase === 'd'
                ? filterNonBlockingSuggestions(extractPtPassSuggestions(state, chainId))
                : [];
            // KB 页路径规则（W2/W3 wiki_write pagePath 确定性下发）——repoSlug 由链 workspaceDir 派生，
            // V 不需计算，直接把路径模板写入建卡 context；链无 workspaceDir 时注入空串（不拦截建卡）。
            const pagePrefix = this.configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/';
            const kbPageRoot = chain?.workspaceDir ? `${pagePrefix}${buildRepoSlug(chain.workspaceDir)}` : null;
            const context = [
                '# V 编排轮次（逐阶段创建）',
                `chain=${chainId} phase=${orch.phase}`,
                `NEXT_TASK_ASSIGNEE=${expect.assignee} MODE=${expect.mode}`,
                `PARENT_DEPS=${parents.length > 0 ? parents.join(',') : '(无)'}`,
                // D 阶段额外注入 testing 段（执行指令依赖 solution/testing）；附件 ref 供 V 取真实仓库路径写 TARGET_REPO；
                // target_branch 值随卡下发（D 卡 body 的 TARGET_BRANCH 必须逐字回显，与 TARGET_REPO 同款载体闭环）
                specCard ? `## 规格卡\n${specCard.sections.problem}\n${specCard.sections.solution}${orch.phase === 'd' ? '\n' + specCard.sections.testing : ''}\n附件：${specCard.attachments.map((a) => `${a.kind}:${a.ref}`).join(' | ') || '(无)'}${orch.phase === 'd' && specCard.targetBranch ? `\n目标分支 target_branch：${specCard.targetBranch}（D 卡 body 的 TARGET_BRANCH 必须逐字回显此值，禁止改写/猜测）` : ''}` : '',
                // TDD 计划：V 只转写，不改写；D 卡 body 携带机械键值供 D 逐字执行与闸核对
                (orch.phase === 'd' && specCard?.tddPlan
                    ? [
                        formatTddPlanFull(specCard.tddPlan),
                        'D 卡 body 必须逐字写：TDD_MODE=<mode>；docsOnly 再写 TDD_DOCS_ONLY=true；existingRunner 再写 TDD_RUNNER / TDD_COMMAND / TDD_SOURCE / TDD_TEST_PATTERN；plan 模式再写 TDD_RUNNER / TDD_COMMAND / TDD_SOURCE / TDD_TEST_FILES / TDD_BOOTSTRAP；unavailable 再写 TDD_REASON / TDD_EVIDENCE。禁止改写、补全或猜测命令。',
                    ].join('\n')
                    : ''),
                '## 当前任务\n' + [...state.tasks.values()].filter((t) => t.chainId === chainId)
                    .map((t) => {
                    const lastBlock = [...state.events].reverse().find((e) => e.taskId === t.id && e.kind === 'task/blocked');
                    const reason = t.status === 'blocked' && lastBlock ? ` (${String(lastBlock.payload['reason'] ?? '')})` : '';
                    return `${t.id} ${t.assignee}/${t.mode} ${t.status}${reason}`;
                }).join('\n'),
                ((orch.stallCount ?? 0) > 0
                    ? `(rewake-nonce: ${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}——系统再唤醒标记，与任务无关，忽略本行)`
                    : ''),
                '## 立即动作（本轮唯一任务）',
                `调用 kanban_create 创建本阶段唯一任务卡：chainId=${chainId}，assignee=${expect.assignee}，mode=${expect.mode}，parents=${JSON.stringify(parents)}，title 自拟（按本阶段语义命名），body 按下述阶段要求撰写。`,
                (kbPageRoot
                    ? `## KB 页路径规则（W2/W3 wiki_write pagePath 固定格式）\n${kbPageRoot}/${chainId}/<新建卡id>.md（repoSlug=${buildRepoSlug(chain.workspaceDir)}，系统由链 workspaceDir 派生；W2/W3 均用本链此规则，禁止自造路径）`
                    : ''),
                buildPhaseInstruction(orch.phase, { chainId: orch.chainId }, this.configProvider.mode),
                (ptReason ? '## P 判定需要计划评审的理由\n' + ptReason : ''),
                (ptSuggestions.length > 0
                    ? '## 评审遗留建议（PT 评审 pass 留档，非阻塞；原文完整复制进 D 卡 body 末尾「评审遗留建议」节，不得删改省略）\n' + formatIssues(ptSuggestions)
                    : ''),
                '规则：只创建一张卡（上一阶段完成事件后才进入下一阶段）；禁止跨阶段并行；禁止自己实现任务；不要调用 kanban_heartbeat/kanban_list 探测（看板状态已在上文给出）。',
            ].join('\n\n');
            let agent = null;
            let turnError = null;
            try {
                agent = await getVAgent({ ctx: this.ctx, kanban: this.kanban, agents: this.agents, configProvider: this.configProvider, defaultModel: this.defaultModel, wiki: this.wiki }, orch);
                agent.followup({ role: 'user', id: randomUUID(), content: [{ type: 'text', text: context }], source: { kind: 'user' } });
                await agent.whenIdle();
            }
            catch (err) {
                // 防线④：异常收场 = 本轮零产出的一种形态（2026-09-04 mtmgp81q：异常逃出本函数
                // 被 dispatcher 吞掉，stall 计数整段被跳过 → 链静默死锁）。在此并入 stall 计数。
                // getVAgent 也纳入——preset mount fail-fast / resume live 冲突等「获取会话失败」
                // 与 turn 执行异常同收场（计 stall → scheduleRewake → 超限 [create-failed] + blockChain）。
                turnError = err;
                console.error('[dsh-swarm][debug] V turn error (treated as zero-output) chain=' + chainId + ' phase=' + orch.phase + ': ' + String(err));
            }
            // 配置错 fail-fast（P0-4）：模型/effort/模板变量错误重派必撞同一错误——本轮直接链级 block，
            // 不重试、不 rewake；transient/unknown 仍走下方既有 stall 路径。
            const turnAbort = turnError
                ? { code: turnError.code ?? null, message: String(turnError) }
                : agent ? lastTurnErrorOf(agent) : null;
            const configError = turnAbort && classifyTurnError(turnAbort.code, turnAbort.message) === 'config' ? turnAbort : null;
            if (configError) {
                const detail = (configError.code ?? 'UNKNOWN') + ': ' + (configError.message || 'unknown turn error');
                console.error('[dsh-swarm][debug] V config error (fail-fast) chain=' + chainId + ' phase=' + orch.phase + ': ' + detail);
                const pending = this.rewakeTimers.get(chainId);
                if (pending) {
                    clearTimeout(pending);
                    this.rewakeTimers.delete(chainId);
                }
                try {
                    await this.kanban.blockChain(chainId, `[config-error] 阶段 ${orch.phase} 编排会话 turn 中止（配置类，已停止重试）: ${detail}。`
                        + describeConfigError(configError.code, configError.message));
                }
                catch (err) {
                    console.error('[dsh-swarm][debug] blockChain failed chain=' + chainId + ': ' + String(err));
                }
                return;
            }
            // 建卡数量硬闸：本轮只允许一张期望匹配卡推进 phase——取第一张匹配卡，其余建卡不推进
            // （提取 kanban_create 调用；假实现从会话事件取，真实实现同名）。
            // session.events 条目形态为 {type, data:{name, arguments}}，name 在 data 下且
            // arguments 是 JSON 字符串——统一经 toolName/toolArgs（src/dispatcher/session-events.ts）读取。
            // 宿主形态防御：session.events 缺失（undefined/非数组）时 console.error 留痕（含
            // chainId/phase/sessionId），随零产出语义计 stall——非静默，但不崩（诊断仅在缺失时打）。
            if (!turnError && agent !== null && !Array.isArray(agent.session?.events) && typeof agent.session?.snapshotEvents !== 'function') {
                console.error('[dsh-swarm][debug] 宿主会话事件缺失（形态异常），按零产出处理 chain=' + chainId + ' phase=' + orch.phase + ' sessionId=' + String(orch.sessionId));
            }
            const creates = turnError || !agent
                ? []
                : sessionEventsOf(agent).filter((e) => toolName(e) === 'kanban_create');
            const firstMatch = creates.find((e) => {
                const a = toolArgs(e);
                return a.assignee === expect.assignee && a.mode === expect.mode;
            });
            // 建卡失败防护：V 本轮未产生期望卡（assignee+mode 不匹配）→ 记 stall 轮次并自动再唤醒
            // 重试（≤3 次，间隔 5s/10s/15s 递增——覆盖采样波动/瞬时故障，2026-09-02 倒计时链实测：V 首轮
            // 只出文本不调工具、第二轮重放即正常建卡）；超过上限 → 放弃：在链上锚点卡（最近终态卡，无则
            // 最新卡）发 [create-failed] system 评论显形（幂等：已有该评论则不再发）+ blockChain 链级终态
            // blocked（防线A：零任务链也有数据侧终态，人工恢复=删链重跑）。零任务无锚点可评论 →
            // 落 console.error（无任务卡载体，auditWarning 语义不符不用），orchestration.json 已留 stallCount。
            if (!firstMatch) {
                // 2026-09-22：标记集扩展 from-security-guard（安全护栏合成拒答与语义缓存同族——
                // guard 拒答被语义缓存收录后，语义相近的新任务 prompt 全部命中回放）。
                const guardReplay = !turnError && agent !== null && sessionEventsOf(agent).some((e) => replayModel(e) === 'from-cache' || replayModel(e) === 'from-security-guard');
                if (guardReplay) {
                    console.error('[dsh-swarm][debug] V turn synthesized by gateway (from-cache/from-security-guard, usage=0) chain=' + chainId + ' phase=' + orch.phase + ' — 缓存/护栏污染嫌疑，按零产出计 stall');
                }
                orch.stallCount = (orch.stallCount ?? 0) + 1;
                if (orch.stallCount > VOrchestrator.STALL_REWAKE_LIMIT) {
                    const anchor = chainTasks.filter((t) => terminal.includes(t.status)).at(-1) ?? chainTasks.at(-1);
                    if (anchor) {
                        if (!state.events.some((e) => e.taskId === anchor.id && e.kind === 'task/commented' && String(e.payload['body'] ?? '').startsWith('[create-failed]'))) {
                            await this.kanban.comment(anchor.id, `[create-failed] 阶段 ${orch.phase} 连续 ${orch.stallCount} 轮建卡未产生期望卡（assignee=${expect.assignee}, mode=${expect.mode}，已自动重试 ${VOrchestrator.STALL_REWAKE_LIMIT} 次）。请检查工具 schema/模型输出后人工处理。`, 'system');
                        }
                    }
                    else {
                        console.error(`[dsh-swarm][debug] V create-failed (zero tasks, no anchor card to comment): chain=${chainId} phase=${orch.phase} stallCount=${orch.stallCount} — 已置链级 blocked（防线A）`);
                    }
                    // 防线A：超限不再只显形评论——零任务链从此有数据侧终态（人工恢复=删链重跑）
                    try {
                        await this.kanban.blockChain(chainId, `[create-failed] 阶段 ${orch.phase} 连续 ${orch.stallCount} 轮建卡未产生期望卡（assignee=${expect.assignee}, mode=${expect.mode}），已自动重试 ${VOrchestrator.STALL_REWAKE_LIMIT} 次`);
                    }
                    catch (err) {
                        console.error('[dsh-swarm][debug] blockChain failed chain=' + chainId + ': ' + String(err));
                    }
                    this.onOrchChange?.();
                    return;
                }
                this.scheduleRewake(chainId, orch.stallCount);
                this.onOrchChange?.();
                return;
            }
            orch.stallCount = 0;
            this.onOrchChange?.();
            if (firstMatch) {
                // 评审阶段（pt/dt）：建卡后不推进 phase（等评审 verdict 分流，pass 才推进）；
                // 普通阶段：建卡后推进 phase（生产上由 task/completed 事件串行唤醒下一阶段）。
                if (orch.phase !== 'pt' && orch.phase !== 'dt') {
                    orch.phase = this.advance(orch.phase);
                }
                orch.waitingOn = 'task/completed';
            }
            // 建卡后停止本轮，等本阶段完成事件推进下一阶段（不跨阶段并行建卡）
            return;
        }
    }
    /** 阻塞复核幂等判定：任务最近一次 task/blocked 之后已存在 [blocked-review] 开头的评论。
     *  注：at 为 Date.now() 毫秒精度，block 与评论可能同毫秒（测试/快路径实测碰撞）→ 用 seq 比较（确定性）。 */
    hasBlockReview(state, t) {
        const lastBlockSeq = [...state.events].reverse().find((e) => e.taskId === t.id && e.kind === 'task/blocked')?.seq ?? -1;
        return state.events.some((e) => e.taskId === t.id && e.kind === 'task/commented' && e.seq > lastBlockSeq &&
            String(e.payload['body'] ?? '').startsWith('[blocked-review]'));
    }
    advance(phase) {
        const i = R20_PHASE_ORDER.indexOf(phase);
        return R20_PHASE_ORDER[Math.min(i + 1, R20_PHASE_ORDER.length - 1)];
    }
}
