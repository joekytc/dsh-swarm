import { hasDeliveryEvidence } from './delivery-evidence.js';
/** W3 收尾判据（镜像 kanban-service.completeTask 机械规则，但不含 dEvidenceOk 与链状态要求）：
 *  完成卡为 w+kb、链上无未终态卡、它是最后完成的卡、且链上存在 done 的 D 卡（防 W2 中间态误投）。 */
export function isFinalW3Completion(state, chainId, completedTaskId) {
    if (state.chains.get(chainId)?.status !== 'completed')
        return false;
    const task = state.tasks.get(completedTaskId);
    if (!task || task.chainId !== chainId || task.assignee !== 'w' || task.mode !== 'kb')
        return false;
    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
    if (chainTasks.some((t) => t.status !== 'done' && t.status !== 'archived'))
        return false;
    const completedEvents = state.events.filter((e) => e.chainId === chainId && e.kind === 'task/completed' && e.taskId);
    if (completedEvents.at(-1)?.taskId !== completedTaskId)
        return false;
    return chainTasks.some((t) => (t.mode === 'execute' || t.mode === 'align') && t.status === 'done');
}
function fmtTime(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function strMeta(handoff, key) {
    const v = (handoff?.metadata ?? {})[key];
    return typeof v === 'string' ? v.trim() : '';
}
function reportText(v) {
    return typeof v === 'string' ? v.trim() : '';
}
function reportLines(v) {
    if (!Array.isArray(v))
        return [];
    const out = [];
    for (const item of v) {
        const s = reportText(item);
        if (s)
            out.push(s);
    }
    return out;
}
/** 校验并归一 metadata.report：任一必需字段缺失/形状不符 → null（渲染回退机械格式，绝不渲染半残骨架）。
 *  任务勾选态由 tasks.md 承载，report 不再重复功能清单。 */
export function parseChainReport(raw) {
    if (typeof raw !== 'object' || raw === null)
        return null;
    const r = raw;
    const requirement = reportText(r['requirement']);
    const status = reportText(r['status']);
    const branch = reportText(r['branch']);
    const acceptance = reportText(r['acceptance']);
    const verification = reportText(r['verification']);
    if (!requirement || !status || !branch || !acceptance || !verification)
        return null;
    return { requirement, status, branch, acceptance, verification, leftovers: reportLines(r['leftovers']), todos: reportLines(r['todos']) };
}
/** chain/version-aware 版：report 形状与链版本无关（任务状态统一读 tasks.md）。 */
export function parseChainReportForChain(_state, _chainId, raw) {
    return parseChainReport(raw);
}
/** 人工关注点：TDD 跳过声明、D 证据缺失（链完成门禁拦截）、审计警告状态。 */
function completionAttention(state, chainId, dHandoff) {
    const out = [];
    const tdd = (dHandoff?.metadata ?? {})['tdd'];
    const skipReason = tdd?.skipped && typeof tdd.skipped['reason'] === 'string' ? tdd.skipped['reason'].trim() : '';
    if (skipReason)
        out.push(`TDD 曾跳过：${skipReason}`);
    if (!hasDeliveryEvidence(dHandoff))
        out.push('D 卡缺 git 产物证据，链未自动收链，请人工核对');
    const audit = state.auditWarnings.get(chainId);
    if (audit && !audit.confirmedAt)
        out.push(`审计警告待 GUI 确认（${audit.evidence.length} 条证据）`);
    else if (audit?.confirmedAt)
        out.push(`审计警告已于 ${fmtTime(audit.confirmedAt)} 确认`);
    return out;
}
/** 交付汇报骨架（内容来自 W3 metadata.report，系统只定字段与顺序）。
 *  待办 = report.todos + 机械关注点（TDD 跳过/证据缺失/审计警告不因 W 遗忘而消失）；遗留为空则整节省略。 */
function renderDeliveryReport(chain, chainId, report, wHandoff, attention) {
    const lines = [];
    lines.push(`**【交付汇报】${chain.title}（${chainId}）**`);
    lines.push(`需求：${report.requirement}`);
    lines.push(`状态：${report.status}`);
    lines.push(`分支：${report.branch}`);
    lines.push(`验收：${report.acceptance}`);
    lines.push(`验证：${report.verification}`);
    if (report.leftovers.length > 0) {
        lines.push('遗留（非阻塞）：');
        for (const l of report.leftovers)
            lines.push(`- ${l}`);
    }
    const todos = [...report.todos, ...attention];
    if (todos.length > 0) {
        lines.push('待办：');
        for (const t of todos)
            lines.push(`- ${t}`);
    }
    const kbUrl = strMeta(wHandoff, 'kb_url');
    if (kbUrl)
        lines.push(`KB：${kbUrl}`);
    return lines.join('\n');
}
/** 成功汇报（markdown）。判据不满足（W2 中间态/非 w:kb/非收尾）返回 null。
 *  W3 交接带合法 metadata.report → 交付汇报骨架；否则回退机械格式（旧链兼容）。 */
export function buildCompletionMessage(state, chainId, completedTaskId, now) {
    if (!isFinalW3Completion(state, chainId, completedTaskId))
        return null;
    const chain = state.chains.get(chainId);
    if (!chain)
        return null;
    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
    const wHandoff = state.handoffs.get(completedTaskId);
    const dTask = chainTasks.find((t) => (t.mode === 'execute' || t.mode === 'align') && t.status === 'done');
    const dHandoff = state.handoffs.get(dTask.id);
    const pTask = [...chainTasks].reverse().find((t) => t.assignee === 'p' && t.status === 'done');
    const artifacts = strMeta(pTask ? state.handoffs.get(pTask.id) : undefined, 'artifacts_path');
    const attention = completionAttention(state, chainId, dHandoff);
    const report = parseChainReportForChain(state, chainId, (wHandoff?.metadata ?? {})['report']);
    if (report)
        return renderDeliveryReport(chain, chainId, report, wHandoff, attention);
    const lines = [];
    lines.push(`**【DSH 需求完成】${chain.title}**`);
    lines.push('');
    lines.push(`**完成清单**（${fmtTime(now)}）`);
    for (const t of chainTasks)
        lines.push(`- ✅ ${t.title}`);
    lines.push('');
    lines.push('**产出**');
    const kbUrl = strMeta(wHandoff, 'kb_url');
    const pagePath = strMeta(wHandoff, 'page_path');
    if (kbUrl)
        lines.push(`- KB 文档：${kbUrl}`);
    if (pagePath)
        lines.push(`- KB 页：${pagePath}`);
    lines.push(`- 产出物：${artifacts || '（无）'}`);
    if (attention.length > 0) {
        lines.push('');
        lines.push('**人工关注点**');
        for (const a of attention)
            lines.push(`- ${a}`);
    }
    return lines.join('\n');
}
/**
 * The next step a human has to decide on (static engineering knowledge, never
 * generated by a model). The message goes to the user channel, so it names the
 * business fact, the option and the consequence of not acting. The internal
 * diagnostics stay in the audit: the block event, its failure fact and the
 * dispatcher log.
 */
const NEXT_STEP_TABLE = [
    {
        pattern: /\[create-failed\]/,
        lines: [
            '该阶段连续多轮建卡失败（系统已自动重试）：编排会话或模型路由当时不可用。',
            '恢复该链前先确认该阶段的会话与模型可用；不处理则该链不会继续推进。',
        ],
    },
    {
        pattern: /\[stall-watchdog\]/,
        lines: [
            '链持续无进展且系统的自动恢复已用尽：最后一张卡可能没有留下有效产物。',
            '核对最后一张卡的产物后在看板恢复该链；不处理则该链保持阻塞。',
        ],
    },
];
export function nextStepsFor(reason) {
    const out = [];
    for (const row of NEXT_STEP_TABLE) {
        if (row.pattern.test(reason))
            out.push(...row.lines);
    }
    if (out.length === 0) {
        out.push('链已阻塞且系统无法自行恢复：在看板逐卡核对当前状态后恢复该链（链级恢复 = kanban_reopen_chain）。');
        out.push('不处理则该链不会继续推进。');
    }
    return out;
}
/** 链下全部 blocked 卡（title + 最近一次 task/blocked 原因）。 */
export function latestBlockedTasks(events, tasks, chainId) {
    const reasons = new Map();
    for (const e of events) {
        if (e.chainId !== chainId || e.kind !== 'task/blocked' || !e.taskId)
            continue;
        reasons.set(e.taskId, String(e.payload['reason'] ?? ''));
    }
    const out = [];
    for (const t of tasks) {
        if (t.chainId !== chainId || t.status !== 'blocked')
            continue;
        out.push({ id: t.id, title: t.title, reason: reasons.get(t.id) ?? '（原因见事件流）' });
    }
    return out;
}
/** 阻塞通知（markdown）。阻塞是系统性事件（看门狗/stall/人工），时刻 LLM 大多不在环：
 *  保持机械渲染（事实 + 静态下一步，防编造），仅做视觉对齐（标题/链 id/已完成进度）。
 *  内部排查步骤与取证路径属于 Agent 视图与审计，不进入用户通道。 */
export function buildBlockMessage(state, chainId, chainReason) {
    const chain = state.chains.get(chainId);
    const blocked = latestBlockedTasks(state.events, state.tasks.values(), chainId);
    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
    const doneCount = chainTasks.filter((t) => t.status === 'done' || t.status === 'archived').length;
    const lines = [];
    lines.push(`**【交付阻塞】${chain?.title ?? chainId}（${chainId}）**`);
    lines.push('');
    lines.push('**阻塞卡**');
    if (blocked.length === 0)
        lines.push('- 无（链级停滞，见阻塞原因）');
    else
        for (const b of blocked)
            lines.push(`- ${b.title}：${b.reason}`);
    lines.push('');
    lines.push('**阻塞原因**');
    lines.push(`> ${chainReason}`);
    if (chainTasks.length > 0) {
        lines.push('');
        lines.push(`**已完成**：${doneCount}/${chainTasks.length} 卡`);
    }
    lines.push('');
    lines.push('**下一步**');
    for (const step of nextStepsFor(chainReason))
        lines.push(`- ${step}`);
    return lines.join('\n');
}
