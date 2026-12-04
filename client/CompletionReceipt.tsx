import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createBoardStore, type BoardStore } from './board-store.js';
import { useKanbanBoard } from './useKanbanBoard.js';
import { nextHandlerOf } from './workflow-model.js';
import type { createBoardConnectionScope } from './KanbanTab.js';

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
  if (task.status !== 'done') return null;
  const handoff = board.handoffs.get(task.id);
  const completed = board.events.some(event =>
    event.kind === 'task/completed' && event.taskId === task.id && event.chainId === task.chainId);
  if (!handoff || !completed) return null;
  const next = nextHandlerOf(task, board.events);
  return (
    <section className="dsh-kb-completion-receipt" role="status" aria-label="完成回执">
      <strong>任务已完成</strong>
      <p>{handoff.summary}</p>
      <p>{next ? `下一处理方：${next.assignee.toUpperCase()}（${next.taskId}）` : '后续流转请查看看板。'}</p>
    </section>
  );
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
