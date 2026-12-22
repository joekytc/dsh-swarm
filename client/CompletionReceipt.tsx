import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createBoardStore, type BoardStore } from './board-store.js';
import { useKanbanBoard } from './useKanbanBoard.js';
import { buildRuntimeView } from '../src/dispatcher/runtime-view.js';
import type { Chain } from '../src/domain/types.js';
import type { createBoardConnectionScope } from './KanbanTab.js';
import {
  chainAcceptanceOf, chainAttentionKind, chainAuditOf, chainDecisionOf, chainProgressLabel,
  compactInterruptionReason, taskAttentionOf, taskDecisionOf, taskWaitingOf,
} from './workflow-model.js';
import { DecisionSummary } from './DecisionSummary.js';

interface CompletionReceiptProps {
  session: { sessionId: string };
  store?: BoardStore;
}

function RoleReceipt({ sessionId, suppliedStore }: { sessionId: string; suppliedStore?: BoardStore }) {
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string | null>(null);
  const store = useMemo(() => suppliedStore ?? createBoardStore(), [sessionId, suppliedStore]);
  const snapshot = useKanbanBoard(store);

  useEffect(() => {
    if (suppliedStore) return;
    void store.start();
    return () => store.stop();
  }, [store, suppliedStore]);

  const board = snapshot.board;
  if (!board) return null;
  const matching = [...board.tasks.values()].filter(task =>
    sessionId === `kbn-${task.id}` || task.sessionId === sessionId || task.resumeSessionId === sessionId);
  if (matching.length !== 1) return null;
  const task = matching[0]!;
  const runtime = buildRuntimeView(board, task);
  const attention = taskAttentionOf(task, board.events, runtime);
  const chain = board.chains.get(task.chainId);
  const chainTasks = [...board.tasks.values()].filter(value => value.chainId === task.chainId);
  const chainProgress = chain
    ? chainProgressLabel(chain, board.events, chainTasks, value => value.id === task.id ? runtime : buildRuntimeView(board, value))
    : null;
  const chainLine = chainProgress ? <p>整链状态：{chainProgress}</p> : null;
  const fallbackChain: Chain = {
    id: task.chainId, title: '', status: 'executing', rootTaskId: null,
    specCardId: null, ownerSessionId: '', workspaceDir: null, createdAt: 0,
  };
  const waiting = taskWaitingOf(task, chain ?? fallbackChain, board.events, runtime, chainTasks, chainProgress);
  const waitingLine = <><p>当前等待：{waiting.waitingFor}</p><p>下一步：{waiting.nextStep}</p></>;
  const acceptance = chain ? chainAcceptanceOf(chain.id, board) : null;
  const audit = chain ? chainAuditOf(chain.id, board) : null;
  const chainAttention = chain
    ? chainAttentionKind(chain, chainTasks, board.events, value => value.id === task.id ? runtime : buildRuntimeView(board, value))
    : 'unknown';
  const chainDecision = chain && chainProgress
    ? chainDecisionOf(chain, board.events, chainTasks, chainAttention, chainProgress, null, acceptance, audit)
    : null;
  const noticeKey = `${task.id}:${task.status}:${attention.kind}:${attention.reason ?? ''}`;
  const oneLineReceipt = (kind: 'error' | 'success' | 'info', icon: string, title: string, detail?: string) => {
    if (dismissedNoticeKey === noticeKey) return null;
    return (
      <section className={`dsh-kb-completion-receipt dsh-kb-completion-receipt--${kind}`} role="status" aria-label="任务状态">
        <span className="dsh-kb-completion-receipt__icon" aria-hidden="true">{icon}</span>
        <span className="dsh-kb-completion-receipt__text">
          <strong>{title}</strong>{detail ? <span>{detail}</span> : null}
        </span>
        <button type="button" className="dsh-kb-completion-receipt__close" aria-label="关闭提示"
          onClick={() => setDismissedNoticeKey(noticeKey)}>×</button>
      </section>
    );
  };
  const pendingRevisions = board.contracts
    ? [...board.contracts.revisionRequests.values()].filter(request => request.chainId === task.chainId
      && request.taskId === task.id
      && board.contracts?.recoveries.get(`revision:${request.candidate.id}`)?.step === 'requested')
    : [];
  const decision = chainDecision ?? (attention.kind === 'human-decision'
    ? taskDecisionOf(task, board.events, attention, runtime, pendingRevisions)
    : null);
  if (task.status === 'interrupted' && attention.kind === 'system') {
    const manualRecovery = runtime.v2 || runtime.actions.some(action => action.kind === 'continue');
    return oneLineReceipt('error', '!', manualRecovery ? '中断' : '系统处理中',
      manualRecovery ? compactInterruptionReason(attention.reason) : '无需操作');
  }
  if (task.status === 'interrupted' && attention.kind === 'paused') {
    return oneLineReceipt('info', 'Ⅱ', '任务已暂停');
  }
  if ((task.status === 'interrupted' || task.status === 'blocked' || task.status === 'done')
    && attention.kind === 'human-decision') {
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>待你决定</strong>
        <p>{attention.reason || '当前任务需要你做出业务决定。'}</p>
        {decision ? <DecisionSummary decision={decision} /> : null}
        {chainLine}
        {waitingLine}
      </section>
    );
  }
  if (task.status === 'blocked' && attention.kind === 'system') {
    if (runtime.v2) return oneLineReceipt('error', '!', '已阻塞', waiting.nextStep);
    return oneLineReceipt('error', '!', '系统处理中', '无需操作');
  }
  if (task.status === 'failed') {
    if (attention.kind === 'human-decision') {
      return (
        <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
          <strong>待你决定</strong>
          <p>{attention.reason || '任务执行失败，需要你做出业务决定。'}</p>
          {decision ? <DecisionSummary decision={decision} /> : null}
          {chainLine}
          {waitingLine}
        </section>
      );
    }
    return attention.kind === 'system'
      ? oneLineReceipt('error', '!', '系统处理中', '无需操作')
      : oneLineReceipt('error', '!', '执行失败', attention.reason || '真实风险已记录');
  }
  if (task.status === 'done') {
    return oneLineReceipt('success', '✓', '卡片已完成');
  }
  return null;
}

export function CompletionReceipt({ session, store }: CompletionReceiptProps) {
  const sessionId = session?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId.startsWith('kbn-t_')) return null;
  return <RoleReceipt key={sessionId} sessionId={sessionId} suppliedStore={store} />;
}

export function createConnectionScopedCompletionReceipt(scope: ReturnType<typeof createBoardConnectionScope>) {
  function AttachedReceipt({ session, store }: CompletionReceiptProps & { store: BoardStore }) {
    useEffect(() => scope.attach(store), [store]);
    return <CompletionReceipt session={session} store={store} />;
  }
  return function ConnectionScopedCompletionReceipt({ session }: CompletionReceiptProps) {
    const generation = useSyncExternalStore(scope.generation.subscribe, scope.generation.getSnapshot, scope.generation.getSnapshot);
    const store = scope.storeFor(generation);
    if (!store || !session?.sessionId?.startsWith('kbn-t_')) return null;
    return <AttachedReceipt session={session} store={store} />;
  };
}
