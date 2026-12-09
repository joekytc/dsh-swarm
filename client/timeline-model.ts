// client/timeline-model.ts — 轨迹 tab 纯投影（TDD）：事件 → 人类可读时间线条目。
// 只做展示层派生，不触碰领域事件结构。
import type { EventKind, KanbanEvent, Task } from '../src/domain/types.js';

/** 轨迹单条目：心跳折叠后的事件 + 展示派生字段。 */
export interface TimelineItem {
  seq: number;
  kind: EventKind;
  label: string;
  author: string;
  at: number;
  /** 心跳折叠：连续心跳数量（非心跳条目为 undefined）。 */
  count?: number;
  /** 心跳折叠：末条心跳时间。 */
  lastAt?: number;
  /** 摘要（payload 关键字段），无可展示则为空串。 */
  summary: string;
  /** 异常事件（阻塞/失败/评审驳回/超限放弃/越权警告）醒目标红。 */
  exception: boolean;
  /** 状态语义（物流式四态配色）。 */
  status: TimelineStatus;
}

/** 节点状态语义：neutral 常规 / running 进行中 / success 成功 / exception 异常。 */
export type TimelineStatus = 'neutral' | 'running' | 'success' | 'exception';

/** 异常事件全集（红系高亮）。 */
const EXCEPTION_KINDS: ReadonlySet<EventKind> = new Set<EventKind>([
  'task/blocked', 'task/failed', 'task/gate-failed', 'task/gate-skipped', 'review/failed', 'review/gave-up', 'chain/audit-warning',
  'runtime/interrupted', 'runtime/retry-cancelled',
]);

/** 四态状态映射：异常集优先，其余按成功/进行中/中性归类。 */
const STATUS_OF: Record<EventKind, TimelineStatus> = {
  'chain/created': 'neutral',
  'chain/executing': 'running',
  'chain/merge-requested': 'running',
  'chain/merge-confirmed': 'neutral',
  'chain/closeout-stage': 'neutral',
  'chain/completed': 'success',
  'chain/blocked': 'exception',
  'chain/root-task-set': 'neutral',
  'chain/audit-warning': 'exception',
  'chain/audit-confirmed': 'neutral',
  'chain/checklist-legacy': 'neutral', // legacy 链兼容留痕（非状态转换注记）
  'chain/capability-missing': 'neutral', // 能力快照缺失留痕（按 local 继续）
  'chain/title-updated': 'neutral',
  'chain/owner-session-bound': 'neutral',
  'chain/im-delivery-failed': 'exception', // IM 投递失败留痕（非状态转换注记）
  'chain/reopened': 'running', // 人工恢复（blocked → executing）
  'acceptance/requested': 'running', // 等待人工验收（链进入待验收状态）
  'acceptance/draft-saved': 'neutral', // 讨论/问题草稿：不推进状态
  'acceptance/submitted': 'exception', // 显式提交问题批次：进入返工轮
  'acceptance/passed': 'success', // 人工验收通过：放行 W3
  'acceptance/batch-closed': 'neutral',
  'acceptance/confirmation-granted': 'neutral', // 返工轮被再次接受：上一轮问题批次关闭
  'acceptance/failed': 'exception', // 人工验收失败批次
  'review/waived': 'success', // 人工评审豁免（放行）
  'spec-card/created': 'neutral',
  'spec-card/edited': 'neutral',
  'spec-card/approved': 'success',
  'spec-card/tdd-plan-amended': 'neutral',
  'task/created': 'neutral',
  'task/claimed': 'running',
  'task/session-created': 'neutral',
  'task/heartbeat': 'running',
  'task/commented': 'neutral',
  'task/completed': 'success',
  'task/completion-rejected': 'exception',
  'task/tdd-order-unproven': 'exception',
  'task/tdd-order-assessed': 'neutral',
  'task/blocked': 'exception',
  'task/blocked-completion-input': 'neutral',
  'task/unblocked': 'neutral',
  'task/archived': 'neutral',
  'task/failed': 'exception',
  'task/gate-passed': 'success', // P1 实测闸
  'task/gate-failed': 'exception',
  'task/gate-skipped': 'exception', // PR1 互证警报：闸本该跑却没跑
  'task/checklist-validated': 'neutral', // tasks.md 校验来源留痕（local/cli）
  'task/renamed': 'neutral',
  'review/passed': 'success',
  'review/failed': 'exception',
  'review/gave-up': 'exception',
  'review/evidence-check': 'neutral', // PR2 证据核验汇总（differs 详情在 summary，事件本体中立）
  'contract/policy-approved': 'neutral',
  'contract/policy-delta-approved': 'neutral',
  'contract/plan-proposed': 'neutral',
  'contract/plan-adopted': 'neutral',
  'contract/revision-requested': 'neutral',
  'contract/revision-approved': 'neutral',
  'contract/run-requested': 'neutral',
  'contract/run-checkpoint': 'neutral',
  'contract/run-recorded': 'neutral',
  'contract/run-reconciled': 'neutral',
  'contract/run-assessed': 'neutral',
  'contract/docs-verified': 'neutral',
  'contract/failure-correction-approved': 'neutral',
  'contract/failure-ledger-recorded': 'neutral',
  'contract/publication-checkpoint': 'neutral',
  'contract/technical-recovery-recorded': 'neutral',
  'contract/recovery-checkpoint': 'neutral',
  'contract/review-recorded': 'neutral',
  'contract/publication-recorded': 'neutral',
  'runtime/adopted': 'neutral',
  'runtime/delivery-anchor-bound': 'neutral',
  'runtime/round-opened': 'running',
  'runtime/phase-card-created': 'neutral',
  'runtime/attempt-reserved': 'neutral',
  'runtime/attempt-started': 'running',
  'runtime/attempt-ended': 'neutral',
  'runtime/retry-scheduled': 'running',
  'runtime/retry-cancelled': 'exception',
  'runtime/interrupted': 'exception',
  'runtime/continue-requested': 'neutral',
  'runtime/tool-used': 'neutral',
  'runtime/tool-result': 'neutral',
  'runtime/tool-finalized': 'neutral',
  'runtime/launch-prepared': 'neutral',
  'runtime/launch-observed': 'neutral',
  'runtime/quality-extension-granted': 'neutral',
  'runtime/quality-run-bound': 'neutral',
  'runtime/dt-recheck-run-bound': 'neutral',
  'runtime/rework-bound': 'neutral',
  'runtime/completion-intent': 'neutral',
  'runtime/finalization-pending': 'neutral',
  'runtime/finalization-settled': 'neutral',
  'runtime/policy-upgraded': 'neutral',
};

export function timelineStatusOf(kind: EventKind): TimelineStatus {
  return STATUS_OF[kind] ?? 'neutral';
}

/** kind → 中文动作标签（缺省回退裸 kind）。 */
const KIND_LABEL: Record<EventKind, string> = {
  'chain/created': '链路创建',
  'chain/executing': '链路开始执行',
  'chain/merge-requested': '待人工确认合入',
  'chain/merge-confirmed': '人工确认合入',
  'chain/closeout-stage': '自动收尾进度',
  'chain/completed': '链路完成',
  'chain/blocked': '链路阻塞',
  'chain/root-task-set': '设为根任务',
  'chain/audit-warning': '越权警告',
  'chain/audit-confirmed': '越权已确认',
  'chain/checklist-legacy': 'legacy 链兼容留痕',
  'chain/capability-missing': '能力快照缺失留痕',
  'chain/title-updated': '链路改名',
  'chain/owner-session-bound': '主会话已关联',
  'chain/im-delivery-failed': 'IM 投递失败',
  'chain/reopened': '人工恢复链路',
  'acceptance/requested': '等待人工验收',
  'acceptance/draft-saved': '保存验收草稿',
  'acceptance/submitted': '提交验收问题',
  'acceptance/passed': '人工验收通过',
  'acceptance/batch-closed': '问题批次已关闭',
  'acceptance/confirmation-granted': '人工验收确认已签发',
  'acceptance/failed': '人工验收失败',
  'spec-card/created': '规格卡创建',
  'spec-card/edited': '规格卡编辑',
  'spec-card/approved': '规格卡批准',
  'spec-card/tdd-plan-amended': 'TDD 计划修订',
  'task/created': '任务创建',
  'task/claimed': '任务认领',
  'task/session-created': '会话创建',
  'task/heartbeat': '任务心跳',
  'task/commented': '评论',
  'task/completed': '任务完成',
  'task/completion-rejected': '提交被退回（可修正）',
  'task/tdd-order-unproven': 'TDD 顺序未证实（交 DT 核查）',
  'task/tdd-order-assessed': 'TDD 顺序核查记录',
  'task/blocked': '任务阻塞',
  'task/blocked-completion-input': '阻塞卡片补记交付',
  'task/unblocked': '解除阻塞',
  'task/archived': '任务归档',
  'task/failed': '任务失败',
  'task/gate-passed': '实测闸通过', // P1 实测闸
  'task/gate-failed': '实测闸失败',
  'task/gate-skipped': '实测闸跳过（声明）',
  'task/checklist-validated': 'tasks.md 校验通过',
  'task/renamed': '任务改名',
  'review/passed': '评审通过',
  'review/failed': '评审驳回',
  'review/gave-up': '评审超限放弃',
  'review/waived': '评审豁免',
  'review/evidence-check': '证据核验（重放）',
  'contract/policy-approved': '合同策略批准',
  'contract/policy-delta-approved': '策略补充确认',
  'contract/plan-proposed': '合同计划候选',
  'contract/plan-adopted': '合同计划采纳',
  'contract/revision-requested': '合同修订申请',
  'contract/revision-approved': '合同修订批准',
  'contract/run-requested': '合同运行请求',
  'contract/run-checkpoint': '合同运行检查点',
  'contract/run-recorded': '合同运行记录',
  'contract/run-reconciled': '合同运行补账',
  'contract/run-assessed': '合同运行评估',
  'contract/docs-verified': '文档项系统核对',
  'contract/failure-correction-approved': '失败纠正批准',
  'contract/failure-ledger-recorded': '失败账本记录',
  'contract/publication-checkpoint': '发布检查点',
  'contract/technical-recovery-recorded': '技术恢复记录',
  'contract/recovery-checkpoint': '恢复检查点',
  'contract/review-recorded': '合同评审记录',
  'contract/publication-recorded': '发布结果记录',
  'runtime/adopted': '运行协议启用',
  'runtime/delivery-anchor-bound': 'D 交付工作树已绑定',
  'runtime/round-opened': '执行轮次打开',
  'runtime/phase-card-created': '阶段任务获准创建',
  'runtime/attempt-reserved': '执行预约',
  'runtime/attempt-started': '执行开始',
  'runtime/attempt-ended': '执行结束',
  'runtime/retry-scheduled': '临时故障重试已排期',
  'runtime/retry-cancelled': '重试已取消',
  'runtime/interrupted': '执行中断',
  'runtime/continue-requested': '收到继续请求',
  'runtime/tool-used': '工具调用占额',
  'runtime/tool-result': '工具执行结果',
  'runtime/tool-finalized': '工具结果已结算',
  'runtime/launch-prepared': '继续消息已准备',
  'runtime/launch-observed': '继续消息投递状态',
  'runtime/quality-extension-granted': '质量续跑窗口已授权',
  'runtime/quality-run-bound': '验证运行绑定预算',
  'runtime/dt-recheck-run-bound': '复验运行已绑定',
  'runtime/rework-bound': '返工绑定质量窗口',
  'runtime/completion-intent': '交付意图已记录',
  'runtime/finalization-pending': '机械收尾待处理',
  'runtime/finalization-settled': '机械收尾已结算',
  'runtime/policy-upgraded': '运行预算策略升级',
};

/** author id → 友好名（复用 ROLE_NAME 语义，system/human 另映射）。 */
const AUTHOR_NAME: Record<string, string> = {
  v: 'orchestrator', p: 'planner', w: 'wiki-bridge', d: 'fullstack-dev',
  pt: 'plan-review', dt: 'impl-review', system: '系统', human: '你',
};

export function eventLabelOf(kind: EventKind): string {
  return KIND_LABEL[kind] ?? kind;
}

export function isExceptionEvent(e: KanbanEvent): boolean {
  if (EXCEPTION_KINDS.has(e.kind)) return true;
  return (e.kind === 'runtime/attempt-ended' && e.payload['outcome'] === 'failure')
    || (e.kind === 'runtime/tool-result' && e.payload['outcome'] === 'failure')
    || (e.kind === 'runtime/launch-observed' && e.payload['status'] === 'rejected')
    || (e.kind === 'runtime/finalization-settled' && e.payload['result'] === 'failed');
}

export function authorNameOf(author: string): string {
  return AUTHOR_NAME[author] ?? author;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** 取字符串字段，缺失/非字符串返回 ''（优雅降级）。 */
function strField(rec: Record<string, unknown>, key: string): string {
  const v = rec[key];
  return typeof v === 'string' ? v : '';
}

/** 截断长文本（>120 字），不截断短文本。 */
function truncate(text: string, max = 120): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// 合入留痕评论前缀：与服务端 src/dispatcher/merge-gate.ts 的 MERGE_*_PREFIX 同源。
// 客户端独立 bundle 不 import 服务端模块，改前缀时两处需手工同步。
const MERGE_DONE_PREFIX = '[merge-done]';
const MERGE_FAILED_PREFIX = '[merge-failed]';
const MERGE_SKIP_PREFIX = '[merge-skip]';
const MERGE_CLEANUP_FAILED_PREFIX = '[merge-cleanup-failed]';
const FF_CONFLICT_PREFIX = '[ff-conflict]';

/** 合入评论 → 显式转接点：label/status 覆盖默认"评论"，summary 去掉前缀；非合入评论返回 null。 */
function mergeCommentView(body: string): { label: string; status: TimelineStatus; exception: boolean; summary: string } | null {
  const views: ReadonlyArray<readonly [string, string, TimelineStatus, boolean]> = [
    [MERGE_DONE_PREFIX, '合入完成', 'success', false],
    [MERGE_FAILED_PREFIX, '合入失败', 'exception', true],
    [MERGE_SKIP_PREFIX, '合入跳过', 'neutral', false],
    [MERGE_CLEANUP_FAILED_PREFIX, '合入清理失败', 'exception', true],
    [FF_CONFLICT_PREFIX, '主工作区快进冲突', 'exception', true],
  ];
  const hit = views.find(([prefix]) => body.startsWith(prefix));
  if (!hit) return null;
  return { label: hit[1], status: hit[2], exception: hit[3], summary: truncate(body.slice(hit[0].length).trim()) };
}

/** 轨迹事件选取：仅本任务事件；D(execute) 卡额外并入**本链**链级事件（taskId=null、chain/ 前缀、
 *  chainId 一致——/board 返回全局事件流，不过滤会混入其他链的链级事件），按 seq 升序混排。 */
export function timelineEventsFor(events: KanbanEvent[], task: Pick<Task, 'id' | 'assignee' | 'mode' | 'chainId'>): KanbanEvent[] {
  const own = events.filter((e) => e.taskId === task.id);
  if (task.assignee !== 'd' || task.mode !== 'execute') return own;
  const chainLevel = events.filter((e) => e.taskId === null && e.chainId === task.chainId && e.kind.startsWith('chain/'));
  return [...own, ...chainLevel].toSorted((a, b) => a.seq - b.seq);
}

/** 提取事件 payload 的展示摘要（按 kind 分支，缺失字段降级为空）。 */
export function eventSummary(e: KanbanEvent): string {
  const payload = asRecord(e.payload);
  switch (e.kind) {
    case 'task/completed': {
      const summary = truncate(strField(payload, 'summary'));
      return summary;
    }
    case 'task/blocked':
    case 'task/failed':
    case 'chain/merge-confirmed':
      return truncate(strField(payload, 'reason'));
    case 'task/gate-passed':
    case 'task/gate-failed': // P1 实测闸：payload.detail（命令串/失败码 + 末条输出尾巴）
      return truncate(strField(payload, 'detail'));
    case 'task/gate-skipped': // PR1 互证警报：payload.reason
      return truncate(strField(payload, 'reason'));
    case 'task/commented':
      return truncate(strField(payload, 'body'));
    case 'task/renamed':
    case 'chain/title-updated':
    case 'chain/owner-session-bound': {
      const from = strField(payload, 'from');
      const to = strField(payload, 'to');
      return from || to ? `${from} → ${to}` : '';
    }
    case 'review/passed':
    case 'review/failed':
    case 'review/gave-up': {
      const evidence = asRecord(payload['evidence']);
      const verdict = strField(evidence, 'verdict') || strField(payload, 'verdict');
      const issues = Array.isArray(evidence['issues']) ? (evidence['issues'] as unknown[]).length : undefined;
      const parts: string[] = [];
      if (verdict) parts.push(`verdict: ${verdict}`);
      if (issues !== undefined) parts.push(`issues: ${issues}`);
      const reason = strField(payload, 'reason');
      if (reason) parts.push(reason);
      return truncate(parts.join(' · '));
    }
    case 'review/evidence-check': { // PR2 证据核验汇总：四态计数
      const results = Array.isArray(payload['results']) ? (payload['results'] as Array<Record<string, unknown>>) : [];
      const counts = results.reduce<Record<string, number>>((acc, r) => {
        const s = String(r['state'] ?? '?'); acc[s] = (acc[s] ?? 0) + 1; return acc;
      }, {});
      return truncate(Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' · '));
    }
    case 'runtime/delivery-anchor-bound': {
      const worktreeDir = strField(payload, 'worktreeDir');
      const baseSha = strField(payload, 'baseSha');
      return truncate(worktreeDir && baseSha ? `${worktreeDir} @ ${baseSha}` : worktreeDir || baseSha);
    }
    default:
      return '';
  }
}

/** 相邻连续心跳折叠为一条（count + lastAt），其余事件原样透传；最新在上（seq 降序）。 */
export function foldTimeline(events: KanbanEvent[]): TimelineItem[] {
  const sorted = [...events].sort((a, b) => b.seq - a.seq);
  const resumedByChain = new Map<string, number>();
  for (const event of sorted) {
    if (event.kind !== 'runtime/round-opened') continue;
    const payload = asRecord(event.payload);
    const cause = strField(payload, 'cause');
    if (cause !== 'continue' && cause !== 'blocked-disposition') continue;
    resumedByChain.set(event.chainId, Math.max(resumedByChain.get(event.chainId) ?? 0, event.seq));
  }
  const items: TimelineItem[] = [];
  for (const e of sorted) {
    if (e.kind !== 'task/heartbeat') {
      // 合入留痕评论升级为显式转接点——仅认 system 作者（角色可伪造评论体，同服务端幂等门防线）
      const merge = e.kind === 'task/commented' && e.author === 'system'
        ? mergeCommentView(strField(asRecord(e.payload), 'body'))
        : null;
      const resumedSeq = e.kind === 'runtime/interrupted' ? resumedByChain.get(e.chainId) ?? 0 : 0;
      const staleException = e.kind === 'runtime/interrupted' && resumedSeq > e.seq;
      items.push({
        seq: e.seq,
        kind: e.kind,
        label: staleException ? '执行中断（已恢复）' : merge?.label ?? eventLabelOf(e.kind),
        author: authorNameOf(e.author),
        at: e.at,
        summary: merge ? merge.summary : eventSummary(e),
        exception: staleException ? false : merge ? merge.exception : isExceptionEvent(e),
        status: staleException ? 'success' : merge?.status ?? timelineStatusOf(e.kind),
      });
      continue;
    }
    // 与上一条（seq 更大、更晚）同为心跳 → 折叠计数
    const prev = items[items.length - 1];
    if (prev && prev.kind === 'task/heartbeat') {
      prev.count = (prev.count ?? 1) + 1;
      prev.lastAt = e.at;
    } else {
      items.push({
        seq: e.seq,
        kind: e.kind,
        label: eventLabelOf(e.kind),
        author: authorNameOf(e.author),
        at: e.at,
        lastAt: e.at,
        count: 1,
        summary: '',
        exception: false,
        status: timelineStatusOf(e.kind),
      });
    }
  }
  return items;
}
