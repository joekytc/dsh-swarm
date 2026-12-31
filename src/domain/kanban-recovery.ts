import type { PendingPublicationRecord } from './execution-contract.js';
import { canonicalDigest } from './execution-contract.js';
import type { BoardState, Task } from './types.js';
import type { FailureFact } from './failure-fact.js';

/** Carry the exact event fact across the tool boundary without re-reading an unrelated rejection. */
export class CompletionRejected extends Error {
  readonly fact: FailureFact;
  constructor(message: string, fact: FailureFact) { super(message); this.fact = fact; }
}

/** Observation only. Never use a partial observation as permission to skip a gate. */
export function failureFingerprint(taskId: string, code: string, contract: unknown, blockers: readonly string[]): string | null {
  const facts = [...new Set(blockers.map(value => value.trim()).filter(Boolean))].sort();
  if (!contract || !code.trim() || !facts.length) return null;
  return canonicalDigest({ taskId, operation: 'kanban_complete', code, contract, facts });
}

export function stableFailureCode(value: unknown): string | null {
  const code = (value as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

export interface Recovery {
  code: string;
  state: string;
  owner: string;
  nextAction: string;
  retryWhen: string;
  doNot: string;
}

export function writtenPublicationOf(state: BoardState, taskId: string, requestId: string): PendingPublicationRecord | null {
  const event = state.events.findLast(candidate => {
    if (candidate.taskId !== taskId || candidate.kind !== 'contract/publication-checkpoint') return false;
    const row = candidate.payload['publication'] as PendingPublicationRecord | undefined;
    return row?.taskId === taskId && row.requestId === requestId && row.step === 'written';
  });
  const row = event?.payload['publication'] as PendingPublicationRecord | undefined;
  return row?.result?.complete === true && row.result.path === row.pagePath
    && row.result.sha256 === row.contentDigest ? row : null;
}

export function recoverablePublication(state: BoardState, taskId: string) {
  if (state.contracts?.publications.has(taskId)) return;
  const pending = [...(state.contracts?.pendingPublications.values() ?? [])].filter(record => record.taskId === taskId);
  const record = pending[0];
  if (pending.length !== 1 || !record || record.step === 'requested') return;
  if (record.phase === 'w3' && !writtenPublicationOf(state, taskId, record.requestId)) return;
  return record;
}

/** A destination is an output, never an input binding on a first publication. */
export function publicationAction(state: BoardState, task: Task): string {
  if (state.contracts?.publications.has(task.id)) return '复用本卡回执，不重发';
  const pending = recoverablePublication(state, task.id);
  if (pending) return '已有 ' + pending.phase.toUpperCase() + ' 检查点，正式调用 kanban_complete，metadata={}，省略 content。服务核对原页，匹配后补回执，不重发；读取失败或内容变化时保留检查点，页面恢复后再试。';
  if ([...(state.contracts?.pendingPublications.values() ?? [])].some(p => p.taskId === task.id)) return '按已有检查点核对原文，不另发';
  return '首发：路径由服务生成，本地 pagePath=auto，远端仅传 content；绑定发布能力时可直接 kanban_complete 带 content';
}

export function completionAction(code: string, fields: readonly string[]): string {
  switch (code) {
    case 'delivery-required': return `Correct metadata.${fields.join(', metadata.')} and call kanban_complete again on this same task.`;
    case 'checklist-incomplete': return '在本卡绑定工作树完成并验证 tasks.md 未完成项 ' + fields.join(', ') + '，只勾选已完成项。';
    case 'checklist-review-refs-out-of-scope': return '对照已批准清单修正评审引用，不改被评审文件。';
    case 'checklist-preflight-invalid': return '核对计划区 tasks.md 路径、清单格式和目标覆盖。';
    case 'contract-v2-true-failure': return '根据真实失败记录修复实现，重验受影响的验证项；预算耗尽时等待人工决策。';
    case 'delivery-evidence-invalid': return '核对提交、场景与实际 GREEN 记录，只引用本卡有效的验证结果。';
    default: return 'Call kanban_completion_descriptor, correct ' + (fields.length ? fields.join(', ') : 'the listed fields')
      + ', then run kanban_complete with dryRun before submitting.';
  }
}

export function recoveryFor(tool: string, task?: Task, reason = '', fact?: Pick<FailureFact, 'code' | 'nextAction'> & Partial<Pick<FailureFact, 'owner'>>): Recovery {
  const state = task?.status ?? 'unknown';
  const advise = (code: string, owner: string, nextAction: string, retryWhen: string, doNot = '事实未变就停止，不换参数盲试。'): Recovery =>
    ({ code, state, owner, nextAction, retryWhen, doNot });
  if (/^permission denied|requires a bound task/i.test(reason)) return advise('permission-denied', 'system',
    '核对当前角色与绑定卡，交由对应角色或有权限的主会话处理。', '权限和任务绑定已核实', '当前会话停止重放，不冒用其他身份。');
  if (tool === 'kanban_create') {
    if (/no expected card|canonical parent/.test(reason)) return advise('phase-not-ready', 'v',
      '用 kanban_chain 核对阶段及父卡交付是否已被接受。', '父交付已落地且系统给出可建卡阶段', '不猜 parents，不重复建卡或自行解锁。');
    if (/assignee|admitted parents|target branch|conflicts with the approved/.test(reason)) return advise('binding-mismatch', 'v',
      '用 kanban_chain 对照批准仓、角色、模式和父卡。', '已按当前准入修正，且无已有卡');
    return advise('creation-unconfirmed', 'v', '用 kanban_chain 核对已建卡和当前调度轮次，已有卡直接复用。', '确认无卡且当前调度轮次有效');
  }
  if (reason.startsWith('unknown task:')) return advise('unknown-binding', 'caller', '用 kanban_list 核对 taskId，不猜 ID。', '取得有效 ID 后');
  if (reason.startsWith('unknown chain:')) return advise('unknown-binding', 'caller', '从原开工回执核对 chainId，不重复开链。', '取得有效 ID 后');
  if (tool === 'kanban_comment') return advise('comment-unconfirmed', 'caller', '用 kanban_show 对账最新评论。', '确认未写入且具备评论权限');
  if (tool === 'kanban_reopen_chain' || tool === 'kanban_waive_review') {
    const known = /^(unknown (chain|review task|target task):|review target not resolvable |waiveReview |waiver release |reopenChain requires |reason required$)/.test(reason);
    if (tool === 'kanban_waive_review' && reason.startsWith('waiver release ')) {
      return advise('waiver-held-fail-closed', 'human',
        '豁免被宿主静默闸挡住：该阶段上一次 V 会话还没真正停止。先在看板停掉该阶段的中断会话，再重试同一次豁免。',
        '上一次会话已停止且豁免重试写入成功', '不要绕过静默闸，也不要改用别的入口重复处置。');
    }
    const check = tool === 'kanban_reopen_chain'
      ? '先查 kanban_chain；仅链仍为 blocked 且阻塞原因已解决才可重开，不会解除任务依赖。'
      : '先查 kanban_show、kanban_chain；核对 PT/DT 最新终局评审卡、根任务 reviewStatus 为 failed 或 gave-up、返工与后续评审关联唯一且无 triage 冲突。';
    return advise('human-disposition', 'human', (known ? '' : '写入结果未知，先对账。') + check,
      '确认未生效、条件已满足且人工给出非空 reason 后再试一次', '已生效、状态不明或再次失败就停止。');
  }
  if (tool === 'kanban_unblock') {
    const candidate = /^Revision (\S+) awaits Ask Me/.exec(reason)?.[1];
    if (candidate) {
      return advise('revision-approval-required', 'human',
        `该卡等待修订候选 ${candidate} 的 Ask Me 批准，普通解除不能代替批准：`
        + `请在本 D 卡会话通过 Ask Me 批准或拒绝，输入 /resume 可重开弹窗。`
        + '拒绝或取消后候选仍保留，可重新发起同一次审批。',
        '候选已批准并应用，原 D 卡已恢复',
        '不要重复提交候选、绕过审批或改用别的入口解除同一张卡。');
    }
    return advise('human-disposition', 'human', '核对看板状态和审计原因，由用户决定是否仍需解除。', '任务仍 blocked 且获得人工决定');
  }
  if (state === 'blocked') return advise('task-blocked', 'human', '核对 kanban_show 中的阻塞原因；满足恢复条件时用户可在本卡会话输入 /resume（可附描述）按原门禁解除并继续，或在看板解除阻塞。',
    '阻塞已解除且任务重新进入 running', '不要自行解锁或继续提交。');
  if (state === 'done' || state === 'archived') return advise('task-terminal', 'system', '核对 kanban_show 中已有交付和回执。', '当前卡不再重试', '不重复提交、发布或建卡。');
  if (state === 'interrupted' || state === 'failed') return advise('task-paused', 'human', '核对看板中断原因；角色卡会话可输入 /resume（可附描述）恢复，或由看板执行合法恢复。', '调度器恢复当前卡且状态为 running');
  if (task && state !== 'running') return advise('task-not-running', 'system', '核对父卡和当前阶段，等待系统调度。', '绑定卡进入 running');
  const owner = task?.assignee ?? 'caller';
  if (tool === 'kanban_block') return advise('block-unconfirmed', owner, '用 kanban_show 核对状态和原因，已阻塞则等待处置。', '确认未生效且真实阻塞仍存在');
  if (tool === 'kanban_complete' && reason.startsWith('task completion already in progress:')) {
    return advise('completion-in-progress', 'system', '等待当前提交结束，再用 kanban_show 对账。', '在途提交已结束、卡仍可执行且确认没有完成回执');
  }
  if (tool === 'kanban_complete') {
    if (fact && stableFailureCode(fact)) {
      const responsible = fact.owner && fact.owner !== 'agent' ? fact.owner : owner;
      return advise(fact.code.trim(), responsible, fact.nextAction,
        responsible === owner ? '缺口已修复，原卡 dryRun=true 通过后再正式提交' : '责任方已处理并核实当前绑定后重新预检');
    }
    if (/^metadata must|^kanban_complete input error|^delivery evidence required|^completion preflight failed/.test(reason)) {
      return advise('completion-preflight-failed', owner, completionAction('completion-preflight-failed', []), '原卡 dryRun=true 通过后');
    }
    if (/^contract-v2 review target|^review[- ]/.test(reason)) return advise('review-target', owner,
      '用 kanban_completion_descriptor 核对最新目标及 reviewReferenceIndex，仅重验失效证据。', '目标和引用一致且 dryRun=true 通过');
    if (/^contract-v2 needs-approval|^tdd-plan-review-required/.test(reason)) return advise('approval-required', 'human', '报告所需审批，等待用户决策。', '审批已持久化且任务可执行');
    if (/^contract-v2 needs-evidence/.test(reason)) return advise('evidence-missing', owner, '按门禁指出的缺口核对当前提交和验证记录。', '补齐有效证据后原卡预检通过');
  }
  if (tool === 'kanban_heartbeat') return advise('heartbeat-unconfirmed', owner, '核对当前运行身份和任务租约。', '仍持有该卡有效运行身份');
  if (tool === 'kanban_completion_descriptor') return advise('descriptor-unavailable', owner, '核对 kanban_show 的绑定、计划和依赖。', '有效合同和任务绑定恢复后');
  if (['kanban_show', 'kanban_chain', 'kanban_list'].includes(tool)) return advise('read-unavailable', 'system', '查询异常不代表记录为空，核对查询标识与看板可用性。', '读取条件恢复后');
  return advise('outcome-unknown', owner, '先用 kanban_show 核对任务、交付和回执；结果不明时报告原错误。', '确认操作未生效且阻塞原因已消除', '不要重复写入或发布。');
}

export function recoveryText(r: Recovery): string {
  return '[recovery:' + r.code + '] state=' + r.state + ' owner=' + r.owner + ' ' + r.nextAction
    + ' 重试条件：' + r.retryWhen + '。' + r.doNot;
}
