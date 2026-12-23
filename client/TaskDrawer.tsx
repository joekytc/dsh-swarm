import { useRef, useState } from 'react';
import type { Chain, Handoff, KanbanEvent, SpecCard, Task } from '../src/domain/types.js';
import {
  blockCategoryLabel, blockDispositionLabel, blockInfoOf, blockOwnerLabel, chainProgressLabel, contractEvidenceOf,
  nextHandlerOf, taskAttentionOf, taskDecisionOf, taskProgressLabel, taskWaitingOf,
  type BlockDisposition, type ContractRunStatus, type DecisionView, type WaitingStepView, compactInterruptionReason,
} from './workflow-model.js';
import { DecisionSummary } from './DecisionSummary.js';
import { foldTimeline, timelineEventsFor } from './timeline-model.js';
import type { RuntimeTarget } from '../src/domain/runtime-execution.js';
import type { RuntimeView } from '../src/dispatcher/runtime-view.js';

const ROLE_NAME: Record<Task['assignee'], string> = {
  v: 'orchestrator', p: 'planner', w: 'wiki-bridge', d: 'fullstack-dev', pt: 'plan-review', dt: 'impl-review',
};

const TABS = [
  ['overview', '概览'], ['timeline', '轨迹'], ['handoff', '交接'], ['spec', '规格'], ['comments', '评论'],
] as const;

function newActionRequestId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  return typeof randomUUID === 'function'
    ? randomUUID.call(globalThis.crypto)
    : `board-action-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value ?? '');
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}

function runStatusLabel(status: ContractRunStatus): string {
  if (status === 'not-run') return '未执行';
  if (status === 'failure') return '失败';
  if (status === 'run-fault') return '运行故障';
  if (status === 'satisfied') return '本次执行满足（非验收）';
  return '未知 / 阻塞';
}

function reviewRoundsLabel(value: number | null, limit: number): string {
  return value === null ? `未知/${limit}` : `${value}/${limit}`;
}

/** T27/T32：原位任务详情，固定五区；未读提示、乐观操作失败重试、破坏性操作二次确认。 */
export function TaskDrawer(props: {
  task: Task;
  chain: Chain;
  events: KanbanEvent[];
  handoff: Handoff | null;
  parentHandoffs: Handoff[];
  parentTasks?: Task[];
  specCard: SpecCard | null;
  upstream: Task[];
  downstream: Task[];
  unreadCount?: number;
  actionError?: { taskId: string; message: string } | null;
  readOnly?: boolean;
  dispositions?: readonly string[];
  continueAction?: { target: RuntimeTarget; interruptionId: string; grantsWindow?: boolean } | null;
  rotateSessionAction?: { target: RuntimeTarget; interruptionId: string; sessionId: string; requestId?: string } | null;
  runtime?: RuntimeView | null;
  chainProgress?: string | null;
  decision?: DecisionView | null;
  chainDecision?: DecisionView | null;
  waiting?: WaitingStepView | null;
  onRetry?: () => void;
  onComment(body: string): void | Promise<unknown>;
  onAction(action: { type: string; taskId: string; reason?: string; summary?: string; metadata?: Record<string, unknown>; body?: string; disposition?: string; requestId?: string; expectedBlockEpochId?: string; target?: RuntimeTarget; expectedInterruptionId?: string; continuationNote?: string }): void | Promise<unknown>;
  onClose(): void;
}) {
  const { task, events, handoff, specCard, chain } = props;
  const contractEvidence = contractEvidenceOf(task, chain, events);
  const blockInfo = blockInfoOf(task, events);
  const nextHandler = nextHandlerOf(task, events);
  const runtime = props.runtime ?? null;
  const attention = taskAttentionOf(task, events, runtime);
  const progressLabel = taskProgressLabel(task, events, runtime);
  const chainProgress = props.chainProgress
    ?? chainProgressLabel(chain, events, [...props.upstream, task, ...props.downstream], value =>
      value.id === task.id ? runtime : null);
  const decision = props.chainDecision
    ?? (props.decision === undefined ? taskDecisionOf(task, events, attention, runtime) : props.decision);
  const waiting = props.waiting === undefined
    ? taskWaitingOf(task, chain, events, runtime, [...props.upstream, task, ...props.downstream], chainProgress)
    : props.waiting;
  const systemManaged = attention.kind === 'system';
  const humanDecision = attention.kind === 'human-decision';
  const phaseGateContinue = task.status === 'done' && props.continueAction?.target.kind === 'orchestration';
  const showContinue = phaseGateContinue || (task.status === 'interrupted' && Boolean(props.continueAction)
    && (!!runtime?.v2 || attention.kind === 'paused' || attention.kind === 'unknown' || attention.kind === 'system'));
  const showUnblock = task.status === 'blocked' && props.dispositions?.length !== 0
    && (runtime?.v2 ? !!task.blockedEpochId && runtime.actions.some(action => action.kind === 'disposition') : !systemManaged);
  const showRetry = task.status === 'failed' && !systemManaged;
  const manualRecovery = phaseGateContinue || (task.status === 'interrupted' && Boolean(props.continueAction));
  const [tab, setTab] = useState<string>('overview');
  const [pending, setPending] = useState<{
    kind: 'archive' | 'waive' | 'unblock'; value: string; disposition?: BlockDisposition;
    requestId?: string; requestFingerprint?: string;
  } | null>(null);
  // 2026-09-15：豁免弹窗反馈三态（校验提示 / 在途 / 成功）——此前点击无任何反馈
  const [waiveError, setWaiveError] = useState<string | null>(null);
  const [waiveBusy, setWaiveBusy] = useState(false);
  const [waiveOk, setWaiveOk] = useState(false);
  const [waiveWarning, setWaiveWarning] = useState<string | null>(null);
  const [unblockError, setUnblockError] = useState<string | null>(null);
  const [unblockBusy, setUnblockBusy] = useState(false);
  const [unblockOk, setUnblockOk] = useState(false);
  const [continueBusy, setContinueBusy] = useState(false);
  const [continueError, setContinueError] = useState<string | null>(null);
  const continueLabel = continueBusy ? '正在恢复…'
    : runtime?.v2 && decision?.category === 'budget' && props.continueAction?.grantsWindow !== false ? '批准追加验证预算'
      : runtime?.v2 && decision?.category === 'rework-limit' && props.continueAction?.grantsWindow !== false ? '批准新增返工窗口'
        : runtime?.v2 && decision?.category === 'superseded-gate' ? '清理旧门禁并继续'
        : runtime?.v2 && humanDecision ? '确认后继续恢复'
          : systemManaged ? '继续恢复' : '继续';
  const [continuedInterruption, setContinuedInterruption] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotatedSessionId, setRotatedSessionId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [commentStatus, setCommentStatus] = useState('');
  const continueRequest = useRef<{ interruptionId: string; requestId: string; note: string } | null>(null);
  // D(execute) 卡并入链级事件（chain/ 前缀、taskId=null），其余卡仅本任务事件（timeline-model 纯投影）
  const timeline = timelineEventsFor(events, task);
  const comments = timeline.filter((e) => e.kind === 'task/commented');
  // 2026-09-15 恢复能力：评审卡存在 failed/gave-up 结论 → 可人工豁免（理由必填，审计留痕）。
  const reviewOutcome = task.mode === 'review-plan' || task.mode === 'review-impl'
    ? events.filter((e) => e.taskId === task.id && e.kind.startsWith('review/')).at(-1)?.kind ?? null
    : null;
  const canWaive = (reviewOutcome === 'review/failed' || reviewOutcome === 'review/gave-up');
  const submitComment = async () => {
    const value = comment.trim();
    if (!value || sending || continueBusy) return;
    setSending(true);
    setCommentStatus('');
    try {
      await props.onComment(value);
      setComment('');
      setCommentStatus('评论已发送');
    } catch (error) {
      setCommentStatus('评论发送失败，草稿已保留。' + String(error));
    } finally {
      setSending(false);
    }
  };
  const arm = (kind: 'archive') => {
    setPending({ kind, value: '' });
    if (kind === 'archive') {
      window.setTimeout(() => setPending((current) => (current?.kind === 'archive' ? null : current)), 3000);
    }
  };
  const submitArchive = () => {
    if (pending?.kind !== 'archive') return;
    setPending(null);
    props.onAction({ type: 'archive', taskId: task.id });
  };
  const submitContinue = async () => {
    const action = props.continueAction;
    if (!action || continueBusy || continuedInterruption === action.interruptionId) return;
    const continuationNote = phaseGateContinue ? '' : note.trim();
    if (continueRequest.current?.interruptionId !== action.interruptionId || continueRequest.current.note !== continuationNote) {
      continueRequest.current = { interruptionId: action.interruptionId, requestId: newActionRequestId(), note: continuationNote };
    }
    setContinueError(null);
    setContinueBusy(true);
    try {
      await props.onAction({
        type: 'continue', taskId: task.id, target: action.target,
        expectedInterruptionId: action.interruptionId, requestId: continueRequest.current.requestId,
        ...(continuationNote ? { continuationNote } : {}),
      });
      setContinuedInterruption(action.interruptionId);
    } catch (error) {
      setContinueError('继续失败：' + String(error));
    } finally {
      setContinueBusy(false);
    }
  };
  const submitRotateSession = async () => {
    const action = props.rotateSessionAction;
    if (!action || rotateBusy || rotatedSessionId) return;
    const requestId = action.requestId ?? newActionRequestId();
    setRotateError(null);
    setRotateBusy(true);
    try {
      await props.onAction({
        type: 'rotate-session', taskId: task.id, reason: `人工确认换新会话：${action.sessionId}`,
        requestId,
      });
      setRotatedSessionId(action.sessionId);
    } catch (error) {
      setRotateError('换新会话失败：' + String(error));
    } finally {
      setRotateBusy(false);
    }
  };
  /** 豁免提交（2026-09-15）：校验必给反馈 + 在途禁用 + 成功显式提示；失败保留输入可重试。 */
  const submitWaive = async () => {
    if (pending?.kind !== 'waive' || waiveBusy || waiveOk) return;
    const reason = pending.value.trim();
    if (!reason) {
      setWaiveError('请填写豁免理由（必填，用于审计留痕）');
      return;
    }
    setWaiveError(null);
    setWaiveBusy(true);
    try {
      const result = await props.onAction({ type: 'waive-review', taskId: task.id, reason }) as {
        committed?: boolean; cancellationFailures?: Array<{ sessionId: string }>;
      } | undefined;
      setWaiveOk(true);
      if (result?.committed && result.cancellationFailures?.length) {
        setWaiveWarning('豁免已提交，部分会话仍可能运行。请手动停止以下会话：' + result.cancellationFailures.map(failure => failure.sessionId).join('、'));
      } else {
        window.setTimeout(() => { setPending(null); setWaiveOk(false); }, 800);
      }
    } catch (err) {
      setWaiveError('豁免失败：' + String(err));
    } finally {
      setWaiveBusy(false);
    }
  };
  const submitUnblock = async () => {
    if (pending?.kind !== 'unblock') return;
    const reason = pending.value.trim();
    if (!pending.disposition || (props.dispositions && !props.dispositions.includes(pending.disposition))) {
      setUnblockError('请先选择处置方式');
      return;
    }
    if (!reason) {
      setUnblockError('请填写补充说明（必填，用于审计留痕）');
      return;
    }
    setUnblockError(null);
    setUnblockBusy(true);
    const requestFingerprint = JSON.stringify([task.id, task.blockedEpochId ?? null, pending.disposition, reason]);
    const requestId = pending.requestFingerprint === requestFingerprint && pending.requestId
      ? pending.requestId
      : newActionRequestId();
    setPending({ ...pending, requestId, requestFingerprint });
    try {
      const result = await props.onAction({
        type: 'unblock', taskId: task.id, reason, disposition: pending.disposition,
        requestId, expectedBlockEpochId: task.blockedEpochId ?? undefined,
      }) as { ok?: boolean } | undefined;
      if (result && result.ok === false) throw new Error('server rejected the action');
      setUnblockOk(true);
      window.setTimeout(() => { setPending(null); setUnblockOk(false); }, 800);
    } catch (err) {
      setUnblockError('解除阻塞失败：' + String(err));
      setUnblockOk(false);
    } finally {
      setUnblockBusy(false);
    }
  };
  return (
    <div className="dsh-kb-detail">
      <header className="dsh-kb-detail__header">
        <button type="button" aria-label="返回任务列表" onClick={props.onClose}>←</button>
        <span className={`dsh-kb-profile dsh-kb-profile--${task.assignee}`}>{task.assignee.toUpperCase()}</span>
        <div className="dsh-kb-detail__identity">
          <strong>{task.title}</strong>
          <span>{task.id} · {task.mode} · attempt {task.attempts + 1}</span>
        </div>
        {props.unreadCount ? (
          <button type="button" className="dsh-kb-unread" onClick={() => setTab('timeline')}>{props.unreadCount} 条新更新</button>
        ) : null}
        {!props.readOnly && (
          <div className="dsh-kb-detail__actions">
          {showContinue && props.continueAction && <button type="button" disabled={sending || !!comment.trim() || continueBusy || continuedInterruption === props.continueAction.interruptionId} onClick={() => void submitContinue()}>{continueLabel}</button>}
          {props.rotateSessionAction && <button type="button" disabled={rotateBusy || !!rotatedSessionId} onClick={() => void submitRotateSession()}>{rotatedSessionId ? '已换新会话' : rotateBusy ? '正在换新会话…' : '换新会话继续'}</button>}
          {showUnblock && <button type="button" onClick={() => { setPending({ kind: 'unblock', value: '', disposition: props.dispositions?.length === 1 && props.dispositions[0] === 'continue' ? 'continue' : undefined }); setUnblockError(null); setUnblockOk(false); }}>解除阻塞</button>}
          {showRetry && <button type="button" onClick={() => props.onAction({ type: 'retry', taskId: task.id })}>重试</button>}
          {['done', 'failed'].includes(task.status) && !systemManaged && !phaseGateContinue && (
            <button type="button" data-confirming={pending?.kind === 'archive' || undefined} onClick={pending?.kind === 'archive' ? submitArchive : () => arm('archive')}>
              {pending?.kind === 'archive' ? '确认归档' : '归档'}
            </button>
          )}
          {canWaive && (
            <button
              type="button"
              onClick={() => { setPending({ kind: 'waive', value: '' }); setWaiveError(null); setWaiveWarning(null); setWaiveOk(false); }}
            >
              豁免评审
            </button>
          )}
          </div>
        )}
      </header>
      {!props.readOnly && showContinue && props.continueAction && !phaseGateContinue && continuedInterruption !== props.continueAction.interruptionId && (
        <section aria-label="中断恢复">
          <label>续跑说明（选填）
            <textarea className="dsh-kb-comment-input" aria-label="续跑说明" rows={2} value={note}
              disabled={continueBusy} onChange={event => setNote(event.target.value)}
              placeholder="补充已处理的事项或下一步要求，再点「继续」" />
          </label>
          <small>{comment.trim() ? '请先发送或清空评论草稿。' : '继续时会带上本次中断期间的人工评论和续跑说明。'}</small>
        </section>
      )}
      {continueError && <div role="alert">{continueError}</div>}
      {rotateError && <div role="alert">{rotateError}</div>}
      {rotatedSessionId && <div role="status">已换新会话，等待系统派发。</div>}
      {showContinue && props.continueAction && continuedInterruption === props.continueAction.interruptionId && <div role="status">已提交继续请求，等待系统派发。</div>}
      {props.actionError?.taskId === task.id && (
        <div className="dsh-kb-action-error" role="alert">
          <span>操作失败：{props.actionError.message}</span>
          {props.onRetry && <button type="button" onClick={props.onRetry}>重试操作</button>}
        </div>
      )}
      {task.status === 'done' && handoff && (
        <section aria-label="完成回执">
          <h4>{progressLabel}</h4>
          <p>整链状态：{chainProgress}</p>
          {waiting ? (
            <>
              <p>当前等待：{waiting.waitingFor}</p>
              <p>下一步：{waiting.nextStep}</p>
            </>
          ) : null}
          <p>{handoff.summary}</p>
          <p>下一处理方：{nextHandler
            ? `${nextHandler.assignee.toUpperCase()} / ${ROLE_NAME[nextHandler.assignee]}（${nextHandler.taskId}）`
            : '未知（无持久路由记录）'}</p>
        </section>
      )}
      {systemManaged && (
        <div className={`dsh-kb-system-note${manualRecovery ? ' dsh-kb-system-note--interrupted' : ''}`} role="status">
          {runtime?.v2 && task.status === 'blocked'
            ? <>{showUnblock ? '可申请复核，条件满足后继续原卡。' : '阻塞条件尚未核实。'}{attention.reason}</>
            : manualRecovery || (runtime?.v2 && task.status === 'interrupted')
            ? <>中断：{compactInterruptionReason(attention.reason)}</>
            : <>系统正在处理，无需操作。技术诊断保留在审计记录中。
              {attention.reason ? <span className="dsh-kb-system-note__detail">{attention.reason}</span> : null}</>}
        </div>
      )}
      {attention.kind === 'paused' && (
        <div className="dsh-kb-system-note" role="status">已按你的操作暂停。</div>
      )}
      {humanDecision && (
        <div className="dsh-kb-system-note" role="status">
          需要你决定：{attention.reason || '当前任务需要业务决策。'}
        </div>
      )}
      {decision ? <DecisionSummary decision={decision} showDiagnostic /> : null}
      {waiting && task.status !== 'done' ? (
        <section className="dsh-kb-system-note" aria-label="当前等待">
          <div>当前等待：{waiting.waitingFor}</div>
          <div>下一步：{waiting.nextStep}</div>
          {waiting.risk ? <div>风险：{waiting.risk}</div> : null}
        </section>
      ) : null}
      <div role="tablist" aria-label="任务详情">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>
      {tab === 'overview' && (
        <section role="tabpanel">
          <h4>Workflow 上下文</h4>
          <p>{props.upstream.at(-1)?.title ?? '无上游'} → {task.title} → {props.downstream[0]?.title ?? '无下游'}</p>
          <dl>
            <dt>Profile</dt><dd>{task.assignee.toUpperCase()} / {ROLE_NAME[task.assignee]}</dd>
            <dt>当前任务责任角色</dt><dd>当前任务责任角色：{task.assignee.toUpperCase()} / {ROLE_NAME[task.assignee]}</dd>
            <dt>下一处理方</dt><dd>下一处理方：{nextHandler
              ? `${nextHandler.assignee.toUpperCase()} / ${ROLE_NAME[nextHandler.assignee]}（${nextHandler.taskId}）`
              : '未知（无持久路由记录）'}</dd>
            <dt>状态</dt><dd>{progressLabel}</dd>
            {waiting ? (<><dt>当前等待</dt><dd>{waiting.waitingFor}</dd><dt>下一步</dt><dd>{waiting.nextStep}</dd></>) : null}
            {chainProgress ? <><dt>整链状态</dt><dd>整链状态：{chainProgress}</dd></> : null}
            <dt>Chain</dt><dd>{chain.title}</dd>
            <dt>优先级</dt><dd>{task.priority}</dd>
            <dt>心跳</dt><dd>{task.heartbeats.length}</dd>
            <dt>依赖</dt><dd>{props.parentTasks && props.parentTasks.length > 0 ? props.parentTasks.map((p) => p.title).join(' → ') : '无'}</dd>
            <dt>尝试次数</dt><dd>{task.attempts} 次{!systemManaged && task.status === 'failed' ? ' · 可立即重试' : !systemManaged && task.status === 'blocked' ? ' · 解除阻塞后可重试' : ''}</dd>
            {blockInfo && !systemManaged && (<><dt>阻塞诊断</dt><dd>{blockCategoryLabel(blockInfo.category)} · 责任方：{blockOwnerLabel(blockInfo.owner)} · blocked {blockInfo.blockCount} 次 · 已解除 {blockInfo.unblockCount} 次 · 上次处置：{blockDispositionLabel(blockInfo.lastDisposition)}</dd></>)}
          </dl>
          <p>{task.body || '无附加任务描述'}</p>
          {contractEvidence && (
            <section className="dsh-kb-contract-evidence" aria-label="v2 协议证据">
              <h4>v2 协议证据</h4>
              <dl>
                {task.assignee === 'd' && task.mode === 'execute' && (
                  <>
                    <dt>D GREEN运行</dt><dd>D GREEN运行：{runStatusLabel(contractEvidence.runStatus)}</dd>
                    <dt>D GREEN失败</dt>
                    <dd>D GREEN失败：{contractEvidence.greenFailureCount === null || contractEvidence.greenFailureLimit === null
                      ? '未知' : `${contractEvidence.greenFailureCount}/${contractEvidence.greenFailureLimit}`}</dd>
                  </>
                )}
                <dt>PT真实返工</dt><dd>PT真实返工：{reviewRoundsLabel(contractEvidence.ptReviewRounds, contractEvidence.reviewRoundLimit)}</dd>
                <dt>DT真实返工</dt><dd>DT真实返工：{reviewRoundsLabel(contractEvidence.dtReviewRounds, contractEvidence.reviewRoundLimit)}</dd>
                {(task.assignee === 'd' || task.assignee === 'dt') && (
                  <><dt>验收结果</dt><dd>验收结果：未知（ReviewResult 内容未读取）</dd></>
                )}
              </dl>
            </section>
          )}
        </section>
      )}
      {tab === 'timeline' && (
        <section role="tabpanel">
          {(() => {
            const items = foldTimeline(timeline);
            return (
              <ol className="dsh-kb-timeline">
                {items.map((item, i) => (
                  <li
                    key={item.seq}
                    className={`dsh-kb-timeline__item dsh-kb-timeline__item--${item.status}${i === 0 ? ' dsh-kb-timeline__item--latest' : ''}`}
                    data-exception={item.exception || undefined}
                  >
                    <div className="dsh-kb-timeline__axis">
                      <span className="dsh-kb-timeline__dot" aria-hidden="true" />
                    </div>
                    <div className="dsh-kb-timeline__body">
                      <div className="dsh-kb-timeline__row">
                        <strong className="dsh-kb-timeline__label">
                          {item.count ? `${item.label}（${item.count} 次）` : item.label}
                        </strong>
                        <time dateTime={new Date(item.at).toISOString()}>{formatTime(item.at)}</time>
                      </div>
                      {item.summary && <p className="dsh-kb-timeline__summary" title={item.summary}>{item.summary}</p>}
                      <span className="dsh-kb-timeline__author">{item.author}</span>
                    </div>
                  </li>
                ))}
              </ol>
            );
          })()}
        </section>
      )}
      {tab === 'handoff' && (
        <section role="tabpanel">
          {props.parentTasks && props.parentTasks.length > 0 && (
            <>
              <h4>父任务原文</h4>
              {props.parentTasks.map((p) => (
                <p key={p.id}><strong>{p.title}</strong>{p.body ? `：${p.body}` : '（无正文）'}</p>
              ))}
            </>
          )}
          {props.parentHandoffs.length > 0 && (
            <>
              <h4>父任务交接</h4>
              {props.parentHandoffs.map((h, i) => (
                <p key={i}><strong>{h.summary}</strong> {formatValue(h.metadata)}</p>
              ))}
            </>
          )}
          <h4>当前任务交接</h4>
          <p>{handoff?.summary ?? '当前任务尚无交接'}</p>
          {handoff && Object.entries(handoff.metadata).map(([key, value]) => (
            <p key={key}><strong>{key}</strong>: {formatValue(value)}</p>
          ))}
        </section>
      )}
      {tab === 'spec' && (
        <section role="tabpanel">
          <h4>Problem</h4><p>{specCard?.sections.problem ?? '无规格卡'}</p>
          <h4>Solution</h4><p>{specCard?.sections.solution ?? '无'}</p>
          <h4>User stories</h4><p>{specCard?.sections.user_stories.join('; ') || '无'}</p>
          <h4>Implementation decisions</h4><p>{specCard?.sections.impl_decisions.join('; ') || '无'}</p>
          <h4>Testing</h4><p>{specCard?.sections.testing ?? '无'}</p>
          <h4>Out of scope</h4><p>{specCard?.sections.out_of_scope ?? '无'}</p>
          <h4>附件</h4>
          {specCard && specCard.attachments.length > 0 ? (
            <ul className="dsh-kb-spec-attachments">
              {specCard.attachments.map((a) => (
                <li key={`${a.name}-${a.ref}`}>
                  <span className="dsh-kb-spec-attachment__kind">{a.kind}</span>
                  <strong>{a.name}</strong> <code>{a.ref}</code>
                </li>
              ))}
            </ul>
          ) : <p>无附件</p>}
        </section>
      )}
      {tab === 'comments' && (
        <section role="tabpanel">
          {comments.map((event) => (
            <p key={event.seq}>
              <strong>{event.author}</strong> <time dateTime={new Date(event.at).toISOString()}>{formatTime(event.at)}</time>
              : {String(event.payload['body'])}
            </p>
          ))}
          {!props.readOnly && (
            <div>
              <textarea className="dsh-kb-comment-input" aria-label="添加评论" rows={2}
                placeholder="添加评论，回车发送" value={comment} disabled={sending || continueBusy}
                onChange={event => { setComment(event.target.value); setCommentStatus(''); }}
                onKeyDown={event => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  void submitComment();
                }} />
              <button type="button" disabled={!comment.trim() || sending || continueBusy} onClick={() => void submitComment()}>
                {sending ? '发送中…' : '发送评论'}
              </button>
              <small> Shift + Enter 换行，发送评论不会启动任务。</small>
              {commentStatus && <div role="status">{commentStatus}</div>}
            </div>
          )}
        </section>
      )}
      {/* 豁免评审弹窗（2026-09-15）：由行内编辑改为弹窗确认——行内输入框会挤压 header 按钮（文字被迫竖排） */}
      {!props.readOnly && showUnblock && pending?.kind === 'unblock' && (
        <div className="dsh-kb-rename-overlay" onClick={(e) => { e.stopPropagation(); if (!unblockBusy) { setPending(null); setUnblockError(null); } }}>
          <div
            className="dsh-kb-rename-modal"
            role="dialog"
            aria-modal="true"
            aria-label="解除阻塞"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dsh-kb-rename-modal__label">解除阻塞</div>
            <div className="dsh-kb-delete-modal__text">
              「{task.title}」（{task.id}）现在停在这里，先看清原因，再决定让它怎么继续。
            </div>
            <div className="dsh-kb-unblock-diagnosis" aria-label="阻塞诊断">
              <div><strong>阻塞类型：</strong>{blockCategoryLabel(blockInfo?.category ?? 'unknown')}</div>
              <div><strong>谁该处理：</strong>{blockOwnerLabel(blockInfo?.owner ?? 'unknown')}</div>
              <div><strong>历史：</strong>blocked {blockInfo?.blockCount ?? 0} 次 · 已解除 {blockInfo?.unblockCount ?? 0} 次{blockInfo?.lastResult === 'reblocked' ? ' · 上次解除后仍失败' : ''}</div>
              {blockInfo && blockInfo.failedChecks.length > 0 && (
                <div><strong>卡住的检查：</strong><ul>{blockInfo.failedChecks.map((check) => <li key={check}>{check}</li>)}</ul></div>
              )}
            </div>
            <fieldset className="dsh-kb-unblock-choice">
              <legend>让它怎么继续</legend>
              {([
                ['continue', '继续修（原卡续跑）', '环境恢复后，填写说明并从原卡继续'],
                ['external-fixed', '我改好了外部条件', '例如工具已安装、依赖已恢复，让它重新验证'],
                ['redirect', '换个方向', '给出新指令；涉及已批准范围时仍走正式修订'],
                ['abandon', '放弃重建', '归档本卡，新派同角色卡，继承父任务与合同'],
              ] as const).filter(([value]) => !props.dispositions || props.dispositions.includes(value)).map(([value, label, hint]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={`unblock-disposition-${task.id}`}
                    value={value}
                    checked={pending.disposition === value}
                    onChange={() => { setPending({ ...pending, disposition: value }); if (unblockError) setUnblockError(null); }}
                  />
                  <span><strong>{label}</strong><small>{hint}</small></span>
                </label>
              ))}
            </fieldset>
            <input
              className="dsh-kb-comment-input"
              aria-label="补充说明"
              placeholder={pending.disposition === 'continue' ? '说明要角色重点修正什么（必填）' : pending.disposition === 'external-fixed' ? '说明你修好了什么（必填）' : pending.disposition === 'redirect' ? '说明新方向（必填）' : pending.disposition === 'abandon' ? '说明为什么放弃重建（必填）' : '请先选择处置方式'}
              disabled={!pending.disposition}
              value={pending.value}
              onChange={(e) => { setPending({ ...pending, value: e.target.value }); if (unblockError) setUnblockError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void submitUnblock(); }}
            />
            <div className="dsh-kb-rename-modal__hint">{pending.disposition ? `处置「${pending.disposition === 'continue' ? '继续修' : pending.disposition === 'external-fixed' ? '外部已修复' : pending.disposition === 'redirect' ? '换方向' : '放弃重建'}」；说明会写入事件审计。` : '先选一个处置方式，输入框才会启用。'}</div>
            {unblockError && <div className="dsh-kb-delete-modal__error" role="alert">{unblockError}</div>}
            {unblockOk && <div className="dsh-kb-rename-modal__success" role="status">{pending.disposition === 'abandon' ? '✓ 已归档原卡并创建替代卡' : '✓ 已解除阻塞，任务可继续处理'}</div>}
            <div className="dsh-kb-rename-modal__actions">
              <button type="button" className="dsh-kb-rename-cancel" disabled={unblockBusy} onClick={() => { setPending(null); setUnblockError(null); }}>取消</button>
              <button type="button" className="dsh-kb-rename-save" disabled={unblockBusy || unblockOk} onClick={() => void submitUnblock()}>
                {unblockOk ? '已提交' : unblockBusy ? '处理中…' : pending.disposition === 'abandon' ? '确认放弃并重建' : '确认解除'}
              </button>
            </div>
          </div>
        </div>
      )}
      {!props.readOnly && pending?.kind === 'waive' && (
        <div className="dsh-kb-rename-overlay" onClick={(e) => { e.stopPropagation(); if (!waiveBusy) { setPending(null); setWaiveError(null); } }}>
          <div
            className="dsh-kb-rename-modal"
            role="dialog"
            aria-modal="true"
            aria-label="豁免评审"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="dsh-kb-rename-modal__label">豁免评审</div>
            <div className="dsh-kb-delete-modal__text">
              豁免「{task.title}」（{task.id}）的评审结论：被评审卡置为 waived，链路按评审通过继续推进（该评审的遗留问题仍作为非阻塞建议传下游）。请填写豁免理由。
            </div>
            <input
              className="dsh-kb-comment-input"
              aria-label="豁免理由"
              placeholder="豁免理由（必填）"
              autoFocus
              value={pending.value}
              onChange={(e) => { setPending({ kind: 'waive', value: e.target.value }); if (waiveError) setWaiveError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void submitWaive(); }}
            />
            <div className="dsh-kb-rename-modal__hint">豁免理由必填（审计留痕）；填写后点「确认豁免」。</div>
            {waiveWarning && <div className="dsh-kb-delete-modal__error" role="alert">{waiveWarning}</div>}
            {waiveError && <div className="dsh-kb-delete-modal__error" role="alert">{waiveError}</div>}
            {waiveOk && <div className="dsh-kb-rename-modal__success" role="status">✓ 已豁免，链路将继续推进</div>}
            <div className="dsh-kb-rename-modal__actions">
              <button type="button" className="dsh-kb-rename-cancel" disabled={waiveBusy} onClick={() => { setPending(null); setWaiveError(null); setWaiveWarning(null); setWaiveOk(false); }}>{waiveOk ? '关闭' : '取消'}</button>
              <button type="button" className="dsh-kb-rename-save" disabled={waiveBusy || waiveOk} onClick={() => void submitWaive()}>
                {waiveOk ? '已豁免' : waiveBusy ? '豁免中…' : '确认豁免'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
