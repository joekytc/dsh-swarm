import { describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildRuntimeView } from '../../src/dispatcher/runtime-view.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import type { Task } from '../../src/domain/types.js';

async function chainFixture(options: { adopted: boolean; executing?: boolean; version?: 2 | null }) {
  const dir = `/tmp/dsh-runtime-view-${Math.random().toString(36).slice(2)}`;
  const store = new FileEventStore(dir);
  const chainId = 'ch-view';
  const at = Date.now();
  await store.append({
    chainId, taskId: null, kind: 'chain/created', author: 'system', at,
    payload: {
      id: chainId, title: 'view', status: 'executing', rootTaskId: 't1',
      specCardId: null, ownerSessionId: 'owner', workspaceDir: dir,
      checklistContractVersion: null,
      executionContractVersion: options.version === null ? null : (options.version ?? 2),
      capabilities: null, createdAt: at,
    },
  });
  if (options.adopted) {
    await store.append({ chainId, taskId: null, kind: 'runtime/adopted', author: 'system', at,
      payload: { version: 1, policySnapshot: DEFAULT_RUNTIME_POLICY } });
  }
  if (options.executing !== false) {
    await store.append({ chainId, taskId: null, kind: 'chain/executing', author: 'system', at, payload: {} });
  }
  const task: Task = {
    id: 't1', chainId, title: 'D', body: '', assignee: 'd', status: 'todo', mode: 'execute',
    priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
    sessionId: 'kbn-t1', reworkOfTaskId: null, resumeSessionId: null,
    reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
  };
  await store.append({ chainId, taskId: task.id, kind: 'task/created', author: 'v', at, payload: { ...task } });
  await store.append({ chainId, taskId: task.id, kind: 'task/claimed', author: 'system', at, payload: {} });
  const service = new KanbanService(store);
  return { service, chainId, taskId: task.id, dir };
}

describe('shared runtime view', () => {
  it('reports a running card as running and offers only a comment', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const view = buildRuntimeView(state, state.tasks.get(taskId)!);

    expect(view.lifecycle).toBe('running');
    expect(view.v2).toBe(true);
    expect(view.activity).toBe('启动准备');
    expect(view.actions.map(action => action.kind)).toEqual(['comment']);
  });

  it('does not give a historical chain the new protocol', async () => {
    const { service, taskId } = await chainFixture({ adopted: false, version: null });
    const state = await service.snapshot();
    const view = buildRuntimeView(state, state.tasks.get(taskId)!);

    expect(view.v2).toBe(false);
    expect(view.stop).toBeNull();
    expect(view.identity).toBeNull();
  });

  it('offers only the implemented continue disposition on a V2 blocked card', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const blocked = { ...state.tasks.get(taskId)!, status: 'blocked' as const };
    const view = buildRuntimeView({ ...state, tasks: new Map(state.tasks).set(taskId, blocked) }, blocked);

    expect(view.lifecycle).toBe('blocked');
    expect(view.actions).toHaveLength(1);
    expect(view.actions[0]).toMatchObject({
      kind: 'disposition',
      reasonRequired: true,
      dispositions: ['continue'],
    });
  });

  it('replays a historical chain but refuses admission-less creation, writes and deletion', async () => {
    const { service, taskId } = await chainFixture({ adopted: false, version: null });
    const state = await service.snapshot();
    const blocked = { ...state.tasks.get(taskId)!, status: 'blocked' as const };
    const view = buildRuntimeView({ ...state, tasks: new Map(state.tasks).set(taskId, blocked) }, blocked);

    expect(view.v2).toBe(false);
    expect(view.actions).toEqual([{ kind: 'none' }]);
    await expect(service.createChain({ title: 'old', ownerSessionId: 'owner' }, 'human'))
      .rejects.toThrow('execution-contract-v2-admission-untrusted');
    await expect(service.comment(taskId, 'edit history', 'human')).rejects.toThrow('legacy-chain-read-only');
    await expect(service.deleteChain(blocked.chainId, 'human')).rejects.toThrow('legacy-chain-read-only');
    expect(service.snapshotSync().events).toEqual(state.events);
  });

  it('never reads a failure as a success', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const failed = { ...state.tasks.get(taskId)!, status: 'failed' as const };
    const view = buildRuntimeView({ ...state, tasks: new Map(state.tasks).set(taskId, failed) }, failed);

    expect(view.lifecycle).toBe('failed');
    expect(view.activity).toBe('失败');
    expect(view.delivery?.delivered).toBe(false);
  });

  it('shows a done card as delivered and offers no action', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const done = { ...state.tasks.get(taskId)!, status: 'done' as const };
    const view = buildRuntimeView({ ...state, tasks: new Map(state.tasks).set(taskId, done) }, done);

    expect(view.lifecycle).toBe('done');
    expect(view.delivery?.delivered).toBe(true);
    expect(view.actions.map(action => action.kind)).toEqual(['none']);
  });

  it('derives the blocked upstream card instead of blocking the waiting card', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const upstream = { ...state.tasks.get(taskId)!, id: 't-up', status: 'blocked' as const };
    const waiting = { ...state.tasks.get(taskId)!, id: 't-wait', status: 'ready' as const, parents: ['t-up'] };
    const next = {
      ...state,
      tasks: new Map(state.tasks).set('t-up', upstream).set('t-wait', waiting),
    };
    const view = buildRuntimeView(next, waiting);

    // The waiting card is not blocked itself and offers no disposition of its own.
    expect(view.lifecycle).toBe('ready');
    expect(view.actions.map(action => action.kind)).toEqual(['comment']);
    expect(view.waitingFor).toMatchObject({ taskId: 't-up', lifecycle: 'blocked' });
  });

  it('does not derive an upstream wait for a historical chain', async () => {
    const { service, taskId } = await chainFixture({ adopted: false });
    const state = await service.snapshot();
    const upstream = { ...state.tasks.get(taskId)!, id: 't-up', status: 'blocked' as const };
    const waiting = { ...state.tasks.get(taskId)!, id: 't-wait', status: 'ready' as const, parents: ['t-up'] };
    const next = {
      ...state,
      tasks: new Map(state.tasks).set('t-up', upstream).set('t-wait', waiting),
    };
    const view = buildRuntimeView(next, waiting);

    expect(view.waitingFor).toBeNull();
  });

  it('does not derive an upstream wait for a card that is itself blocked or done', async () => {
    const { service, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const upstream = { ...state.tasks.get(taskId)!, id: 't-up', status: 'blocked' as const };
    for (const status of ['blocked', 'done', 'archived'] as const) {
      const waiting = {
        ...state.tasks.get(taskId)!, id: 't-wait', status, parents: ['t-up'],
      };
      const next = {
        ...state,
        tasks: new Map(state.tasks).set('t-up', upstream).set('t-wait', waiting),
      };
      // The card's own state wins: the derived wait never replaces it.
      expect(buildRuntimeView(next, waiting).waitingFor).toBeNull();
    }
  });
});

