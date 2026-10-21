// src/domain/kanban-service.ts
import { isAbsolute } from 'node:path';
import { project, applyTo } from './projection.js';
import { transitionTask } from './state-machine.js';
import { can } from './permissions.js';
import { hasDeliveryEvidence, hasTddDeclaration } from './delivery-evidence.js';
import { validateDelegation } from './delegation.js';
import { missingDeliveryKeys, missingChecklistContractKeys } from './delivery-contract.js';
import { validateReviewEvidence } from './review-evidence.js';
import { resolveChainChecklistContract } from './openspec-checklist.js';
import { resolveTaskParents, nonTerminalSemanticParents } from './task-parents.js';
import { resolveReviewTarget } from './review-target.js';
import { isSafeBranchName } from './gate-policy.js';
import { validateTddPlan } from './tdd-plan.js';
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
/** Preserve Markdown examples while finding the next real section boundary. */
function reviewAdviceSection(body) {
    const wrapped = body.match(/^(`{3,})markdown\n(## 评审遗留建议[^\n]*\n[\s\S]*?)\n\1(?=\n|$)/m);
    if (wrapped)
        return wrapped[2];
    const lines = body.split('\n');
    let start = -1;
    let fence;
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (fence) {
            if (marker && marker[1][0] === fence.character && marker[1].length >= fence.length && !marker[2].trim())
                fence = undefined;
            continue;
        }
        if (marker) {
            fence = { character: marker[1][0], length: marker[1].length };
            continue;
        }
        if (start < 0) {
            if (/^## 评审遗留建议/.test(line))
                start = index;
        }
        else if (/^## /.test(line)) {
            return lines.slice(start, index).join('\n');
        }
    }
    return start < 0 ? undefined : lines.slice(start).join('\n');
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
/** 同一任务执行闸打回上限（累计计数）：超过后 blockTask 转人工。
 * gate fail 不走 failTask、attempts 不递增（仅会话死亡路径 +1），故按 gate-failed 事件数自建计数。
 * **环境类失败不消耗预算**（走 task/gate-skipped，天然不增长本计数），故 3 次全部留给真实失败。 */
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
    /** Execution guards require a synchronous read of persisted task state. */
    snapshotSync() {
        return project(this.store.readAllSync());
    }
    store;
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
    // 评审证据核验钩子（PR2，非阻塞）：仅 DT 卡 complete 时调用，结果只发 review/evidence-check 事件留痕
    // （differs/could-not-replay 不阻塞 complete、不改 verdict——转人工信号走事件流）。
    evidenceCheckHook = null;
    // OpenSpec checklist 生命周期闸钩子（独立单槽，不覆盖 gateHook）：D/DT/W3 complete 前只读核对
    // 真实 tasks.md。ok=false 或 hook 异常 → task/blocked + 拒绝 complete；legacy → 兼容放行留痕；null=不适用。
    checklistLifecycleHook = null;
    constructor(store, getKbUrlBase) {
        this.store = store;
        this.getKbUrlBase = getKbUrlBase ?? null;
        // 同步重投影，消除"构造后立即调用基于空状态"的竞态
        this.state = project(store.readAllSync());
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
    async emitBatch(build) {
        let emitted = null;
        const pending = this.emitQueue.then(async () => {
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
    async createChain(input, actor) {
        if (!can('create-chain', actor, null))
            throw new Error('permission denied');
        // 工具边界硬拦：空标题链不得入库
        if (!input.title || !input.title.trim())
            throw new Error('title required');
        const chain = { id: nid('ch'), title: input.title, status: 'planning', rootTaskId: null, specCardId: null, ownerSessionId: input.ownerSessionId, workspaceDir: input.workspaceDir ?? null, checklistContractVersion: input.checklistContractVersion === 1 ? 1 : null, capabilities: input.capabilities ?? null, createdAt: Date.now() };
        await this.emit({ chainId: chain.id, taskId: null, kind: 'chain/created', payload: { ...chain }, author: actor, at: Date.now() });
        return chain;
    }
    async createSpecCard(chainId, sections, actor, targetBranch, tddPlan, baseline) {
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
        const card = {
            id: nid('sc'), chainId, status: 'draft', sections, attachments: [], targetBranch: branch,
            tddPlan: declaredPlan,
            baselineRef: baseline?.ref ?? null,
            baselineSha: baseline?.sha ?? null,
            rawDialogueRef: null, approvedAt: null, approvedBy: null,
        };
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
    async approveSpecCard(cardId, actor) {
        if (!can('spec-approve', actor, null))
            throw new Error('permission denied');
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
        const parents = input.parents && input.parents.length > 0
            ? input.parents
            : resolveTaskParents(this.state.tasks.values(), input.chainId, input.assignee, input.mode);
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
        if (!can('complete', actor, t, opts))
            throw new Error('permission denied');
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
        if (t.assignee === 'd' && t.mode === 'execute' && actor !== 'human' && !hasTddDeclaration(handoff)) {
            throw new Error('tdd declaration required: D(execute) complete must carry tdd = { test_files: [...] } or tdd = { skipped: { reason } }');
        }
        // delegation 闸（L2 领域层）：delegation 为可选字段——D 卡不带它 → 不阻断；一旦提供即严格校验
        // （不分角色，fail-closed，不静默忽略）。工具层 schema（L1）已在边界拦结构错（对象/必填/未声明键），
        // 此处补 DSH schema 表达不了的值域与语义（非负整数下界、reason 非空、未声明键兜底直调路径）。
        // 不合规 → 先 task/blocked 留痕再抛错（对齐上方 delivery/checklist_contract 的 emit+throw 模式）。
        {
            const delegationRaw = (handoff.metadata ?? {})['delegation'];
            if (delegationRaw !== undefined) {
                const errs = validateDelegation(delegationRaw);
                if (errs.length > 0) {
                    const reason = 'delegation invalid: ' + errs.join('; ');
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason }, author: 'system', at: Date.now() });
                    throw new Error(reason);
                }
            }
        }
        // 评审证据闸：PT/DT 完成必须带机械校验合法的 review_evidence（缺证据拒绝 pass）。
        // human 为信任锚（GUI 强制收尾）可豁免。
        if ((t.assignee === 'pt' || t.assignee === 'dt') && actor !== 'human') {
            if (t.assignee === 'dt' && t.mode === 'review-impl' && this.state.chains.get(t.chainId)?.checklistContractVersion === 1) {
                const resolved = resolveChainChecklistContract(this.state, t.chainId);
                if (resolved.kind === 'invalid') {
                    const reason = 'checklist contract invalid: ' + resolved.errors.join('; ');
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason }, author: 'system', at: Date.now() });
                    throw new Error(reason);
                }
            }
            // DT 一致性输入通道（C7）：从 DT 卡 parents（D 交卡/返工卡，返工缺声明时沿 reworkOfTaskId 回溯原 D 卡）解析 D 声明的 tdd.runner。
            const dRunner = t.assignee === 'dt' ? resolveDeclaredRunner(t.parents, this.state.handoffs, this.state.tasks) : null;
            const specCardId = this.state.chains.get(t.chainId)?.specCardId;
            const unavailablePlan = t.assignee === 'dt'
                && (specCardId ? this.state.specCards.get(specCardId)?.tddPlan?.mode : undefined) === 'unavailable';
            const missing = validateReviewEvidence(t.assignee === 'pt' ? 'pt' : 'dt', handoff, t.assignee === 'dt' && this.state.chains.get(t.chainId)?.checklistContractVersion === 1, dRunner, unavailablePlan);
            if (missing.length > 0) {
                throw new Error('review evidence required: ' + missing.join(', '));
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
                await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason: 'delivery required: ' + missing.join(', ') }, author: 'system', at: Date.now() });
                throw new Error('delivery required: ' + missing.join(', '));
            }
        }
        if (t.assignee === 'p' && t.mode === 'openspec') {
            const chain = this.state.chains.get(t.chainId);
            if (!chain)
                throw new Error('unknown chain: ' + t.chainId);
            const missing = missingChecklistContractKeys(chain, handoff);
            if (chain.checklistContractVersion === 1 && missing.length > 0) {
                await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason: 'checklist_contract required: ' + missing.join(', ') }, author: 'system', at: Date.now() });
                throw new Error('checklist_contract required: ' + missing.join(', '));
            }
            if (chain.checklistContractVersion !== 1 && !this.state.events.some((event) => event.chainId === t.chainId && event.kind === 'chain/checklist-legacy')) {
                await this.emit({ chainId: t.chainId, taskId, kind: 'chain/checklist-legacy', payload: {}, author: 'system', at: Date.now() });
            }
        }
        // v2 断代：w:file 交付键随旧 w1 预取阶段移除，manifest 校验块同步删除
        // （validatePrefetchManifest 仍保留于 prefetch-manifest.ts，供清单 schema 校验复用）。
        // 执行闸：hook 由装配层注入（gate-policy 派生前置门 + 宿主 ShellExecutor 真执行 + 日志闸降级留痕），
        // 三态语义：null=silent-skip（不适用，零事件）；{skipped}=alarm-skip（legacy/核验不可得/**环境类**，
        // **不计入 bounces 预算**——走 task/gate-skipped，天然不增长下面的计数）；
        // {ok}=执行闸裁决（fail 计入 bounces）。**无 human 豁免**（2026-09-02 决议收紧）；
        // ok=false → gate-failed 事件 + 拒绝 complete（卡留 running，throw 经工具边界回 D 会话）；
        // 累计打回 ≥MAX_GATE_BOUNCES → blockTask 转人工（防同会话无限循环；人工 unblock 不重置计数——语义取舍见台账）。
        if (this.gateHook) {
            const verdict = await this.gateHook(t, handoff);
            if (verdict !== null) {
                if ('skipped' in verdict) {
                    // 警报放行：留痕后照常 completed（④ 诚实纯文档场景不被打扰，谎报由 DT/人工下游兜底）
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/gate-skipped', payload: { reason: verdict.reason }, author: 'system', at: Date.now() });
                }
                else {
                    await this.emit({ chainId: t.chainId, taskId, kind: verdict.ok ? 'task/gate-passed' : 'task/gate-failed',
                        payload: { detail: verdict.detail }, author: 'system', at: Date.now() });
                    if (!verdict.ok) {
                        const bounces = this.state.events.filter((e) => e.taskId === taskId && e.kind === 'task/gate-failed').length;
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
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason: verdict.reason }, author: 'system', at: Date.now() });
                    throw new Error(verdict.reason);
                }
                else if (verdict.validator) {
                    await this.emit({ chainId: t.chainId, taskId, kind: 'task/checklist-validated', payload: { validator: verdict.validator }, author: 'system', at: Date.now() });
                }
            }
        }
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/completed', payload: { ...handoff }, author: actor, at: Date.now() });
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
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/blocked', payload: { reason }, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
    }
    async unblockTask(taskId, reason, actor) {
        const t = this.state.tasks.get(taskId);
        if (!t)
            throw new Error('unknown task: ' + taskId);
        if (!can('unblock', actor, t))
            throw new Error('permission denied');
        const why = reason.trim();
        if (!why)
            throw new Error('reason required');
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/unblocked', payload: { reason: why }, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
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
        await this.emit({ chainId: t.chainId, taskId, kind: 'task/archived', payload: {}, author: actor, at: Date.now() });
        return this.state.tasks.get(taskId);
    }
    /** 仅 draft 规格卡可挂附件（V 挂清单附件（/openspec: 建链）/ human GUI 上传）。 */
    async addSpecCardAttachment(cardId, attachment, actor) {
        const card = this.state.specCards.get(cardId);
        if (!card)
            throw new Error('unknown spec card: ' + cardId);
        if (!can('spec-attach', actor, null))
            throw new Error('permission denied');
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
                    batch.push({ chainId: task.chainId, taskId: task.id, kind: 'task/blocked', payload: { reason: 'waived-rework-closed' }, author: 'system', at: Date.now() });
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
                TARGET_BRANCH: spec?.status === 'approved' ? spec.targetBranch ?? marker('TARGET_BRANCH') : marker('TARGET_BRANCH'),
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
