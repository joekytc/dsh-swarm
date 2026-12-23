import { useEffect, useMemo, useRef, useState } from 'react';
import type { Handoff, Task } from '../src/domain/types.js';
import type { BoardClientSnapshot } from './board-store.js';
import { deriveWorkflowBoard, type ChainFilter } from './workflow-model.js';
import { WorkflowRail } from './WorkflowRail.js';
import { TaskDrawer } from './TaskDrawer.js';

export interface BoardViewState {
  collapsed: string[] | null;
  query: string;
  statusFilter: ChainFilter[];
  showHistory: boolean;
  selectedId: string | null;
  scrollTop: number;
}

export function createBoardViewState(): BoardViewState {
  return { collapsed: null, query: '', statusFilter: [], showHistory: false, selectedId: null, scrollTop: 0 };
}

/** T26/T27/T32：列表（多链路垂直轨道）↔ 原位任务详情切换；归档筛选、详情未读提示、乐观操作失败回滚后的可重试错误。
 *  新挂载默认只展开首条链；其余链的展开状态以 chain ID 留在当前组件实例中。 */
export function KanbanBoard(props: {
  snapshot: BoardClientSnapshot;
  viewState?: BoardViewState;
  postAction(action: unknown): Promise<unknown>;
  /** purge 类操作无事件流，成功后需重拉权威快照。 */
  onResync?(): Promise<void>;
  /** 会话跳转后切回对话视图：透传给 WorkflowRail→BoardCard，由宿主 conversation shell owner props（openView）下发。 */
  onOpenView?(view: string, focus: string): void;
}) {
  const { board } = props.snapshot;
  const [collapsed, setCollapsed] = useState<Set<string> | null>(() => props.viewState?.collapsed ? new Set(props.viewState.collapsed) : null);
  const [query, setQuery] = useState(() => props.viewState?.query ?? '');
  const [statusFilter, setStatusFilter] = useState<Set<ChainFilter>>(() => new Set(props.viewState?.statusFilter ?? []));
  const [showHistory, setShowHistory] = useState(() => props.viewState?.showHistory ?? false);
  const [selectedId, setSelectedId] = useState<string | null>(() => props.viewState?.selectedId ?? history.state?.kanbanTaskId ?? null);
  const [failedAction, setFailedAction] = useState<{ taskId: string; action: unknown } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const saved = useRef<{ collapsed: string[]; scrollTop: number }>({
    collapsed: props.viewState?.collapsed ?? [], scrollTop: props.viewState?.scrollTop ?? 0,
  });
  const snapshotRef = useRef(props.snapshot);
  snapshotRef.current = props.snapshot;
  const detailOpenedSeq = useRef<number | null>(null);

  useEffect(() => {
    if (!props.viewState) return;
    Object.assign(props.viewState, {
      collapsed: collapsed ? [...collapsed] : null,
      query, statusFilter: [...statusFilter], showHistory, selectedId,
    });
  }, [props.viewState, collapsed, query, statusFilter, showHistory, selectedId]);

  useEffect(() => {
    if (!selectedId && listRef.current && props.viewState) listRef.current.scrollTop = props.viewState.scrollTop;
  }, [selectedId, props.viewState]);

  useEffect(() => {
    const onPop = () => {
      const id = history.state?.kanbanTaskId ?? null;
      detailOpenedSeq.current = id ? snapshotRef.current.lastSeq : null;
      setSelectedId(id);
      if (!id) {
        setCollapsed(new Set(saved.current.collapsed));
        requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = saved.current.scrollTop; });
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedId) history.back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId]);

  const views = useMemo(() => {
    if (!board) return [];
    const now = Date.now();
    const primary = deriveWorkflowBoard(board, { selectedTaskId: selectedId, now, statusFilter });
    if (!showHistory || statusFilter.size !== 0) return primary;
    const known = new Set(primary.map(view => view.chain.id));
    const completed = deriveWorkflowBoard(board, { selectedTaskId: selectedId, now, statusFilter: new Set(['completed']) });
    return [...primary, ...completed.filter(view => !known.has(view.chain.id))];
  }, [board, selectedId, statusFilter, showHistory]);
  const visibleViews = useMemo(
    () => views.filter(view => showHistory ? view.chain.executionContractVersion !== 2 : view.chain.executionContractVersion === 2),
    [views, showHistory],
  );
  const initialCollapsed = new Set(visibleViews.slice(1).map((view) => view.chain.id));
  const collapsedChainIds = collapsed ?? initialCollapsed;

  const runAction = async (action: unknown) => {
    try {
      return await props.postAction(action);
    } catch (error) {
      const a = action as { taskId?: string; type?: string };
      // These forms retry their current draft, never a stale request from the banner.
      setFailedAction(a.type === 'continue' || a.type === 'comment' ? null : { taskId: a.taskId ?? '', action });
      throw error;
    }
  };

  /** 状态筛选：多选并集；再次点击取消选中。 */
  const toggleFilter = (f: ChainFilter) => {
    setStatusFilter((current) => {
      const next = new Set(current);
      if (next.has(f)) next.delete(f); else next.add(f);
      return next;
    });
  };

  /** 折叠面板：点击链路标题切换折叠/展开，状态按 chain ID 保存在本次组件挂载期间。 */
  const toggleChain = (chainId: string) => {
    setCollapsed((current) => {
      const next = new Set(current ?? initialCollapsed);
      if (next.has(chainId)) next.delete(chainId); else next.add(chainId);
      return next;
    });
  };

  if (!board) {
    return <div className="dsh-kb-loading">加载看板…</div>;
  }

  const selectedView = selectedId
    ? views.flatMap((v) => v.tasks).find((v) => v.task.id === selectedId) ?? null
    : null;

  if (selectedView) {
    const task: Task = selectedView.task;
    const chain = board.chains.get(task.chainId)!;
    const chainView = views.find((v) => v.chain.id === task.chainId);
    const specCard = chain.specCardId ? board.specCards.get(chain.specCardId) ?? null : null;
    const handoff = board.handoffs.get(task.id) ?? null;
    const parentHandoffs: Handoff[] = task.parents
      .map((id) => board.handoffs.get(id))
      .filter((h): h is Handoff => h !== undefined);
    const parentTasks: Task[] = task.parents
      .map((id) => board.tasks.get(id))
      .filter((t): t is Task => t !== undefined);
    const chainTasks = chainView?.tasks ?? [];
    const selectedIndex = chainTasks.findIndex((v) => v.task.id === task.id);
    const related = chainTasks.filter((v) => v.related).map((v) => v.task);
    const upstream = related.filter((t) => chainTasks.findIndex((v) => v.task.id === t.id) < selectedIndex);
    const downstream = related.filter((t) => chainTasks.findIndex((v) => v.task.id === t.id) > selectedIndex);
    // T32：详情打开后到达的该任务新事件 → 头部未读提示，不自动切换 tab/列表
    const unreadCount = board.events.filter((e) => e.taskId === task.id && e.seq > (detailOpenedSeq.current ?? props.snapshot.lastSeq)).length;
    const continueAction = selectedView.runtime.actions.find(action => action.kind === 'continue') ?? null;
    const rotateSessionAction = selectedView.runtime.actions.find(action => action.kind === 'rotate-session') ?? null;
    return (
      <TaskDrawer
        key={JSON.stringify([task.id, task.blockedEpochId, continueAction?.interruptionId])}
        dispositions={selectedView.runtime.actions.find(action => action.kind === 'disposition')?.dispositions ?? []}
        continueAction={continueAction}
        rotateSessionAction={rotateSessionAction}
        runtime={selectedView.runtime}
        chainProgress={chainView?.progressLabel ?? null}
        decision={selectedView.decision}
        chainDecision={chainView?.decision ?? null}
        waiting={selectedView.waiting}
        task={task}
        chain={chain}
        events={board.events}
        handoff={handoff}
        parentHandoffs={parentHandoffs}
        parentTasks={parentTasks}
        specCard={specCard}
        upstream={upstream}
        downstream={downstream}
        unreadCount={unreadCount}
        actionError={props.snapshot.actionError}
        readOnly={task.status === 'archived' || chain.executionContractVersion !== 2}
        onRetry={failedAction && failedAction.taskId === task.id ? () => void runAction(failedAction.action) : undefined}
        onComment={(body) => runAction({ type: 'comment', taskId: task.id, body })}
        onAction={(action) => runAction(action)}
        onClose={() => {
          if (history.state?.kanbanTaskId === selectedId) history.back();
          else setSelectedId(null);
        }}
      />
    );
  }

  const openTask = (taskId: string) => {
    detailOpenedSeq.current = props.snapshot.lastSeq;
    saved.current = { collapsed: [...collapsedChainIds], scrollTop: listRef.current?.scrollTop ?? 0 };
    history.pushState({ ...history.state, kanbanTaskId: taskId }, '');
    setSelectedId(taskId);
  };

  return (
    <div className="dsh-kb-tab-body" ref={listRef} onScroll={event => {
      if (props.viewState) props.viewState.scrollTop = event.currentTarget.scrollTop;
    }}>
      <div className="dsh-kb-toolbar">
        <button type="button" className="dsh-kb-filter" aria-pressed={showHistory} onClick={() => setShowHistory(value => !value)}>
          {showHistory ? '返回 V2 需求链' : '历史链'}
        </button>
        <input
          aria-label="搜索链路"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索链路/任务"
        />
      </div>
      {showHistory && ![...board.chains.values()].some(chain => chain.executionContractVersion !== 2)
        ? <div className="dsh-kb-empty" role="status">暂无历史需求链</div>
        : <WorkflowRail
        chains={visibleViews}
        collapsedChainIds={collapsedChainIds}
        query={query}
        statusFilter={statusFilter}
        onToggleFilter={toggleFilter}
        onToggleChain={toggleChain}
        onOpenTask={openTask}
        onOpenView={props.onOpenView}
        onConfirmAudit={(chainId) => void runAction({ type: 'confirm-audit', chainId })}
        onRenameChain={(chainId, title) => void runAction({ type: 'rename', chainId, title })}
        // 2026-09-15 恢复能力：直连 postAction（失败 throw 由弹窗展示；无乐观更新，走服务端事件收敛）
        onReopenChain={(chainId, reason) => props.postAction({ type: 'reopen-chain', chainId, reason }).then(() => undefined)}
        // Task 8A：链级人工验收。看板与对话共用同一提交服务，讨论草稿不推进状态。
        onSaveAcceptanceDraft={(chainId, round, candidateDigest, notes, results, issues) => props.postAction({
          type: 'acceptance-draft', chainId, round, candidateDigest, notes: [notes],
          issues: issues ?? [],
          // The per-scenario judgement is the human's own. The service
          // normalizes it against the approved candidate, so an unknown ref is
          // dropped and an unjudged scenario stays pending.
          results: results ?? [],
        }).then(() => undefined)}
        onSubmitAcceptanceIssues={(chainId, round, candidateDigest, issues) => props.postAction({
          type: 'acceptance-submit', chainId, round, candidateDigest, issues,
        }).then(() => undefined)}
        onAcceptDelivery={(chainId, round, candidateDigest, results) => props.postAction({
          type: 'acceptance-pass', chainId, round, candidateDigest,
          // The accepted results are the human's own recorded judgement — the
          // board never marks a scenario passed on its own. A scenario the
          // human did not judge stays pending, and the service refuses the
          // acceptance while a mandatory scenario is not passed.
          results: results ?? [],
          // The confirmation the trusted human channel issued for this exact
          // candidate. Without it the acceptance is refused: the board
          // cannot prove a human on its own.
          confirmation: (props.snapshot.board?.acceptances?.confirmations?.get(chainId) ?? [])
            .find((entry) => entry.round === round
              && entry.candidateDigest === candidateDigest)?.confirmation ?? '',
        }).then(() => undefined)}
        onDeleteChain={async (chainId) => {
          // 直连 postAction：失败 throw 上抛删除弹窗展示（runAction 吞错仅服务 TaskDrawer 重试条）
          await props.postAction({ type: 'delete', chainId });
          await props.onResync?.();
        }}
      />}
    </div>
  );
}
