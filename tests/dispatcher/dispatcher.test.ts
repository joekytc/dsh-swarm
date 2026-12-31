import * as runtimeExecution from '../../src/domain/runtime-execution.js';
import * as verificationDelivery from '../../src/dispatcher/verification-delivery.js';
import { describe, it, expect, vi } from 'vitest';
import { Dispatcher, type DispatcherDeps } from '../../src/dispatcher/dispatcher.js';
import { makeWakeImpl } from '../../src/dispatcher/assembly.js';
import { reconcileOrchestrations, collectExecutingChains } from '../../src/dispatcher/reconcile.js';
import { STALL_WATCHDOG_TICKS, STALL_WATCHDOG_REWAKE_LIMIT } from '../../src/dispatcher/stall-watchdog.js';
import { EventWaker } from '../../src/dispatcher/event-waker.js';
import { Watchdog } from '../../src/dispatcher/watchdog.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { createDownstreamFixtureTask, seedControlledV2Chain } from '../helpers/v2-admission-fixture.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runtimeAttemptKey, runtimeTargetKey, type RuntimeIdentity } from '../../src/domain/runtime-execution.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';
import { quiescenceHostStub } from '../helpers/v2-admission-fixture.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';

function makeDispatcher(
  svc: KanbanService,
  opts: { runner?: { runTask(id: string, identity?: RuntimeIdentity): Promise<void> }; wakes?: string[]; waker?: EventWaker; maxRetries?: number; stateFile: string; agents?: unknown; stallProbe?: { orchestrationOf(id: string): { phase: string } | null; isWakeInFlight(id: string): boolean; wake(id: string): Promise<void> }; deliverVerification?: DispatcherDeps['deliverVerification']; autoRecover?: DispatcherDeps['autoRecover'] },
) {
  const waker = opts.waker ?? new EventWaker({} as never, {} as never);
  if (opts.wakes) waker.setWakeImpl(async (chainId: string) => { opts.wakes!.push(chainId); });
  return new Dispatcher({
    kanban: svc,
    runner: opts.runner ?? { runTask: async () => {} },
    waker,
    watchdog: new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: opts.maxRetries ?? 3 }),
    maxRetries: opts.maxRetries ?? 3,
    stateFile: opts.stateFile,
    logFile: join(dirname(opts.stateFile), 'dispatcher.log'),
    agents: opts.agents,
    stallProbe: opts.stallProbe,
    autoRecover: opts.autoRecover,
    deliverVerification: opts.deliverVerification,
  });
}

/** Dispatcher tests exercise wake/cursor/reconcile behavior, not chain admission.
 *  Seed V2 chain identity directly and drive the spec approval that wakes V. */
async function seedV2ChainForDispatch(
  store: FileEventStore,
  input: { id: string; title?: string; workspaceDir?: string },
) {
  return seedControlledV2Chain(store, {
    id: input.id, title: input.title ?? 'c', ownerSessionId: 's', workspaceDir: input.workspaceDir,
  });
}

async function approveV2ChainForDispatch(svc: KanbanService, chainId: string): Promise<void> {
  const card = await svc.createSpecCard(chainId, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await svc.approveSpecCard(card.id, 'human');
}

async function setupExecutingV2Chain(
  store: FileEventStore,
  svc: KanbanService,
  input: { id: string; title?: string; workspaceDir?: string },
) {
  const chain = await seedV2ChainForDispatch(store, input);
  await approveV2ChainForDispatch(svc, chain.id);
  return chain;
}

/** Legacy chain identity is persisted as a historical fact; createChain no longer
 *  mints it. This keeps the "legacy chains are read-only" regression testable. */
async function seedLegacyChainForDispatch(store: FileEventStore, id: string, title: string) {
  const at = Date.now();
  const chain = {
    id, title, status: 'planning', rootTaskId: null, specCardId: null,
    ownerSessionId: 's', workspaceDir: null, checklistContractVersion: null,
    executionContractVersion: null, capabilities: null, createdAt: at,
  };
  await store.append({
    chainId: id, taskId: null, kind: 'chain/created',
    payload: { ...chain }, author: 'system', at,
  });
  return chain;
}

describe('Dispatcher', () => {
  it('continues a system-managed interruption once through trusted quiescence and does not retry a failed attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-auto-recover-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'recover', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      const task = await service.createTask({ chainId: chain.id, title: 'recovering', assignee: 'v', mode: 'kb' }, 'v');
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.interruptRuntime(identity, {
        id: 'stop-auto', identity, target, code: 'runtime-unavailable', category: 'environment-unavailable',
        source: 'host', confidence: 'verified', detail: 'temporary infrastructure failure', evidenceRefs: ['host:temporary'],
      });
      const interrupted = service.snapshotSync().events.find(event => event.kind === 'runtime/interrupted' && event.payload['id'] === 'stop-auto')!;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(interrupted.at + 5000);
      const recovered: string[] = [];
      const dispatched: string[] = [];
      const dispatcher = makeDispatcher(service, {
        stateFile: join(dir, 'state.json'),
        runner: { runTask: async (taskId) => { dispatched.push(taskId); } },
        autoRecover: async ({ taskId, chainId, interruptionId }) => {
          recovered.push(interruptionId);
          const result = await runtimeControlFor(service).continueFromBoard({
            requestId: `auto:${interruptionId}`, target: { kind: 'task', chainId, taskId }, expectedInterruptionId: interruptionId,
          }, quiescenceHostStub());
          expect(result).toMatchObject({ ok: true });
        },
      });
      await dispatcher.tick();
      expect(recovered).toEqual(['stop-auto']);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
      expect(service.snapshotSync().runtime.continueReceipts.get('auto:stop-auto')).toMatchObject({
        sourceKind: 'board', target,
      });
      await dispatcher.tick();
      await dispatcher.settled();
      expect(dispatched).toEqual([task.id]);

      const failed = await service.createTask({ chainId: chain.id, title: 'still interrupted', assignee: 'v', mode: 'kb' }, 'v');
      const failedTarget = { kind: 'task' as const, chainId: chain.id, taskId: failed.id };
      const failedRound = await service.openRuntimeRound(failedTarget);
      const failedIdentity = await service.reserveRuntimeAttempt(failedTarget, failedRound.id);
      await service.activateRuntimeAttempt(failedIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.interruptRuntime(failedIdentity, {
        id: 'stop-failed', identity: failedIdentity, target: failedTarget, code: 'closeout-missing',
        category: 'session-protocol', source: 'host', confidence: 'verified', detail: 'idle', evidenceRefs: [],
      });
      const failedEvent = service.snapshotSync().events.find(event => event.kind === 'runtime/interrupted' && event.payload['id'] === 'stop-failed')!;
      clock.mockReturnValue(failedEvent.at + 5000);
      let attempts = 0;
      const failing = makeDispatcher(service, {
        stateFile: join(dir, 'state-failed.json'),
        runner: { runTask: async () => {} },
        autoRecover: async () => { attempts++; throw new Error('quiescence unavailable'); },
      });
      await failing.tick();
      await failing.tick();
      expect(attempts).toBe(1);
      expect(service.snapshotSync().tasks.get(failed.id)?.status).toBe('interrupted');

      let available = false;
      const recover = vi.fn(async ({ interruptionId }: { interruptionId: string }) => {
        if (!available) return 'not-attempted' as const;
        const result = await runtimeControlFor(service).continueFromBoard({
          requestId: 'auto:' + interruptionId, target: failedTarget, expectedInterruptionId: interruptionId,
        }, quiescenceHostStub());
        expect(result.ok).toBe(true);
      });
      const delayed = makeDispatcher(service, {
        stateFile: join(dir, 'delayed.json'), autoRecover: recover,
        runner: { runTask: async id => { dispatched.push(id); } },
      });
      await delayed.tick();
      await delayed.tick();
      expect(recover).toHaveBeenCalledTimes(1);
      available = true;
      clock.mockReturnValue(failedEvent.at + 65000);
      await Promise.all([delayed.tick(), delayed.tick()]);
      await delayed.tick();
      await delayed.settled();
      expect(recover).toHaveBeenCalledTimes(2);
      expect(service.snapshotSync().runtime.continueReceipts.get('auto:stop-failed')?.target).toEqual(failedTarget);
      expect(dispatched.filter(id => id === failed.id)).toHaveLength(1);

      const restartedTask = await service.createTask({ chainId: chain.id, title: 'restart', assignee: 'v', mode: 'kb' }, 'v');
      const restartTarget = { kind: 'task' as const, chainId: chain.id, taskId: restartedTask.id };
      const restartRound = await service.openRuntimeRound(restartTarget);
      const restartIdentity = await service.reserveRuntimeAttempt(restartTarget, restartRound.id);
      await service.activateRuntimeAttempt(restartIdentity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.interruptRuntime(restartIdentity, {
        id: 'stop-restart', identity: restartIdentity, target: restartTarget, code: 'host-interrupted',
        category: 'environment-unavailable', source: 'host', confidence: 'verified',
        detail: 'runner-interrupted: process restarted', evidenceRefs: [],
      });
      const restartEvent = service.snapshotSync().events.find(event => event.kind === 'runtime/interrupted' && event.payload['id'] === 'stop-restart')!;
      clock.mockReturnValue(restartEvent.at + 5000);
      let restartRecovered = false;
      const restarting = makeDispatcher(service, {
        stateFile: join(dir, 'state-restart.json'),
        runner: { runTask: async () => {} },
        autoRecover: async ({ taskId: id, chainId: idChain, interruptionId }) => {
          const result = await runtimeControlFor(service).continueFromBoard({
            requestId: `auto:${interruptionId}`, target: { kind: 'task', chainId: idChain, taskId: id },
            expectedInterruptionId: interruptionId,
          }, quiescenceHostStub());
          restartRecovered = result.ok;
        },
      });
      await restarting.tick();
      expect(restartRecovered).toBe(true);
      expect(service.snapshotSync().tasks.get(restartedTask.id)?.status).toBe('ready');
      expect(service.snapshotSync().runtime.continueReceipts.get('auto:stop-restart')).toMatchObject({
        sourceKind: 'board', target: restartTarget,
      });
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['zero', [0]],
    ['empty', []],
  ] as const)('retries a no-effect auto recovery after %s-delay without fencing the interruption', async (_label, retryDelaysMs) => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-auto-zero-delay-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'zero delay', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
        runtimePolicySnapshot: { ...DEFAULT_RUNTIME_POLICY, retryDelaysMs: [...retryDelaysMs] } }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      const task = await service.createTask({ chainId: chain.id, title: 'recovering', assignee: 'v', mode: 'kb' }, 'v');
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.interruptRuntime(identity, {
        id: 'stop-zero-delay', identity, target, code: 'runtime-unavailable', category: 'environment-unavailable',
        source: 'host', confidence: 'verified', detail: 'temporary infrastructure failure', evidenceRefs: ['host:temporary'],
      });
      const interrupted = service.snapshotSync().events.find(event => event.kind === 'runtime/interrupted' && event.payload['id'] === 'stop-zero-delay')!;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(interrupted.at);
      let calls = 0;
      const dispatcher = makeDispatcher(service, {
        stateFile: join(dir, 'state.json'),
        runner: { runTask: async () => {} },
        autoRecover: async ({ taskId, chainId, interruptionId }) => {
          calls += 1;
          if (calls <= 2) return 'not-attempted';
          const result = await runtimeControlFor(service).continueFromBoard({
            requestId: `auto:${interruptionId}`, target: { kind: 'task', chainId, taskId }, expectedInterruptionId: interruptionId,
          }, quiescenceHostStub());
          expect(result).toMatchObject({ ok: true });
        },
      });
      await dispatcher.tick();
      expect(calls).toBe(1);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
      await dispatcher.tick();
      expect(calls).toBe(2);
      await dispatcher.tick();
      expect(calls).toBe(3);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
      await dispatcher.tick();
      expect(calls).toBe(3);
      clock.mockRestore();
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds no-effect host inventory checks without consuming successful recovery receipts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-inventory-bounded-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'inventory bounded', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
        runtimePolicySnapshot: { ...DEFAULT_RUNTIME_POLICY, maxAttemptsPerRound: 2, retryDelaysMs: [0, 0] } }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      const task = await service.createTask({ chainId: chain.id, title: 'waiting', assignee: 'v', mode: 'kb' }, 'v');
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.interruptRuntime(identity, {
        id: 'stop-inventory', identity, target, code: 'runtime-unavailable', category: 'environment-unavailable',
        source: 'host', confidence: 'verified', detail: 'temporary infrastructure failure', evidenceRefs: [],
      });
      const clockSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      let calls = 0;
      const dispatcher = makeDispatcher(service, {
        stateFile: join(dir, 'state.json'), runner: { runTask: async () => {} },
        autoRecover: async () => { calls += 1; return 'not-attempted'; },
      });
      await dispatcher.tick();
      await dispatcher.tick();
      await dispatcher.tick();
      expect(calls).toBe(2);
      expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
      expect(service.snapshotSync().runtime.continueReceipts.size).toBe(0);
      clockSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers a persisted retry without starving other cards and dispatches it once due', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-retry-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'retry', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      const create = (title: string) => service.createTask({ chainId: chain.id, title, assignee: 'v', mode: 'kb' }, 'v');
      const first = await create('first');
      const other = await create('other');
      const target = { kind: 'task' as const, chainId: chain.id, taskId: first.id };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      await service.settleRuntimeAttempt(identity, 'failure', ['host:timeout'], {
        code: 'MODEL_TIMEOUT', category: 'environment-unavailable', detail: 'temporary timeout',
      });
      const notBefore = Date.now() + 5000;
      await store.append({ chainId: chain.id, taskId: first.id, kind: 'runtime/retry-scheduled', author: 'system', at: Date.now(),
        payload: { target, roundId: round.id, previousAttemptId: identity.attemptId, nextOrdinal: 2, notBefore, causeRefs: ['host:timeout'] } });
      const restarted = new KanbanService(store);
      const dispatched: string[] = [];
      const dispatcher = makeDispatcher(restarted, { stateFile: join(dir, 'state.json'), runner: {
        async runTask(taskId, attempt) {
          dispatched.push(taskId);
          await restarted.activateRuntimeAttempt(attempt!, 1, 1, 0, new AbortController().signal, {
            roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
          });
        },
      } });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(notBefore - 1);
      await expect(restarted.reserveRuntimeAttempt(target, round.id)).rejects.toThrow(/not due/);
      await dispatcher.tick();
      await dispatcher.settled();
      expect(dispatched).toEqual([other.id]);
      clock.mockReturnValue(notBefore);
      await dispatcher.tick();
      await dispatcher.settled();
      await dispatcher.tick();
      await dispatcher.settled();
      expect(dispatched).toEqual([other.id, first.id]);
      expect(restarted.snapshotSync().runtime.attempts.size).toBe(3);
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not dispatch a reserved attempt after the dispatcher is stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-stop-'));
    try {
      const target = { kind: 'task' as const, chainId: 'chain', taskId: 'task' };
      const identity = { target, sessionId: 'session', roundId: 'round', attemptId: 'attempt' };
      const task = { id: 'task', chainId: 'chain', sessionId: 'session', status: 'ready', parents: [] };
      const state = {
        events: [], tasks: new Map([['task', task]]),
        chains: new Map([['chain', { executionContractVersion: 2 }]]),
        runtime: {
          currentByTarget: new Map([[runtimeTargetKey(target), { roundId: 'round', attemptId: 'attempt', interruptionId: null }]]),
          attempts: new Map([[runtimeAttemptKey(identity), { identity, status: 'reserved' }]]),
        },
      };
      let resumeSnapshot!: () => void;
      let snapshotStarted!: () => void;
      const started = new Promise<void>(resolve => { snapshotStarted = resolve; });
      const release = new Promise<void>(resolve => { resumeSnapshot = resolve; });
      let snapshots = 0;
      const service = {
        snapshot: async () => {
          if (++snapshots === 2) { snapshotStarted(); await release; }
          return state;
        },
        openRuntimeRound: async () => ({ id: 'round' }),
        reserveRuntimeAttempt: async () => identity,
      };
      let dispatched = 0;
      const dispatcher = new Dispatcher({
        kanban: service as never,
        runner: { runTask: async () => { dispatched++; } },
        waker: { onEvent: async () => {} } as never,
        watchdog: { tick: async () => {} } as never,
        maxRetries: 3,
        stateFile: join(dir, 'state.json'),
        logFile: join(dir, 'dispatcher.log'),
      });
      const running = dispatcher.tick();
      await started;
      dispatcher.stop();
      resumeSnapshot();
      await running;
      expect(dispatched).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a running task owned across dispatcher restarts until the runner exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-owner-'));
    const fixture = contractFixture();
    const stateFile = join(dir, 'state.json');
    const createService = () => new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
    const service = createService();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let owner: Dispatcher | undefined;
    try {
      const approval = { ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir } };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await service.createChain({ title: 'shared storage', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      const spec = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(spec.id, 'human');
      const task = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      owner = makeDispatcher(service, { stateFile, runner: { runTask: async (_taskId, identity) => {
        await service.activateRuntimeAttempt(identity!, 1, 1, 0, new AbortController().signal, {
          roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
        });
        await held;
      } } });
      await owner.tick();
      await vi.waitFor(() => expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('running'));
      const other = createService();
      const agents = { get: () => undefined };
      const restart = () => makeDispatcher(other, { stateFile, agents }).tick();
      await restart();
      expect(other.snapshotSync().tasks.get(task.id)?.status).toBe('running');
      const watchdog = new Watchdog(other, { staleTimeoutSeconds: 60, maxRetries: 3 }, agents, join(dir, 'dispatcher.log'));
      await watchdog.tick(Date.now() + 200_000);
      expect(other.snapshotSync().tasks.get(task.id)?.status).toBe('running');
      release();
      await owner.settled();
      await restart();
      expect(other.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
      expect(other.snapshotSync().events.filter(event => event.kind === 'runtime/interrupted')).toHaveLength(1);
    } finally {
      release();
      await owner?.settled();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists a V2 round and reserved attempt before passing identity to the runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-runtime-reserve-'));
    const fixture = contractFixture();
    try {
      const service = new KanbanService(new FileEventStore(join(dir, 'events')),
        undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await service.createChain({
        title: 'runtime reserve', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const spec = await service.createSpecCard(chain.id, {
        problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
      }, 'human');
      await service.approveSpecCard(spec.id, 'human');
      const task = await createDownstreamFixtureTask(service, { chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      let dispatched: { taskId: string; identity?: RuntimeIdentity } | null = null;
      const dispatcher = makeDispatcher(service, {
        runner: { runTask: async (taskId, identity) => { dispatched = { taskId, identity }; } },
        stateFile: join(dir, 'dispatcher-state.json'),
      });

      await dispatcher.tick();
      await dispatcher.settled();

      expect(dispatched).toMatchObject({ taskId: task.id, identity: {
        target: { kind: 'task', chainId: chain.id, taskId: task.id },
        roundId: expect.any(String), attemptId: expect.any(String), sessionId: task.sessionId,
      } });
      const state = await service.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('ready');
      expect(state.runtime.rounds.size).toBe(1);
      expect([...state.runtime.attempts.values()]).toMatchObject([{ status: 'reserved' }]);
    } finally {
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds v2 infrastructure retries without spending task attempts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-v2-infra-'));
    try {
      const store = new FileEventStore(dir);
      const chain = await seedControlledV2Chain(store, { id: 'ch_v2_infra', title: 'v2', ownerSessionId: 'owner', workspaceDir: dir });
      const svc = new KanbanService(store);
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const task = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'infra', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(task.id, 'system');
      await svc.failTask(task.id, 'runner-error: spawn failed', 'system', { infra: true });
      let dispatched = 0;
      const dispatcher = makeDispatcher(svc, {
        runner: { runTask: async (id) => {
          dispatched++;
          await svc.claimTask(id, 'system');
          await svc.failTask(id, 'runner-error: spawn failed', 'system', { infra: true });
        } },
        maxRetries: 2,
        stateFile: join(dir, 'dispatcher-state.json'),
      });
      await dispatcher.tick();
      await dispatcher.settled();
      expect(dispatched).toBe(1);
      await dispatcher.tick();
      await dispatcher.settled();
      const state = await svc.snapshot();
      expect(dispatched).toBe(1);
      expect(state.tasks.get(task.id)!.status).toBe('blocked');
      expect(state.tasks.get(task.id)!.attempts).toBe(0);
      expect(state.events.findLast((event) => event.taskId === task.id && event.kind === 'task/blocked')?.payload['reason']).toContain('infra');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('persists lastSeq and only wakes events after it on restart (B6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-'));
    try {
      const stateFile = join(dir, 'dispatcher-state.json');
      const store1 = new FileEventStore(dir);
      const svc1 = new KanbanService(store1);
      const wakes1: string[] = [];
      const d1 = makeDispatcher(svc1, { wakes: wakes1, stateFile });
      const chain = await seedV2ChainForDispatch(store1, { id: 'ch_disp_b6_1', workspaceDir: dir });
      // v2：chain/created 不再唤醒 V（V 仅在规格卡批准后行动，见 event-waker wakeable 过滤）。
      // 修复轮 6：首轮无状态文件 → 从 -1 起重放既有事件（chain/created 被过滤，不产生唤醒）；
      // 不重复建卡由 VOrchestrator 的 B6 幂等（期望卡未终态则跳过）保证。
      await d1.tick();
      expect(wakes1).toEqual([]);
      const approve = async (chId: string) => {
        const c = await svc1.createSpecCard(chId, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
        await svc1.approveSpecCard(c.id, 'human');
      };
      await approve(chain.id);
      await d1.tick(); // spec-card/approved → 唤醒 V（V 从 p 起跑）
      expect(wakes1).toEqual([chain.id]);
      const chain2 = await seedV2ChainForDispatch(store1, { id: 'ch_disp_b6_2', title: 'c2', workspaceDir: dir });
      await approve(chain2.id);
      await d1.tick(); // lastSeq 推进并持久化
      expect(wakes1).toEqual([chain.id, chain2.id]);
      // 模拟重启：同目录重建服务与调度器，旧事件不再唤醒 V
      const store2 = new FileEventStore(dir);
      const svc2 = new KanbanService(store2);
      const wakes2: string[] = [];
      const d2 = makeDispatcher(svc2, { wakes: wakes2, stateFile });
      await d2.tick();
      expect(wakes2).toEqual([]);
      const chain3 = await seedV2ChainForDispatch(store2, { id: 'ch_disp_b6_3', title: 'c3', workspaceDir: dir });
      const card3 = await svc2.createSpecCard(chain3.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc2.approveSpecCard(card3.id, 'human');
      await d2.tick();
      expect(wakes2).toEqual([chain3.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips concurrent tick while in flight (R5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-'));
    const fixture = contractFixture();
    try {
      // The in-flight guard is exercised on a V2 chain, because only V2 chains
      // dispatch at all now.
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')),
        undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'c', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 't', assignee: 'p', mode: 'openspec' }, 'v');
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      let calls = 0;
      const d = makeDispatcher(svc, {
        runner: { runTask: async () => { calls++; await gate; } },
        stateFile: join(dir, 'dispatcher-state.json'),
      });
      const p1 = d.tick();
      const p2 = d.tick();
      await new Promise((r) => setTimeout(r, 20));
      expect(calls).toBe(1); // 第二个 tick 因 inFlight 直接返回，未重复派发同一任务
      release();
      await Promise.all([p1, p2]);
    } finally {
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['wake', 'recovery', 'delivery'] as const)('dispatches a healthy chain before a slow independent %s settles', async stage => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-independent-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      await seedV2ChainForDispatch(store, { id: 'slow', workspaceDir: dir });
      await approveV2ChainForDispatch(service, 'slow');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'healthy', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      const task = await service.createTask({ chainId: chain.id, title: 'independent', assignee: 'v', mode: 'kb' }, 'v');
      const slow = await service.createTask({ chainId: 'slow', title: 'isolated', assignee: 'v', mode: 'kb' }, 'v');
      await service.claimTask(slow.id, 'system');
      await service.blockTask(slow.id, 'awaiting probe', 'system');
      const waker = new EventWaker({} as never, {} as never);
      const order: string[] = [];
      const pause = async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        order.push(stage);
      };
      // Inject the due decision to measure scheduler isolation independently
      // of the host and evidence readers. The healthy reservation is real.
      if (stage === 'recovery') vi.spyOn(runtimeExecution, 'runtimeAutoRecoveryDue')
        .mockImplementation((_, t) => t.id !== slow.id ? null : {
          target: { kind: 'task', chainId: slow.chainId, taskId: t.id },
          interruptionId: 'slow', requestId: 'auto:slow', autoCount: 0,
        });
      if (stage === 'delivery') vi.spyOn(verificationDelivery, 'verificationDeliveryDue')
        .mockImplementation((_, t) => t.id !== slow.id ? null : {
          taskId: t.id, chainId: slow.chainId, sessionId: t.sessionId, attemptId: 'slow',
          itemIds: ['item'], assessmentIds: ['assessment'], runIds: ['run'],
        });
      waker.setWakeImpl(async id => {
        if (stage === 'wake' && id === 'slow' && !order.includes(stage)) await pause();
      });
      const dispatcher = makeDispatcher(service, {
        waker, stateFile: join(dir, 'state.json'),
        autoRecover: pause, deliverVerification: pause,
        runner: { runTask: async (id, identity) => {
          expect(identity?.target).toEqual({ kind: 'task', chainId: chain.id, taskId: task.id });
          order.push(id);
          console.info('healthy-runner-ms', stage, performance.now() - start);
        } },
      });
      const start = performance.now();
      await dispatcher.tick();
      await dispatcher.settled();
      expect(order).toEqual([task.id, stage]);
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dispatches work arriving on the next tick while another chain is still waking', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-independent-'));
    const fixture = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      await seedV2ChainForDispatch(store, { id: 'slow', workspaceDir: dir });
      await approveV2ChainForDispatch(service, 'slow');
      const admission = approvedPolicyAdmission(fixture.policy, {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
      }, 'open');
      const chain = await service.createChain({ title: 'healthy', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy }, 'human');
      await approveV2ChainForDispatch(service, chain.id);
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const slow = new Promise<void>(resolve => { entered = resolve; });
      const waker = new EventWaker({} as never, {} as never);
      waker.setWakeImpl(async id => {
        if (id === 'slow') { entered(); await wait; }
      });
      const runTask = vi.fn(async (_id: string) => {});
      const dispatcher = makeDispatcher(service, { waker, runner: { runTask }, stateFile: join(dir, 'state.json') });
      const first = dispatcher.tick();
      try {
        await slow;
        const task = await service.createTask({ chainId: chain.id, title: 'late', assignee: 'v', mode: 'kb' }, 'v');
        await dispatcher.tick();
        await dispatcher.settled(chain.id);
        expect(runTask).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({ target: { kind: 'task', taskId: task.id, chainId: chain.id } }));
      } finally { release(); await first; }
    } finally {
      await fixture.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wakes independent chains concurrently when one chain wake is slow', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-cross-chain-'));
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const first = await seedV2ChainForDispatch(store, { id: 'ch_parallel_a', workspaceDir: dir });
      const second = await seedV2ChainForDispatch(store, { id: 'ch_parallel_b', workspaceDir: dir });
      await approveV2ChainForDispatch(service, first.id);
      await approveV2ChainForDispatch(service, second.id);

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const wakes: string[] = [];
      const waker = new EventWaker({} as never, {} as never);
      waker.setWakeImpl(async chainId => {
        wakes.push(chainId);
        if (chainId === first.id) await firstGate;
      });
      const dispatcher = makeDispatcher(service, {
        waker,
        stateFile: join(dir, 'dispatcher-state.json'),
      });
      const tick = dispatcher.tick();
      for (let attempt = 0; attempt < 50 && !wakes.includes(second.id); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(wakes).toContain(first.id);
      expect(wakes).toContain(second.id);
      releaseFirst();
      await tick;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps per-chain wake cursors independent when a fast chain overtakes a slow one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-cursor-independent-'));
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const slow = await seedV2ChainForDispatch(store, { id: 'ch_cursor_slow', workspaceDir: dir });
      const fast = await seedV2ChainForDispatch(store, { id: 'ch_cursor_fast', workspaceDir: dir });
      await approveV2ChainForDispatch(service, slow.id);
      await approveV2ChainForDispatch(service, fast.id);
      const slowTask = await createDownstreamFixtureTask(service, {
        chainId: slow.id, title: 'slow card', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(slowTask.id, 'system');
      await service.blockTask(slowTask.id, 'slow chain paused', 'system');
      // Fast chain's final event has a higher global seq than slow chain's task/blocked,
      // so a shared cursor advanced by fast would discard slow's later wake event.
      const fastTask = await createDownstreamFixtureTask(service, {
        chainId: fast.id, title: 'fast card', assignee: 'p', mode: 'openspec',
      }, 'v');
      await service.claimTask(fastTask.id, 'system');
      await service.blockTask(fastTask.id, 'fast chain paused', 'system');

      let releaseSlow!: () => void;
      const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
      const wakes: string[] = [];
      let slowWakes = 0;
      const waker = new EventWaker({} as never, {} as never);
      waker.setWakeImpl(async chainId => {
        wakes.push(chainId);
        if (chainId === slow.id && ++slowWakes === 1) await slowGate;
      });
      const stateFile = join(dir, 'dispatcher-state.json');
      const dispatcher = makeDispatcher(service, { waker, stateFile });
      const tick = dispatcher.tick();
      for (let attempt = 0; attempt < 100 && wakes.filter(id => id === fast.id).length < 2; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(wakes.filter(id => id === fast.id)).toHaveLength(2);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try { if (JSON.parse(readFileSync(stateFile, 'utf8')).chainSeq?.[fast.id] !== undefined) break; }
        catch { /* the slow chain has not yielded the first persisted cursor yet */ }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as { chainSeq?: Record<string, number> };
      const fastLastSeq = [...service.snapshotSync().events].filter(event => event.chainId === fast.id).at(-1)!.seq;
      const slowLastSeq = [...service.snapshotSync().events].filter(event => event.chainId === slow.id).at(-1)!.seq;
      expect(persisted.chainSeq?.[fast.id]).toBe(fastLastSeq);
      expect(persisted.chainSeq?.[slow.id] ?? -1).toBeLessThan(slowLastSeq);
      await new Promise(resolve => setTimeout(resolve, 20));
      releaseSlow();
      await tick;
      expect(wakes.filter(id => id === slow.id)).toHaveLength(2);
      expect(wakes.filter(id => id === fast.id)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts ready cards from independent chains concurrently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-task-parallel-'));
    const fixtureA = contractFixture();
    const fixtureB = contractFixture();
    try {
      const store = new FileEventStore(join(dir, 'events'));
      const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const createWork = async (fixture: ReturnType<typeof contractFixture>, title: string, policyId: string, approvalId: string) => {
        const policy = {
          ...fixture.policy,
          ref: { ...fixture.policy.ref, id: policyId },
          sourceRefs: [approvalId],
        };
        const approval = {
          ...fixture.index.approvals.get('approval-a')!,
          id: approvalId,
          requestId: approvalId + '-request',
          candidateDigest: policy.ref.digest,
          context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
        };
        const admission = approvedPolicyAdmission(policy, approval, 'open');
        const chain = await service.createChain({
          title, ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
          v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
        }, 'human');
        const card = await service.createSpecCard(chain.id, {
          problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
        }, 'human');
        await service.approveSpecCard(card.id, 'human');
        const task = await createDownstreamFixtureTask(service, {
          chainId: chain.id, title: 'work', assignee: 'p', mode: 'openspec',
        }, 'v');
        return { chain, task };
      };
      const first = await createWork(fixtureA, 'parallel A', 'policy-a', 'approval-a');
      const second = await createWork(fixtureB, 'parallel B', 'policy-b', 'approval-b');

      const started: string[] = [];
      const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
      for (const task of [first.task, second.task]) {
        let release!: () => void;
        const promise = new Promise<void>(resolve => { release = resolve; });
        gates.set(task.id, { promise, release });
      }
      const dispatcher = makeDispatcher(service, {
        runner: { runTask: async taskId => { started.push(taskId); await gates.get(taskId)!.promise; } },
        stateFile: join(dir, 'dispatcher-state.json'),
      });
      await dispatcher.tick();
      for (let attempt = 0; attempt < 100 && started.length < 2; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(new Set(started)).toEqual(new Set([first.task.id, second.task.id]));
      for (const gate of gates.values()) gate.release();
      await dispatcher.settled();
    } finally {
      await fixtureA.dispose();
      await fixtureB.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rewinds skewed lastSeq after purge clears event log and replays wakeable events (cursor skew self-heal)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge-'));
    try {
      const stateFile = join(dir, 'dispatcher-state.json');
      const store = new FileEventStore(dir);
      const svc1 = new KanbanService(store);
      const wakes1: string[] = [];
      const d1 = makeDispatcher(svc1, { wakes: wakes1, stateFile });
      // 产生高水位游标：链1 规格批准 → 唤醒 → lastSeq 持久化为较大值
      const chain1 = await seedV2ChainForDispatch(store, { id: 'ch_disp_purge_1', title: 'c1', workspaceDir: dir });
      await approveV2ChainForDispatch(svc1, chain1.id);
      // 增加非唤醒事件抬高游标水位（模拟真实事故：历史链事件多，游标远高于 purge 后新事件 seq）
      for (let i = 0; i < 3; i++) await createDownstreamFixtureTask(svc1, { chainId: chain1.id, title: 't' + i, assignee: 'p', mode: 'openspec' }, 'v');
      await d1.tick(); // task/created 不唤醒 V，但 lastSeq 推进至事件尾
      expect(wakes1).toEqual([chain1.id]);
      const highWater = JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq as number;
      expect(highWater).toBeGreaterThanOrEqual(6);
      // 整链硬删除：purge 清空全部事件行，新事件随后从空文件自 0 重新计数（< 旧游标）
      await store.purge((ev) => ev.chainId === chain1.id);
      // purge 后新建链+批准：新事件 seq 从低位重新分配（< 旧游标）
      const svc2 = new KanbanService(store);
      const wakes2: string[] = [];
      const d2 = makeDispatcher(svc2, { wakes: wakes2, stateFile });
      const chain2 = await seedV2ChainForDispatch(store, { id: 'ch_disp_purge_2', title: 'c2', workspaceDir: dir });
      await approveV2ChainForDispatch(svc2, chain2.id);
      // 修前行为：lastSeq=高水位 > 新事件 seq → spec-card/approved 被永久跳过 → 零唤醒（空壳链死锁）
      // 修后行为：游标超前即钳回 -1 全量重放 → 新链被唤醒
      await d2.tick();
      expect(wakes2).toEqual([chain2.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('onPurge preserves unscanned V2 events from another chain with independent event stores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge-unscanned-'));
    try {
      const store = new FileEventStore(dir);
      const service = new KanbanService(store);
      const otherService = new KanbanService(new FileEventStore(dir));
      const removed = await seedControlledV2Chain(store, { id: 'ch_removed', title: 'removed', ownerSessionId: 'owner', workspaceDir: dir });
      const kept = await seedControlledV2Chain(store, { id: 'ch_kept', title: 'kept', ownerSessionId: 'owner', workspaceDir: dir });
      await otherService.snapshot();
      await service.snapshot();
      const card = await otherService.createSpecCard(kept.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await otherService.approveSpecCard(card.id, 'human');
      const wakes: string[] = [];
      const stateFile = join(dir, 'dispatcher-state.json');
      const dispatcher = makeDispatcher(service, { wakes, stateFile });
      await service.deleteChain(removed.id, 'human');
      await dispatcher.onPurge();
      await dispatcher.tick();
      expect(wakes).toEqual([kept.id]);
      const restartedWakes: string[] = [];
      await makeDispatcher(new KanbanService(new FileEventStore(dir)), { wakes: restartedWakes, stateFile }).tick();
      expect(restartedWakes).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('onPurge prevents an in-flight tick from skipping unscanned surviving events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge-flight-'));
    try {
      const store = new FileEventStore(dir);
      const removed = await seedControlledV2Chain(store, { id: 'ch_flight_removed', title: 'removed', ownerSessionId: 'owner', workspaceDir: dir });
      const kept = await seedControlledV2Chain(store, { id: 'ch_flight_kept', title: 'kept', ownerSessionId: 'owner', workspaceDir: dir });
      const svc = new KanbanService(store);
      for (const chain of [removed, kept]) {
        const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
        await svc.approveSpecCard(card.id, 'human');
      }
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const wakes: string[] = [];
      const waker = new EventWaker({} as never, {} as never);
      waker.setWakeImpl(async chainId => { wakes.push(chainId); if (chainId === removed.id) { entered(); await gate; } });
      const stateFile = join(dir, 'dispatcher-state.json');
      const dispatcher = new Dispatcher({ kanban: svc, runner: { runTask: async () => {} }, waker,
        watchdog: new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 }), maxRetries: 3,
        stateFile, logFile: join(dir, 'dispatcher.log') });
      const tick = dispatcher.tick();
      await started;
      await svc.deleteChain(removed.id, 'human');
      await dispatcher.onPurge();
      release();
      await tick;
      await dispatcher.tick();
      expect(wakes).toEqual([removed.id, kept.id]);
      const restartedWakes: string[] = [];
      await makeDispatcher(new KanbanService(new FileEventStore(dir)), { wakes: restartedWakes, stateFile }).tick();
      expect(restartedWakes).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('replays a surviving wake interrupted by purge before its handler returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge-inflight-kept-'));
    let release = () => {};
    try {
      const store = new FileEventStore(dir);
      const kept = await seedControlledV2Chain(store, { id: 'ch_inflight_kept', title: 'kept', ownerSessionId: 'owner', workspaceDir: dir });
      const removed = await seedControlledV2Chain(store, { id: 'ch_inflight_removed', title: 'removed', ownerSessionId: 'owner', workspaceDir: dir });
      const svc = new KanbanService(store);
      const card = await svc.createSpecCard(kept.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const wakes: string[] = [];
      const waker = new EventWaker({} as never, {} as never);
      waker.setWakeImpl(async chainId => { wakes.push(chainId); if (wakes.length === 1) { entered(); await gate; } });
      const stateFile = join(dir, 'dispatcher-state.json');
      const dispatcher = new Dispatcher({ kanban: svc, runner: { runTask: async () => {} }, waker,
        watchdog: new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 }), maxRetries: 3,
        stateFile, logFile: join(dir, 'dispatcher.log') });
      const tick = dispatcher.tick();
      await started;
      await svc.deleteChain(removed.id, 'human');
      await dispatcher.onPurge();
      release();
      await tick;
      await dispatcher.tick();
      expect(wakes).toEqual([kept.id, kept.id]);
    } finally { release(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('onPurge lowers a scanned cursor when the event log shrinks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge-shrink-'));
    try {
      const store = new FileEventStore(dir);
      const kept = await seedControlledV2Chain(store, { id: 'ch_shrink_kept', title: 'kept', ownerSessionId: 'owner', workspaceDir: dir });
      const removed = await seedControlledV2Chain(store, { id: 'ch_shrink_removed', title: 'removed', ownerSessionId: 'owner', workspaceDir: dir });
      const svc = new KanbanService(store);
      const wakes: string[] = [];
      const stateFile = join(dir, 'dispatcher-state.json');
      const dispatcher = makeDispatcher(svc, { wakes, stateFile });
      await dispatcher.tick();
      const before = JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq as number;
      await svc.deleteChain(removed.id, 'human');
      await dispatcher.onPurge();
      const after = JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq as number;
      expect(after).toBeLessThan(before);
      const card = await svc.createSpecCard(kept.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await dispatcher.tick();
      expect(wakes).toEqual([kept.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('onPurge syncs running-instance cursor after deleteChain so later chains wake (E)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-purge2-'));
    try {
      const stateFile = join(dir, 'dispatcher-state.json');
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const wakes: string[] = [];
      const d = makeDispatcher(svc, { wakes, stateFile });
      // 链1：批准唤醒 + 抬高内存游标（不重启，模拟运行中实例）
      const chain1 = await seedV2ChainForDispatch(store, { id: 'ch_disp_purge2_1', title: 'c1', workspaceDir: dir });
      await approveV2ChainForDispatch(svc, chain1.id);
      for (let i = 0; i < 3; i++) await createDownstreamFixtureTask(svc, { chainId: chain1.id, title: 't' + i, assignee: 'p', mode: 'openspec' }, 'v');
      await d.tick();
      expect(wakes).toEqual([chain1.id]);
      // 运行中整链硬删除（deleteChain = purge + 重投影），随后不经重启直接 onPurge 同步游标
      await svc.deleteChain(chain1.id, 'human');
      await d.onPurge();
      // 删链后新建链+批准：seq 从低位重新分配；游标已同步 → 事件正常消费并唤醒
      const chain2 = await seedV2ChainForDispatch(store, { id: 'ch_disp_purge2_2', title: 'c2', workspaceDir: dir });
      await approveV2ChainForDispatch(svc, chain2.id);
      await d.tick();
      expect(wakes).toEqual([chain1.id, chain2.id]);
      const persisted = JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq as number;
      expect(persisted).toBeGreaterThanOrEqual(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  /** Legacy chains are archived/read-only: their cards stay visible and replayable,
   *  but the dispatcher must never start new work on them. This is what makes
   *  "V2-only" true without deleting 18 historical chains. */
  it('never dispatches a task that belongs to a non-V2 (legacy) chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-legacy-frozen-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await seedLegacyChainForDispatch(store, 'ch_disp_legacy', 'legacy');
      expect(chain.executionContractVersion).toBeNull();
      // Legacy chain is read-only: task identity is persisted as a historical fact,
      // not minted through createTask (which now rejects non-V2 chains).
      const task = {
        id: 't_disp_legacy', chainId: chain.id, title: 'legacy w', body: '',
        assignee: 'w', status: 'todo', mode: 'kb', priority: 1,
        parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [],
        sessionId: 'kbn-t_disp_legacy', reworkOfTaskId: null, resumeSessionId: null,
        reviewAttempt: 0, reviewStatus: 'not-required', capabilities: null,
      };
      await store.append({
        chainId: chain.id, taskId: task.id, kind: 'task/created',
        payload: { ...task }, author: 'v', at: Date.now(),
      });
      await svc.snapshot();

      const dispatched: string[] = [];
      const dispatcher = makeDispatcher(svc, {
        runner: { runTask: async (id) => { dispatched.push(id); } },
        stateFile: join(dir, 'dispatcher-state.json'),
      });
      await dispatcher.tick();
      await dispatcher.tick();

      expect(dispatched).toEqual([]);
      const state = await svc.snapshot();
      // Visible and replayable, just not scheduled.
      expect(state.tasks.get(task.id)?.status).toBe('todo');
      expect(state.chains.get(chain.id)?.executionContractVersion).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('startup reconcile converges orphan running tasks to blocked with system comment (G), idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-orphan-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_disp_orphan', workspaceDir: dir });
      // 孤儿 running：上次进程派发后会话中断遗留（状态机无独立 claimed 态，claim 事件即 running）
      const orphan = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'orphan', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(orphan.id, 'system');
      // 对照组：todo（从未派发）/ done / blocked（已有归属）——均不得被 reconcile 触碰
      const todo = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'todo', assignee: 'p', mode: 'openspec' }, 'v');
      const done = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'done', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(done.id, 'system');
      // done 对照：直接记 history 事实，不走 completeTask（V2 P delivery 需活合同，非本用例关注点）
      await store.append({
        chainId: chain.id, taskId: done.id, kind: 'task/completed',
        payload: { summary: 's' }, author: 'p', at: Date.now(),
      });
      await svc.snapshot();
      const blocked = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'blocked', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(blocked.id, 'system');
      await svc.blockTask(blocked.id, 'pre-existing block', 'system');

      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json') });
      await d.tick(); // 启动首轮：游标自愈之后、事件消费之前执行孤儿收敛
      let state = await svc.snapshot();
      expect(state.tasks.get(orphan.id)!.status).toBe('blocked');
      expect(state.tasks.get(todo.id)!.status).toBe('todo');
      expect(state.tasks.get(done.id)!.status).toBe('done');
      expect(state.tasks.get(blocked.id)!.status).toBe('blocked');
      const commentEv = state.events.find((e) => e.taskId === orphan.id && e.kind === 'task/commented');
      expect(String(commentEv!.payload['body'])).toContain('[runner-interrupted]');
      const blockEv = state.events.filter((e) => e.taskId === orphan.id && e.kind === 'task/blocked');
      expect(blockEv).toHaveLength(1);
      expect(blockEv[0]!.payload['reason']).toContain('runner-interrupted');
      expect(blockEv[0]!.author).toBe('system');

      // 幂等：再次 tick 不得对孤儿卡产生第二条 comment/block
      await d.tick();
      state = await svc.snapshot();
      const comments2 = state.events.filter((e) => e.taskId === orphan.id && e.kind === 'task/commented');
      expect(comments2).toHaveLength(1);
      expect(state.events.filter((e) => e.taskId === orphan.id && e.kind === 'task/blocked')).toHaveLength(1);
      expect(state.tasks.get(orphan.id)!.status).toBe('blocked');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('startup reconcile skips running task whose host agent session is still live (hot-reload exemption)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-orphan-live-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_disp_live', workspaceDir: dir });
      // 热重载世界：dsh 插件重载重跑 startDispatcherInner → orphanReconciled 闸复位，
      // 但宿主 agents 注册表仍持有 kbn-<taskId> 的 live 会话（Task 2 同款探明）→ 卡不得被收敛
      const live = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'live', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(live.id, 'system');
      const registry = new Map([[`kbn-${live.id}`, { id: `kbn-${live.id}` }]]);
      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json'), agents: { get: (id: string) => registry.get(id) } });
      await d.tick();
      const state = await svc.snapshot();
      expect(state.tasks.get(live.id)!.status).toBe('running'); // 本进程真在跑，不是孤儿
      expect(state.events.filter((e) => e.taskId === live.id && e.kind === 'task/commented')).toHaveLength(0);
      expect(state.events.filter((e) => e.taskId === live.id && e.kind === 'task/blocked')).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('startup reconcile converges running task when agents.get returns undefined (process restart: sessions dead)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disp-orphan-dead-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_disp_dead', workspaceDir: dir });
      const orphan = await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 'orphan', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(orphan.id, 'system');
      // 进程重启世界：agents 注册表随宿主进程消亡 → kbn-<taskId> 查不到 → 会话已死 → 收敛
      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json'), agents: { get: () => undefined } });
      await d.tick();
      const state = await svc.snapshot();
      expect(state.tasks.get(orphan.id)!.status).toBe('blocked');
      const commentEv = state.events.find((e) => e.taskId === orphan.id && e.kind === 'task/commented');
      expect(String(commentEv!.payload['body'])).toContain('[runner-interrupted]');
      const blockEv = state.events.filter((e) => e.taskId === orphan.id && e.kind === 'task/blocked');
      expect(blockEv).toHaveLength(1);
      expect(blockEv[0]!.payload['reason']).toContain('runner-interrupted');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('collectExecutingChains 仅取 executing 链（2026-09-21 重启吞编排轮事故：PT done 后 W2 永不建卡）', () => {
    const snap = { chains: new Map<string, { status: string }>([
      ['ch_exec1', { status: 'executing' }],
      ['ch_planning', { status: 'planning' }],
      ['ch_blocked', { status: 'blocked' }],
      ['ch_done', { status: 'completed' }],
      ['ch_exec2', { status: 'executing' }],
    ]) };
    expect(collectExecutingChains(snap)).toEqual(['ch_exec1', 'ch_exec2']);
    expect(collectExecutingChains({ chains: new Map() })).toEqual([]);
  });
  it('reconcileOrchestrations removes dead chain entries in place (F)', () => {
    const orch = new Map([['ch_alive1', { phase: 'p' }], ['ch_dead', { phase: 'pt' }], ['ch_alive2', { phase: 'summary' }]]);
    const removed = reconcileOrchestrations(orch, new Set(['ch_alive1', 'ch_alive2']));
    expect(removed).toEqual(['ch_dead']);
    expect([...orch.keys()].sort()).toEqual(['ch_alive1', 'ch_alive2']);
    // 全存活 → 无移除
    expect(reconcileOrchestrations(orch, new Set(['ch_alive1', 'ch_alive2']))).toEqual([]);
  });
});

describe('makeWakeImpl (防线② wakeV 异常落盘)', () => {
  it('wakeV 抛错时写 dispatcher.log 且不向上抛（防迟到 rejection 变 unhandled）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wakeimpl-'));
    try {
      const logFile = join(dir, 'dispatcher.log');
      let settled = 0;
      const impl = makeWakeImpl(async () => { throw new Error('boom-cache-hijack'); }, logFile, () => { settled++; });
      await impl('ch_1_x');
      const log = readFileSync(logFile, 'utf8');
      expect(log).toContain('[wakeV] error chain=ch_1_x');
      expect(log).toContain('boom-cache-hijack');
      expect(settled).toBe(1); // onSettled（saveOrchs）必须仍执行
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('propagates wakeV failure to a strict caller after settling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wakeimpl-strict-'));
    try {
      const failure = new Error('wake failed');
      let settled = 0;
      const logFile = join(dir, 'dispatcher.log');
      const impl = makeWakeImpl(async () => { throw failure; }, logFile, () => { settled++; }, { strict: true });
      await expect(impl('ch_strict')).rejects.toBe(failure);
      expect(settled).toBe(1);
      expect(readFileSync(logFile, 'utf8')).toContain('wake failed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('propagates onSettled failure in strict mode even when wakeV fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wakeimpl-settled-'));
    try {
      const failure = new Error('settle failed');
      let settled = 0;
      const impl = makeWakeImpl(async () => { throw new Error('wake failed'); }, join(dir, 'dispatcher.log'), () => {
        settled++;
        throw failure;
      }, { strict: true });
      await expect(impl('ch_settled')).rejects.toBe(failure);
      expect(settled).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('handles a strict wake rejection after Promise.race has already settled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wakeimpl-late-'));
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      let rejectWake!: (reason: Error) => void;
      let settled = 0;
      const wake = new Promise<void>((_resolve, reject) => { rejectWake = reject; });
      const impl = makeWakeImpl(() => wake, join(dir, 'dispatcher.log'), () => { settled++; }, { strict: true });
      const wakeResult = impl('ch_late');
      const result = await Promise.race([wakeResult, Promise.resolve('timeout')]);
      expect(result).toBe('timeout');
      rejectWake(new Error('late failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(wakeResult).rejects.toThrow('late failure');
      expect(settled).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('chain stall watchdog (防线①)', () => {
  const probe = (phase: string | null, busy = false, wakes: string[] = []) => ({
    orchestrationOf: () => (phase === null ? null : { phase }),
    isWakeInFlight: () => busy,
    wake: async (id: string) => { wakes.push(id); },
  });

  it('零非终态任务 + 无在途唤醒 + 无新事件，持续 STALL_WATCHDOG_TICKS → 重唤醒', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stallwd-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_stallwd_1', workspaceDir: dir }); // executing，零任务卡
      const wakes: string[] = [];
      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json'), stallProbe: probe('p', false, wakes) });
      for (let i = 0; i < STALL_WATCHDOG_TICKS; i++) await d.tick();
      expect(wakes).toEqual([chain.id]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('链上有新事件 / 在途唤醒 / 非终态任务 → 不计停滞', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stallwd2-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_stallwd_2', workspaceDir: dir });
      await createDownstreamFixtureTask(svc, { chainId: chain.id, title: 't', assignee: 'p', mode: 'openspec' }, 'v'); // 非终态任务卡
      const wakes: string[] = [];
      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json'), stallProbe: probe('p', false, wakes) });
      for (let i = 0; i < STALL_WATCHDOG_TICKS + 5; i++) await d.tick();
      expect(wakes).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('重唤醒 STALL_WATCHDOG_REWAKE_LIMIT 次仍停滞 → [create-failed] 评论（有锚点卡时）+ chain/blocked 终态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stallwd3-'));
    try {
      const store = new FileEventStore(dir);
      const svc = new KanbanService(store);
      const chain = await setupExecutingV2Chain(store, svc, { id: 'ch_stallwd_3', workspaceDir: dir });
      const wakes: string[] = [];
      const d = makeDispatcher(svc, { stateFile: join(dir, 'dispatcher-state.json'), stallProbe: probe('p', false, wakes) });
      for (let i = 0; i < STALL_WATCHDOG_TICKS * (STALL_WATCHDOG_REWAKE_LIMIT + 1); i++) await d.tick();
      expect(wakes.length).toBe(STALL_WATCHDOG_REWAKE_LIMIT);
      const st = await svc.snapshot();
      expect(st.chains.get(chain.id)!.status).toBe('blocked');
      expect(st.events.some((e) => e.kind === 'chain/blocked')).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
