import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createBoardStore, type BoardStore } from './board-store.js';
import { useKanbanBoard } from './useKanbanBoard.js';
import { buildRuntimeView } from '../src/dispatcher/runtime-view.js';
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
  const runtime = buildRuntimeView(board, task);
  if (runtime.lifecycle === 'interrupted' && runtime.actions.some(action => action.kind === 'continue')) {
    return (
      <section className="dsh-kb-completion-receipt" role="status" aria-label="任务中断">
        <strong>本轮执行已停止</strong>
        <p>可以直接提问，任务保持中断。要恢复执行，请在看板补充说明并点击「继续」。</p>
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
