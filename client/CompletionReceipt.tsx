import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createBoardStore, type BoardStore } from './board-store.js';
import { useKanbanBoard } from './useKanbanBoard.js';
import { buildRuntimeView } from '../src/dispatcher/runtime-view.js';
import type { Chain } from '../src/domain/types.js';
import type { createBoardConnectionScope } from './KanbanTab.js';
import {
  chainAcceptanceOf, chainAttentionKind, chainAuditOf, chainDecisionOf, chainProgressLabel, chainWaitingOf,
  taskAttentionOf, taskDecisionOf, taskWaitingOf,
} from './workflow-model.js';
import { DecisionSummary } from './DecisionSummary.js';

interface CompletionReceiptProps {
  session: { sessionId: string };
  store?: BoardStore;
}

function RoleReceipt({ sessionId, suppliedStore }: { sessionId: string; suppliedStore?: BoardStore }) {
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
  const chainWaiting = chain
    ? chainWaitingOf({
        chain,
        attention: chainAttention,
        progressLabel: chainProgress ?? '',
        blockedSummary: null,
        acceptance,
        audit,
        decisionRisk: chainDecision?.diagnostic ?? null,
      }, chainTasks)
    : null;
  const chainWaitingLine = chainWaiting
    ? <><p>整链等待：{chainWaiting.waitingFor}</p><p>整链下一步：{chainWaiting.nextStep}</p></>
    : null;
  const decision = chainDecision ?? (attention.kind === 'human-decision'
    ? taskDecisionOf(task, board.events, attention, runtime)
    : null);
  if (task.status === 'interrupted' && attention.kind === 'system') {
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>系统处理中</strong>
        <p>执行中断后系统正在处理，无需操作；技术诊断保留在审计记录中。</p>
        {chainLine}
        {waitingLine}
      </section>
    );
  }
  if (task.status === 'interrupted' && attention.kind === 'paused') {
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>已暂停</strong>
        <p>任务已按你的操作暂停。</p>
        {chainLine}
        {waitingLine}
      </section>
    );
  }
  if ((task.status === 'interrupted' || task.status === 'blocked') && attention.kind === 'human-decision') {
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
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>系统处理中</strong>
        <p>系统正在处理当前阻塞，无需操作；技术诊断保留在审计记录中。</p>
        {chainLine}
        {waitingLine}
      </section>
    );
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
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>{attention.kind === 'system' ? '系统处理中' : '执行失败'}</strong>
        <p>{attention.kind === 'system'
          ? '系统正在处理本次失败，无需操作；技术诊断保留在审计记录中。'
          : attention.reason || '任务执行失败，真实风险已记录。'}</p>
        {chainLine}
        {waitingLine}
      </section>
    );
  }
  if (task.status === 'done') {
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务状态">
        <strong>卡片已完成</strong>
        {chainLine}
        {chainWaitingLine}
        {waitingLine}
      </section>
    );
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
