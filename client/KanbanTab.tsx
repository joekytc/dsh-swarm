import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createBoardStore, type BoardStore } from './board-store.js';
import { useKanbanBoard } from './useKanbanBoard.js';
import { KanbanBoard, createBoardViewState, type BoardViewState } from './KanbanBoard.js';
import { ConnectionBanner } from './ConnectionBanner.js';

const viewStates = new WeakMap<BoardStore, BoardViewState>();

interface ConnectionGeneration {
  readonly id: number;
}

interface GenerationSource {
  getSnapshot(): ConnectionGeneration | undefined;
  subscribe(listener: () => void): () => void;
}

export function createBoardConnectionScope(generation: GenerationSource) {
  let current = generation.getSnapshot();
  let store: BoardStore | undefined;
  let users = 0;
  const unsubscribe = generation.subscribe(() => {
    const next = generation.getSnapshot();
    if (next !== current) {
      store?.stop();
      store = undefined;
      users = 0;
      current = next;
    }
  });
  return {
    generation,
    storeFor(value: ConnectionGeneration | undefined): BoardStore | undefined {
      if (!value || value !== current || value !== generation.getSnapshot()) return undefined;
      return store ??= createBoardStore();
    },
    attach(value: BoardStore): () => void {
      if (value !== store) return () => {};
      users++;
      if (users === 1) void value.start();
      return () => {
        if (value !== store) return;
        users--;
        if (users === 0) value.stop();
      };
    },
    dispose() {
      unsubscribe();
      store?.stop();
      store = undefined;
      users = 0;
      current = undefined;
    },
  };
}

export function createConnectionScopedKanbanTab(scope: ReturnType<typeof createBoardConnectionScope>) {
  return function ConnectionScopedKanbanTab(props: { openView?: (view: string, focus: string) => void }) {
    const generation = useSyncExternalStore(scope.generation.subscribe, scope.generation.getSnapshot, scope.generation.getSnapshot);
    const store = scope.storeFor(generation);
    if (!store) return <div className="dsh-kb-loading" role="status">等待连接…</div>;
    return <KanbanTab store={store} openView={props.openView} attachStore={scope.attach} />;
  };
}

/** T30：会话中心 conversation.view 第三个 tab（对话→轨迹→看板）。全高布局，无浮层/拖拽/宽度记忆。
 *  会话跳转后切回对话视图：宿主 conversation shell 经 owner props 下发 openView，透传至看板。 */
export function KanbanTab(props: { store?: BoardStore; openView?: (view: string, focus: string) => void; attachStore?: (store: BoardStore) => () => void } = {}) {
  const own = useMemo(() => props.store ?? createBoardStore(), [props.store]);
  const viewState = useMemo(() => {
    const current = viewStates.get(own) ?? createBoardViewState();
    viewStates.set(own, current);
    return current;
  }, [own]);
  const snapshot = useKanbanBoard(own);

  useEffect(() => {
    if (props.attachStore) return props.attachStore(own);
    if (props.store) return;
    void own.start();
    return () => own.stop();
  }, [own, props.store, props.attachStore]);

  return (
    <div className="dsh-kb-tab" role="region" aria-label="看板">
      <ConnectionBanner connection={snapshot.connection} lastSuccessAt={snapshot.lastSuccessAt} onRetry={() => void own.retry()} />
      {snapshot.board
        ? <KanbanBoard snapshot={snapshot} viewState={viewState} onOpenView={props.openView} postAction={(action) => own.postAction(action)} onResync={() => own.retry()} />
        : <div className="dsh-kb-loading">加载看板…</div>}
    </div>
  );
}
