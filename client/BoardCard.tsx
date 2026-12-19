import { blockCategoryLabel, blockOwnerLabel, type TaskCardView } from './workflow-model.js';
import { openSession, useSessionIds } from './session-bridge.js';

/** T26：双行 Profile 任务卡。Profile 只用于头像/节点强调，不整卡染色。
 *  角色卡标题不可改（仅需求链标题可改），根元素为 div role=button。
 *  「会话」按钮：真实会话（resumeSessionId ?? sessionId）在宿主列表时显示，点击应用内跳转，不触发开详情；
 *  跳会话后经 onOpenView('chat', sessionId) 切回对话视图（openView 由宿主 conversation shell 经 owner props 下发）。 */
export function BoardCard(props: { view: TaskCardView; onOpen: (taskId: string) => void; onOpenView?: (view: string, focus: string) => void }) {
  const { view } = props;
  const { task } = view;
  const evidence = view.contractEvidence;
  const blocked = view.lineState === 'blocked' && view.dependencyLabel.length > 0;
  const systemManaged = view.attention === 'system' && (task.status === 'interrupted' || task.status === 'blocked' || task.status === 'failed');
  const progressLabel = view.progressLabel;
  const sessionIds = useSessionIds();
  const sessionId = task.resumeSessionId ?? task.sessionId;
  const runStatus = evidence?.runStatus === 'not-run' ? '未执行'
    : evidence?.runStatus === 'failure' ? '失败'
      : evidence?.runStatus === 'run-fault' ? '运行故障'
        : evidence?.runStatus === 'satisfied' ? '本次执行满足（非验收）'
          : '未知 / 阻塞';
  const greenFailures = evidence?.greenFailureCount === null || evidence?.greenFailureLimit === null
    ? '未知' : `${evidence?.greenFailureCount}/${evidence?.greenFailureLimit}`;
  const rounds = (value: number | null | undefined) => value === null || value === undefined
    ? `未知/${evidence?.reviewRoundLimit ?? 3}` : `${value}/${evidence?.reviewRoundLimit ?? 3}`;
  return (
    <div
      role="button"
      tabIndex={0}
      className={`dsh-kb-task dsh-kb-task--${view.lineState}${view.related ? ' dsh-kb-task--related' : ''}`}
      data-selected={view.selected || undefined}
      onClick={() => props.onOpen(task.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onOpen(task.id); }
      }}
      aria-label={`${view.phase} ${task.title} ${progressLabel}`}
    >
      <span className={`dsh-kb-profile dsh-kb-profile--${task.assignee}`}>{task.assignee.toUpperCase()}</span>
      <span className="dsh-kb-task__title">{task.title}</span>
      <span className="dsh-kb-task__status-row">
        {sessionIds.has(sessionId) && (
          <button
            type="button"
            className="dsh-kb-task__session"
            onClick={(e) => {
              e.stopPropagation();
              openSession(sessionId);
              props.onOpenView?.('chat', sessionId);
              // 宿主会话切换异步落位，首次 openView 偶发写入旧会话 store 被吞；500ms 后重试兜底。
              // 若首枪已生效，看板 tab 卸载，回调只是幂等的 store 写入，无副作用；不设 unmount 清理是有意为之。
              window.setTimeout(() => props.onOpenView?.('chat', sessionId), 500);
            }}
            onKeyDown={(e) => { e.stopPropagation(); }}
          >
            会话
          </button>
        )}
        <span className="dsh-kb-task__status">{progressLabel}</span>
      </span>
      <span className="dsh-kb-task__meta">
        {view.phase} · {view.activityLabel}{!blocked && view.dependencyLabel ? ` · ${view.dependencyLabel}` : ''}
      </span>
      {/* The real stop reason of the card, from the shared runtime view. A card
          that waits for a blocked upstream shows that upstream card instead of
          pretending to be blocked itself. The card's own stop reason always
          wins: the derived wait never replaces it. */}
      {view.runtime.stop ? (
        <span className="dsh-kb-task__warn">
          <span>{view.runtime.stop.detail}</span>
        </span>
      ) : view.runtime.waitingFor ? (
        <span className="dsh-kb-task__warn">
          <span>等待上游 {view.runtime.waitingFor.taskId}{view.runtime.waitingFor.stop ? `：${view.runtime.waitingFor.stop.detail}` : ''}</span>
        </span>
      ) : null}
      {blocked && (
        <span className="dsh-kb-task__warn">
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path d="M8 1.5 14.5 13.5h-13L8 1.5Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <path d="M8 6.2v3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="8" cy="11.6" r="0.9" fill="currentColor" />
          </svg>
          <span>{view.dependencyLabel}</span>
        </span>
      )}
      {view.blockInfo && !systemManaged && (
        <span className="dsh-kb-task__blockinfo" aria-label="阻塞诊断">
          <span>{blockCategoryLabel(view.blockInfo.category)} · {blockOwnerLabel(view.blockInfo.owner)}</span>
          <span>blocked {view.blockInfo.blockCount} 次 · 已解除 {view.blockInfo.unblockCount} 次</span>
        </span>
      )}
      {systemManaged && (
        <span className="dsh-kb-task__blockinfo" aria-label="系统处理">
          <span>系统正在处理，无需操作</span>
        </span>
      )}
      {view.waiting && (task.status === 'running' || task.status === 'todo' || task.status === 'ready' || task.status === 'interrupted' || task.status === 'blocked' || task.status === 'failed') && (
        <span className="dsh-kb-task__blockinfo" aria-label="当前等待与下一步">
          <span>当前等待：{view.waiting.waitingFor}</span>
          <span>下一步：{view.waiting.nextStep}</span>
        </span>
      )}
      {view.decision && (
        <span className="dsh-kb-task__blockinfo" aria-label="待你决定摘要">
          <span>{view.decision.title}：{view.decision.fact}</span>
          {view.decision.suggestion ? <span>建议：{view.decision.suggestion}</span> : null}
        </span>
      )}
      {evidence && task.assignee === 'd' && task.mode === 'execute' && (
        <span className="dsh-kb-task__contract" aria-label="v2 协议证据">
          <span>D GREEN运行：{runStatus}</span>
          <span>D GREEN失败：{greenFailures}</span>
          <span>PT真实返工：{rounds(evidence.ptReviewRounds)}</span>
          <span>DT真实返工：{rounds(evidence.dtReviewRounds)}</span>
        </span>
      )}
      {evidence && task.assignee === 'pt' && (
        <span className="dsh-kb-task__contract">PT真实返工：{rounds(evidence.ptReviewRounds)}</span>
      )}
      {evidence && task.assignee === 'dt' && (
        <span className="dsh-kb-task__contract">DT真实返工：{rounds(evidence.dtReviewRounds)}</span>
      )}
    </div>
  );
}
