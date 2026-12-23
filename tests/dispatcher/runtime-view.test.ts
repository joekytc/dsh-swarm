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
      payload: { version: 1, policySnapshot: { ...DEFAULT_RUNTIME_POLICY, blockedDispositionVersion: 1 } } });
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
    await service.blockTask(taskId, 'runner-interrupted: offline', 'system');
    const state = await service.snapshot();
    const view = buildRuntimeView(state, state.tasks.get(taskId)!);

    expect(view.lifecycle).toBe('blocked');
    expect(view.actions).toHaveLength(1);
    expect(view.actions[0]).toMatchObject({
      kind: 'disposition',
      reasonRequired: true,
      dispositions: ['continue'],
    });
  });

  it('does not offer a blocked-card disposition while the chain itself is blocked', async () => {
    const { service, chainId, taskId } = await chainFixture({ adopted: true });
    await service.blockTask(taskId, 'runner-interrupted: offline', 'system');
    await service.blockChain(chainId, 'stall watchdog stopped the chain');
    const state = await service.snapshot();
    const view = buildRuntimeView(state, state.tasks.get(taskId)!);

    expect(state.chains.get(chainId)?.status).toBe('blocked');
    expect(view.lifecycle).toBe('blocked');
    expect(view.actions).toEqual([{ kind: 'none' }]);
  });

  it('offers session rotation instead of continue when the stored session is gone', async () => {
    const { service, chainId, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const target = { kind: 'task' as const, chainId, taskId };
    const stop = {
      id: 'session-gone', identity: { target, roundId: 'round', attemptId: 'attempt', sessionId: task.sessionId },
      target, code: 'activity-unknown' as const, category: 'session-protocol' as const,
      source: 'host' as const, confidence: 'verified' as const,
      detail: 'session-missing: creation receipt exists but stored session is absent. Reconcile the stored session binding before continuing.',
      evidenceRefs: [],
    };
    const interrupted = {
      ...state,
      tasks: new Map(state.tasks).set(taskId, { ...task, status: 'interrupted' as const }),
      runtime: {
        ...state.runtime,
        currentByTarget: new Map(state.runtime.currentByTarget).set(JSON.stringify(['task', chainId, taskId]), {
          target, roundId: 'round', attemptId: 'attempt', interruptionId: stop.id,
        }),
        interruptions: new Map(state.runtime.interruptions).set(stop.id, stop),
      },
    };
    const view = buildRuntimeView(interrupted, interrupted.tasks.get(taskId)!);
    expect(view.actions.some(action => action.kind === 'continue')).toBe(false);
    expect(view.actions).toContainEqual({
      kind: 'rotate-session', target, interruptionId: 'session-gone', sessionId: task.sessionId,
    });
  });

  it.each([
    ['workspace-unknown: missing', false],
    ['target-repo-path-unresolved: missing', false],
    ['session-identity-unknown: conflict', false],
    ['stale-reclaim: missing owner', false],
    ['model-unavailable: offline', true],
    ['gave_up: retry budget', true],
  ] as const)('exposes a disposition only for a matching recovery adapter: %s', async (reason, eligible) => {
    const { service, taskId } = await chainFixture({ adopted: true });
    await service.blockTask(taskId, reason, 'system');
    const state = await service.snapshot();
    const view = buildRuntimeView(state, state.tasks.get(taskId)!);
    expect(view.actions.some(action => action.kind === 'disposition')).toBe(eligible);
  });

  it('does not expose a limit continuation when no current quality window can be granted', async () => {
    const { service, chainId, taskId } = await chainFixture({ adopted: true });
    const state = await service.snapshot();
    const task = state.tasks.get(taskId)!;
    const chain = state.chains.get(chainId)!;
    const target = { kind: 'task' as const, chainId, taskId };
    const stop = {
      id: 'green-without-contract', identity: null, target, code: 'green-limit' as const,
      category: 'real-quality-failure' as const, source: 'gate' as const, confidence: 'verified' as const,
      detail: 'contract true-green failure budget exhausted', evidenceRefs: ['quality-obligation:obligation-a'],
    };
    const interrupted = {
      ...state,
      tasks: new Map(state.tasks).set(taskId, { ...task, status: 'interrupted' as const }),
      runtime: {
        ...state.runtime,
        currentByTarget: new Map(state.runtime.currentByTarget).set(JSON.stringify(['task', chainId, taskId]), {
          target, roundId: 'round', attemptId: 'attempt', interruptionId: stop.id,
        }),
        interruptions: new Map(state.runtime.interruptions).set(stop.id, stop),
      },
    };
    expect(chain.executionContractVersion).toBe(2);
    const view = buildRuntimeView(interrupted, interrupted.tasks.get(taskId)!);
    expect(view.lifecycle).toBe('interrupted');
    expect(view.actions.some(action => action.kind === 'continue')).toBe(false);
  });

  it('offers no disposition for a blocked D card whose revision request still awaits Ask Me, using only persisted events', async () => {
    const { service, chainId, taskId } = await chainFixture({ adopted: true });
    // A pending revision request with only the event stream (the board wire carries events, not contracts).
    const candidateDigest = 'a'.repeat(64);
    const candidate = {
      id: 'rev-t1-pending', ref: { id: 'rev-t1-pending', revision: 1, digest: candidateDigest },
      artifact: { path: 'objects/candidate.json', sha256: 'b'.repeat(64), mediaType: 'application/json', complete: true },
      requestingTaskId: taskId,
      policyRef: { id: 'p', revision: 1, digest: 'c'.repeat(64) },
      planRef: { id: 'plan', revision: 1, digest: 'd'.repeat(64) },
      codeDigest: 'e'.repeat(64),
    };
    const events = [
      ...service.snapshotSync().events,
      {
        seq: 90, chainId, taskId, kind: 'contract/revision-requested' as const,
        payload: { candidate, oldRefs: { policyRef: candidate.policyRef, planRef: candidate.planRef }, codeDigest: candidate.codeDigest, taskId, chainId },
        author: 'system' as const, at: Date.now(),
      },
      {
        seq: 91, chainId, taskId, kind: 'task/blocked' as const,
        payload: { reason: 'plan revision requested', category: 'plan-revision-required', owner: 'human-decision',
          failureFact: { code: 'revision-approval-required', category: 'permission-denied', disposition: 'blocked',
            owner: 'human-decision', confidence: 'verified', detail: 'plan revision requested', nextAction: 'Approve' } },
        author: 'd' as const, at: Date.now(),
      },
    ];
    const full = service.snapshotSync();
    const task = full.tasks.get(taskId)!;
    const fullState = { ...full, tasks: new Map(full.tasks).set(taskId, {
      ...task, status: 'blocked' as const, blockedEpochId: 'epoch-1',
    }), events };
    const wireState = { ...fullState, contracts: undefined };
    expect(buildRuntimeView(fullState, fullState.tasks.get(taskId)!).actions.some(action => action.kind === 'disposition')).toBe(false);
    expect(buildRuntimeView(wireState, wireState.tasks.get(taskId)!).actions.some(action => action.kind === 'disposition')).toBe(false);
    expect(buildRuntimeView(wireState, wireState.tasks.get(taskId)!).actions).toEqual([{ kind: 'none' }]);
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

