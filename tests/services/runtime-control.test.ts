import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import {
  runtimeAttemptKey, runtimeTargetKey,
  type RuntimeActivationContext, type RuntimeIdentity, type RuntimeInterruption, type RuntimeTarget, type RuntimeRound,
} from '../../src/domain/runtime-execution.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { bindRuntimeIdentity, markRuntimeAgentQuiescent } from '../../src/services/runtime-identity-binding.js';
import { RuntimeUserInputEvidence } from '../../src/services/runtime-user-input.js';
import { reconcileOrphanRunningTasks } from '../../src/dispatcher/reconcile.js';
import { classifyTurnError } from '../../src/dispatcher/agent-runner.js';
import type { RuntimeQuiescenceHost } from '../../src/services/runtime-host-quiescence.js';
import { encodeSessionDirName, sessionSlugForCwd } from '../../src/services/session-tree.js';

const temporaryDirs: string[] = [];

function fakeQuiescenceHost(sessionId: string, present = true) {
  const agent = {
    id: sessionId,
    status: 'running' as string,
    cancelCount: 0,
    cancelOptions: undefined as { keepInbox?: boolean } | undefined,
    cancel(_cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }) {
      this.cancelCount += 1;
      this.cancelOptions = options;
      this.status = 'idle';
    },
    whenIdle: async () => undefined,
  };
  const host: RuntimeQuiescenceHost = {
    agents: {
      get: id => present && id === agent.id ? agent : undefined,
      list: () => present ? [agent] : [],
      isOwnedBy: () => false,
    },
    ...(present ? { terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false } } : {}),
    jobs: {
      list: () => [],
      kill: () => 'already-finished',
      wait: async (id, _timeout, owner) => ({ id, owner, status: 'completed' }),
    },
    subagents: { listDescendants: async () => [] },
  };
  return { host, agent };
}

class RecordingEventStore extends FileEventStore {
  readonly batches: Array<Array<Omit<KanbanEvent, 'seq'>>> = [];

  override async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    this.batches.push([...events]);
    return super.appendBatch(events);
  }
}

async function v2TaskService() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-control-'));
  temporaryDirs.push(dir);
  const fixture = contractFixture();
  temporaryDirs.push(fixture.tempDir);
  const store = new RecordingEventStore(join(dir, 'events'));
  const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!,
    candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'runtime recovery target',
    ownerSessionId: 'owner',
    workspaceDir: fixture.tempDir,
    v2Admission: admission.v2Admission,
    approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const card = await service.createSpecCard(chain.id, {
    problem: 'Runtime recovery', solution: 'Continue the same V2 task safely',
    user_stories: [], impl_decisions: [], testing: 'Automated service checks', out_of_scope: 'Legacy migration',
  }, 'human');
  await service.approveSpecCard(card.id, 'human');
  const task = await createDownstreamFixtureTask(service, {
    chainId: chain.id, title: 'PT task', assignee: 'pt', mode: 'review-plan',
  }, 'v');
  return { service, store, eventDir: join(dir, 'events'), chain, task, target: { kind: 'task' as const, chainId: chain.id, taskId: task.id } };
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('KanbanService runtime lifecycle', () => {
  it.each([false, true])('projects identity-free interruptions only with a current round (%s)', async opened => {
    const { service, target, task } = await v2TaskService();
    if (opened) await service.openRuntimeRound(target);
    const before = service.snapshotSync().tasks.get(task.id)?.status;
    await service.interruptRuntime(null, {
      id: 'missing-identity', identity: null, target, code: 'activity-unknown',
      category: 'runtime-assembly', source: 'host', confidence: 'unknown',
      detail: 'No verified host identity', evidenceRefs: [],
    });
    const state = service.snapshotSync();
    expect(state.runtime.currentByTarget.get(runtimeTargetKey(target))?.interruptionId)
      .toBe(opened ? 'missing-identity' : undefined);
    expect(state.tasks.get(task.id)?.status).toBe(opened ? 'interrupted' : before);
    const result = await runtimeControlFor(service).continueFromBoard({
      requestId: 'no-owner', target, expectedInterruptionId: 'missing-identity',
    }, fakeQuiescenceHost(task.sessionId).host);
    expect(result.ok).toBe(false);
    expect(service.snapshotSync().runtime.continueReceipts.size).toBe(0);
  });

  it('denies ordinary release when an agent is absent but an owned job remains', async () => {
    const { service, task, target } = await v2TaskService();
    await service.openRuntimeRound(target);
    const blocked = await service.blockTask(task.id, 'runner-interrupted: restart', 'system');
    const input = { taskId: task.id, requestId: 'release', expectedBlockEpochId: blocked.blockedEpochId!,
      disposition: 'continue' as const, reason: 'Check the host again' };
    const { host } = fakeQuiescenceHost(task.sessionId, false);
    const owned = { ...host, jobs: { ...host.jobs!, list: () => [{ id: 'running', owner: task.sessionId, status: 'running' }] } };
    const control = runtimeControlFor(service);
    expect(await control.applyBlockedDispositionFromBoard(input, 'peer', owned)).toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
    expect(await control.applyBlockedDispositionFromBoard(input, 'peer', host)).toMatchObject({ ok: true });
  });

  it('does not treat a claimed task as never launched', async () => {
    const { service, task } = await v2TaskService();
    await service.claimTask(task.id, 'system');
    const blocked = await service.blockTask(task.id, 'runner-interrupted: restart', 'system');
    const { host } = fakeQuiescenceHost(task.sessionId, false);
    const result = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      taskId: task.id, requestId: 'claimed-never-launched', expectedBlockEpochId: blocked.blockedEpochId!,
      disposition: 'continue', reason: 'Try to release a claimed task as never launched',
    }, 'peer', host);
    expect(result).toMatchObject({ ok: false, code: 'activity-unknown' });
  });

  it('continues an empty round only with no activity history and a verified absent host', async () => {
    const { service, target, task } = await v2TaskService();
    await service.openRuntimeRound(target);
    await service.interruptRuntime(null, {
      id: 'before-reservation', identity: null, target, code: 'runtime-unavailable',
      category: 'runtime-assembly', source: 'host', confidence: 'verified',
      detail: 'Interrupted before reservation', evidenceRefs: [],
    });
    const input = { requestId: 'resume-empty', target, expectedInterruptionId: 'before-reservation' };
    const control = runtimeControlFor(service);
    const { host } = fakeQuiescenceHost(task.sessionId, false);
    const unavailable = { ...host, agents: { ...host.agents, get: () => { throw new Error('offline'); } } };
    expect(await control.continueFromBoard(input, unavailable)).toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(await control.continueFromBoard(input, fakeQuiescenceHost(task.sessionId).host)).toMatchObject({ ok: false });
    const owned = { ...host, jobs: { ...host.jobs!, list: () => [{ id: 'orphan', owner: task.sessionId, status: 'running' }] } };
    expect(await control.continueFromBoard(input, owned)).toMatchObject({ ok: false, code: 'activity-unknown' });
    const descendants = { ...host, subagents: { listDescendants: async () => [{
      kind: 'child' as const, id: 'child', mode: 'one-shot' as const, activity: 'running' as const,
      hasChildren: false, parentId: task.sessionId, depth: 1,
    }] } };
    expect(await control.continueFromBoard(input, descendants)).toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(service.snapshotSync().runtime.continueReceipts.size).toBe(0);
    const terminalCapable = { ...host, terminals: fakeQuiescenceHost(task.sessionId).host.terminals };
    expect(await control.continueFromBoard(input, terminalCapable)).toMatchObject({ ok: true });
    expect(await control.continueFromBoard(input, host)).toMatchObject({ ok: true });
    expect(await control.continueFromBoard(input, host)).toMatchObject({ ok: true });
    const state = service.snapshotSync();
    expect(state.runtime.continueReceipts.get(input.requestId)?.quiescence).toEqual({
      kind: 'never-launched', sessionId: task.sessionId, attemptCount: 0, launchCount: 0,
    });
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    expect(state.events.filter(event => event.kind === 'runtime/continue-requested')).toHaveLength(1);
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target))!;
    await service.reserveRuntimeAttempt(target, current.roundId);
    await service.interruptRuntime(null, {
      id: 'after-reservation', identity: null, target, code: 'activity-unknown',
      category: 'runtime-assembly', source: 'host', confidence: 'unknown',
      detail: 'Uncertain activity', evidenceRefs: [],
    });
    expect(await control.continueFromBoard({ ...input, requestId: 'unsafe', expectedInterruptionId: 'after-reservation' }, host))
      .toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(service.snapshotSync().runtime.continueReceipts.size).toBe(1);
  });

  it('continues an unknown-confidence interruption only after verifying the exact host is quiet', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.interruptRuntime(identity, {
      id: 'unknown-reservation', identity, target, code: 'activity-unknown',
      category: 'runtime-assembly', source: 'host', confidence: 'unknown',
      detail: 'Conflicting attempt reservations require host activity verification.', evidenceRefs: [],
    });
    const input = { requestId: 'unknown-continue', target, expectedInterruptionId: 'unknown-reservation' };
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const unavailableHost = { ...host, agents: { ...host.agents, get: () => { throw new Error('unavailable'); } } };
    const before = store.readAllSync();
    expect(await runtimeControlFor(service).continueFromBoard(input, unavailableHost)).toMatchObject({
      ok: false, code: 'activity-unknown',
    });
    expect(store.readAllSync()).toEqual(before);
    expect(await runtimeControlFor(service).continueFromBoard(input, host)).toMatchObject({ ok: true });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
    expect(service.snapshotSync().events.findLast(event => event.kind === 'runtime/continue-requested')?.payload)
      .toMatchObject({ quiescence: { kind: 'host-agent', evidence: { sessionId: identity.sessionId } } });
  });

  it('reserves one attempt across two services sharing an event file', async () => {
    const { service, eventDir, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const other = new KanbanService(new FileEventStore(eventDir), undefined, undefined, undefined, () => 'open');
    const results = await Promise.all([
      service.reserveRuntimeAttempt(target, round.id),
      other.reserveRuntimeAttempt(target, round.id),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(service.snapshotSync().events.filter(event => event.kind === 'runtime/attempt-reserved')).toHaveLength(1);
  });

  it('serializes shared event-store operations with an inter-process lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-lock-'));
    temporaryDirs.push(dir);
    const first = new FileEventStore<KanbanEvent>(dir);
    const second = new FileEventStore<KanbanEvent>(dir);
    const order: string[] = [];
    const one = first.withExclusive!(async () => {
      order.push('first-start');
      await new Promise(resolve => setTimeout(resolve, 40));
      order.push('first-end');
    });
    const two = second.withExclusive!(async () => order.push('second'));
    await Promise.all([one, two]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });

  it('continues an interrupted card from its bound role /resume command after Host quiescence', async () => {
    const { service, store, eventDir, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'card-local-continue';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'gate', confidence: 'verified',
      detail: 'lint coverage adapter unavailable', evidenceRefs: [],
    });
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const beforeEvents = store.readAllSync().length;
    const result = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-role-1', continuationNote: '继续本卡',
    }, host);

    expect(result).toMatchObject({ ok: true, roundId: expect.any(String), delivery: 'dispatch' });
    const state = service.snapshotSync();
    expect(state.runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe('settled');
    const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
    expect(current).toMatchObject({ roundId: (result as { roundId: string }).roundId, attemptId: null, interruptionId: null });
    const receipt = state.runtime.continueReceipts.get('role-command:' + identity.sessionId + ':cmd-role-1');
    expect(receipt).toMatchObject({
      sourceKind: 'role-command', expectedInterruptionId: interruptionId,
      continuationNote: '继续本卡', roundId: (result as { roundId: string }).roundId,
    });
    expect(receipt?.quiescence?.kind).toBe('host-agent');
    expect(agent.cancelCount).toBe(1);
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    expect(store.batches.at(-1)?.map(event => event.kind))
      .toEqual(['runtime/continue-requested', 'runtime/round-opened']);

    // The same commandId is one logical invocation: replay stays on the first round.
    const replay = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-role-1', continuationNote: '继续本卡',
    }, host);
    expect(replay).toEqual({ ok: true, kind: 'continued', roundId: (result as { roundId: string }).roundId, delivery: 'already-active' });
    expect(agent.cancelCount).toBe(1);
    expect(store.readAllSync()).toHaveLength(beforeEvents + 2);
    expect(await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-role-1', continuationNote: '不同描述',
    }, host)).toMatchObject({ ok: false, code: 'permission-denied' });

    // A fresh process replay rebuilds the exact same round from the persisted events.
    const restored = new KanbanService(new FileEventStore(eventDir), undefined, undefined, undefined, () => 'open');
    expect(restored.snapshotSync().runtime.rounds.size).toBe(2);
    expect(restored.snapshotSync().runtime.continueReceipts.get('role-command:' + identity.sessionId + ':cmd-role-1'))
      .toEqual(receipt);
    expect(await runtimeControlFor(restored).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-role-1', continuationNote: '继续本卡',
    }, host)).toEqual({ ok: true, kind: 'continued', roundId: (result as { roundId: string }).roundId, delivery: 'already-active' });
  });

  it('refuses a stale interruption pointer and every retired natural-language continue entry', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'role-stale-old', identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'gate', confidence: 'verified',
      detail: 'first adapter outage', evidenceRefs: [],
    });
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    // The previous role chat entry is retired and cannot be used to move the card.
    expect(await runtimeControlFor(service).continueFromRoleUser({
      sessionId: identity.sessionId, rpcId: 'role-rpc-1', messageId: 'role-message-1', target,
      expectedInterruptionId: 'role-stale-old', continuationNote: '继续本卡',
    }, host)).toMatchObject({ ok: false, code: 'permission-denied' });
    const before = service.snapshotSync();
    expect(before.tasks.get(task.id)?.status).toBe('interrupted');
    expect(before.runtime.continueReceipts.size).toBe(0);
    expect(agent.cancelCount).toBe(0);
  });

  it('rejects /resume from a session not bound to the task', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'wrong-card-session';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'gate', confidence: 'verified',
      detail: 'adapter unavailable', evidenceRefs: [],
    });
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);

    const result = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: 'another-role-session', taskId: task.id, commandId: 'cmd-wrong-session',
    }, host);

    expect(result).toMatchObject({ ok: false, code: 'permission-denied' });
    expect(agent.cancelCount).toBe(0);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
  });

  it('releases a condition-verified blocked card through /resume and replays it once', async () => {
    const { service, store, task, target, eventDir } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'runner-interrupted: process restarted', 'system');
    const block = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'task/blocked')!;
    const epoch = (block.payload.blockEpoch as { id: string }).id;
    const { host, agent } = fakeQuiescenceHost(identity.sessionId, false);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const result = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-blocked', continuationNote: '环境已恢复',
    }, host);
    expect(result).toMatchObject({ ok: true, kind: 'unblocked', delivery: 'dispatch' });
    const state = service.snapshotSync();
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    const unblocked = state.events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked');
    expect(unblocked).toHaveLength(1);
    expect(unblocked[0]?.payload['runtimeDisposition']).toMatchObject({
      requestId: 'role-command:' + identity.sessionId + ':cmd-blocked',
      blockEpochId: epoch,
      reason: '环境已恢复',
    });
    const afterFirst = store.readAllSync().length;
    expect(afterFirst).toBeGreaterThan(before.length);
    expect(await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-blocked', continuationNote: '环境已恢复',
    }, host)).toMatchObject({ ok: true, kind: 'unblocked', delivery: 'already-active', roundId: (result as { roundId: string }).roundId });
    expect(store.readAllSync()).toHaveLength(afterFirst);
    expect(await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-blocked', continuationNote: '不同描述',
    }, host)).toMatchObject({ ok: false, code: 'permission-denied' });
    // A later unrelated block must not be released by replaying an old command.
    await service.blockTask(task.id, 'runner-interrupted: a later independent restart', 'system');
    const laterBlock = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'task/blocked')!;
    const laterEpoch = (laterBlock.payload.blockEpoch as { id: string }).id;
    expect(laterEpoch).not.toBe(epoch);
    expect(await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-blocked', continuationNote: '环境已恢复',
    }, host)).toMatchObject({ ok: true, kind: 'unblocked', delivery: 'already-active', roundId: (result as { roundId: string }).roundId });
    expect(service.snapshotSync().tasks.get(task.id)).toMatchObject({ status: 'blocked', blockedEpochId: laterEpoch });
    const restored = new KanbanService(new FileEventStore(eventDir), undefined, undefined, undefined, () => 'open');
    expect(restored.snapshotSync().tasks.get(task.id)).toMatchObject({ status: 'blocked', blockedEpochId: laterEpoch });
    expect(restored.snapshotSync().events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')).toHaveLength(1);
  });

  it('keeps revision-awaiting blocks and unverified blockers closed to /resume', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockRuntimeTask(identity, 'required permission has not been granted', 'permission-denied');
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = agent.cancelCount;
    expect(await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-unverified',
    }, host)).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
    expect(agent.cancelCount).toBe(before);
  });

  it('refuses /resume while a D revision request is waiting for Ask Me approval', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockRuntimeTask(identity, 'required permission has not been granted', 'permission-denied');
    const candidateId = 'rev-' + task.id + '-0123456789abcdef';
    const read = service.snapshotSync.bind(service);
    vi.spyOn(service, 'snapshotSync').mockImplementation(() => {
      const state = read();
      const currentTask = state.tasks.get(task.id)!;
      const tasks = new Map(state.tasks).set(task.id, {
        ...currentTask, assignee: 'd' as const, mode: 'execute' as const,
      });
      const events = [...state.events, {
        seq: (state.events.at(-1)?.seq ?? -1) + 1,
        chainId: task.chainId, taskId: task.id, kind: 'contract/revision-requested', author: 'd',
        payload: {
          candidate: {
            id: candidateId, requestingTaskId: task.id,
            ref: { id: candidateId, revision: 1, digest: 'c'.repeat(64) },
          },
        },
        at: Date.now(),
      } as unknown as KanbanEvent];
      return { ...state, tasks, events };
    });
    const { host } = fakeQuiescenceHost(identity.sessionId);
    const before = store.readAllSync();
    const result = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-ask-me',
    }, host);
    expect(result).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect((result as { detail: string }).detail).toContain(candidateId);
    expect((result as { detail: string }).detail).toContain('Ask Me');
    expect(store.readAllSync()).toEqual(before);
    expect(read().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('refuses /resume and board disposition when the owning chain is blocked', async () => {
    const { service, store, task, target, chain } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'runner-interrupted: process restarted', 'system');
    await service.blockChain(chain.id, 'stall watchdog stopped the chain');
    const block = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'task/blocked')!;
    const epoch = (block.payload.blockEpoch as { id: string }).id;
    const { host, agent } = fakeQuiescenceHost(identity.sessionId, false);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const control = runtimeControlFor(service);

    expect(await control.resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-chain-blocked', continuationNote: '尝试绕过链级阻塞',
    }, host)).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(await control.applyBlockedDispositionFromBoard({
      requestId: 'board-chain-blocked', taskId: task.id, expectedBlockEpochId: epoch,
      disposition: 'continue', reason: '尝试看板解除链级阻塞',
    }, 'authenticated-board-peer', host)).toMatchObject({ ok: false, code: 'condition-unverified' });

    expect(agent.cancelCount).toBe(0);
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)).toMatchObject({ status: 'blocked', blockedEpochId: epoch });
    expect(service.snapshotSync().chains.get(chain.id)?.status).toBe('blocked');
  });

  it('never clears a newer interruption that arrived during /resume quiescence', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'first-interruption', identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'gate', confidence: 'verified',
      detail: 'first outage', evidenceRefs: [],
    });
    let newer: Promise<void> | undefined;
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const originalWhenIdle = agent.whenIdle;
    agent.whenIdle = async () => {
      newer ??= service.interruptRuntime(identity, {
        id: 'newer-interruption', identity, target, code: 'user-cancelled',
        category: 'session-protocol', source: 'host', confidence: 'verified',
        detail: 'newer stop arrived while /resume was verifying quiescence', evidenceRefs: [],
      });
      await newer;
      await originalWhenIdle();
    };
    const before = store.readAllSync().length;
    const result = await runtimeControlFor(service).resumeFromRoleCommand({
      sessionId: identity.sessionId, taskId: task.id, commandId: 'cmd-race',
    }, host);
    expect(result).toMatchObject({ ok: false, code: 'stale-interruption' });
    const state = service.snapshotSync();
    expect(state.runtime.currentByTarget.get(runtimeTargetKey(target))?.interruptionId).toBe('newer-interruption');
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
    expect(state.runtime.continueReceipts.size).toBe(0);
    expect(state.runtime.rounds.size).toBe(1);
    expect(store.readAllSync().some(event => event.kind === 'runtime/continue-requested')).toBe(false);
    expect(store.readAllSync().length).toBeGreaterThan(before);
  });

  it.each(['runner-interrupted: process restarted', 'model-unavailable: insufficient balance'])('continues the exact historical environment block: %s', async reason => {
    const { service, task, target, eventDir } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, reason, 'system');
    const block = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'task/blocked')!;
    const epoch = (block.payload.blockEpoch as { id: string }).id;
    const { host, agent } = fakeQuiescenceHost(identity.sessionId, !reason.startsWith('runner-interrupted'));
    bindRuntimeIdentity(agent, identity);
    const input = { requestId: 'environment-continue', taskId: task.id, expectedBlockEpochId: epoch,
      disposition: 'continue' as const, reason: 'Environment restored; retry the original task' };
    const control = runtimeControlFor(service);
    expect(await control.applyBlockedDispositionFromBoard(input, 'board-peer', host)).toMatchObject({ ok: true });
    expect(await control.applyBlockedDispositionFromBoard(input, 'board-peer', host)).toMatchObject({ ok: true });
    expect(service.snapshotSync().events.filter(event => event.taskId === task.id && event.kind === 'task/unblocked')).toHaveLength(1);
    expect(new KanbanService(new FileEventStore(eventDir)).snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('records a restart as an interruption and continues the original session', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await reconcileOrphanRunningTasks(service, service.snapshotSync().tasks.values(), '/private/tmp/dsh-restart-test.log');
    const state = service.snapshotSync();
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    const interruption = state.runtime.currentByTarget.get(JSON.stringify(['task', task.chainId, task.id]))?.interruptionId;
    expect(interruption).toBeTruthy();
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    expect(await runtimeControlFor(service).continueFromBoard({ requestId: 'restart-continue', target,
      expectedInterruptionId: interruption! }, host)).toMatchObject({ ok: true });
    expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(identity.sessionId);
  });

  it.each(['insufficient balance', '402 payment required', '余额不足', 'credit balance is too low'])('classifies provider billing failures as recoverable: %s', message => {
    expect(classifyTurnError(null, message)).toBe('transient');
  });
  it('refuses to persist a generic environment blocker that has no release path', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });

    // A generic environment obstacle is an interruption, not a blocked card:
    // the blocked-disposition path has no verified condition adapter for it,
    // so a blocked card would have no release route at all.
    await expect(service.blockRuntimeTask(identity, 'host-side work must stop before retry', 'environment-unavailable'))
      .rejects.toThrow(/environment-unavailable.*interruption|must be recorded as an interruption/i);
    expect(service.snapshotSync().tasks.get(task.id)?.status).not.toBe('blocked');
  });

  it('persists ready → reserved → active → interrupted without pre-reporting running', async () => {
    const { service, store, task, target } = await v2TaskService();
    const runtime = service as unknown as {
      openRuntimeRound(target: RuntimeTarget): Promise<RuntimeRound>;
      reserveRuntimeAttempt(target: RuntimeTarget, roundId: string): Promise<RuntimeIdentity>;
      activateRuntimeAttempt(identity: RuntimeIdentity, turn: number, step: number, sessionStartSeq: number, signal: AbortSignal, context: RuntimeActivationContext): Promise<void>;
      interruptRuntime(identity: RuntimeIdentity, reason: RuntimeInterruption): Promise<void>;
    };
    expect(runtime.openRuntimeRound).toBeTypeOf('function');
    expect(runtime.reserveRuntimeAttempt).toBeTypeOf('function');
    expect(runtime.activateRuntimeAttempt).toBeTypeOf('function');
    expect(runtime.interruptRuntime).toBeTypeOf('function');

    const round = await runtime.openRuntimeRound(target);
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('ready');

    const identity = await runtime.reserveRuntimeAttempt(target, round.id);
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('ready');
    expect((await service.snapshot()).runtime.attempts.get(JSON.stringify([
      JSON.stringify(['task', target.chainId, task.id]), round.id, identity.attemptId, identity.sessionId,
    ]))?.status).toBe('reserved');

    await runtime.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('running');
    expect(store.batches.at(-1)?.map(event => event.kind)).toEqual(['task/claimed', 'runtime/attempt-started']);

    const interruption: RuntimeInterruption = {
      id: 'interrupt-cancelled',
      identity,
      target,
      code: 'user-cancelled',
      category: 'environment-unavailable',
      source: 'host',
      confidence: 'verified',
      detail: 'cancelled by user',
      evidenceRefs: ['host:turn-1'],
    };
    await runtime.interruptRuntime(identity, interruption);

    const state = await service.snapshot();
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
    expect(state.runtime.attempts.get(JSON.stringify([
      JSON.stringify(['task', target.chainId, task.id]), round.id, identity.attemptId, identity.sessionId,
    ]))?.status).toBe('settled');
    expect(store.batches.at(-1)?.map(event => event.kind)).toEqual(['runtime/attempt-ended', 'runtime/interrupted']);

    runtimeControlFor(service);
    const forged = {
      controlId: 'board:forged',
      origin: 'board',
      action: 'continue-runtime',
      ownerSessionId: 'owner',
      messageId: 'forged',
      target,
      expectedInterruptionId: interruption.id,
      qualityScope: [],
    };
    const denied = await service.continueRuntime({
      requestId: 'forged',
      target,
      expectedInterruptionId: interruption.id,
    }, forged as never);
    expect(denied).toMatchObject({ ok: false, code: 'permission-denied' });
    expect((await service.snapshot()).runtime.rounds.size).toBe(1);
  });

  it('continues from a current main-session RPC and rejects a different session owner', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruption: RuntimeInterruption = {
      id: 'main-user-interruption', identity, target, code: 'user-cancelled',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'cancelled by user', evidenceRefs: [],
    };
    await service.interruptRuntime(identity, interruption);
    const events = new RuntimeUserInputEvidence();
    events.observe('owner', {
      type: 'user/message', seq: 20,
      data: { id: 'user-message-20', role: 'user', source: { kind: 'user', rpcId: 'rpc-20' },
        content: [{ type: 'text', text: `/kanban-continue ${target.chainId} task ${task.id} interruption ${interruption.id}` }] },
    });
    events.observe('owner', {
      type: 'tool/call', seq: 21,
      data: { turn: 2, step: 1, callId: 'call-21', name: 'kanban_continue', arguments: '{}' },
    });
    const control = runtimeControlFor(service);
    const proof = events.resolve('owner', 'call-21', 'kanban_continue');
    expect(proof).not.toBeNull();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const denied = await control.continueFromMainUser({
      ...proof!, sessionId: 'other-session',
    }, host);
    expect(denied).toMatchObject({ ok: false, code: 'permission-denied' });

    const result = await control.continueFromMainUser(proof!, host);
    expect(result).toMatchObject({ ok: true, delivery: 'dispatch' });
    expect(agent.cancelCount).toBe(1);
    const replay = await control.continueFromMainUser(proof!, host);
    expect(replay).toMatchObject({ ok: true, roundId: expect.any(String) });
    if (!result.ok || !replay.ok) throw new Error('main-session continuation replay must succeed');
    expect(replay.roundId).toBe(result.roundId);
    expect(agent.cancelCount).toBe(1);
    const state = await service.snapshot();
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    expect(state.runtime.continueReceipts.get(proof!.rpcId)).toMatchObject({ sourceKind: 'main-user' });
  });

  it('exposes raw user text only for the exact latest user message and matching tool call', () => {
    const events = new RuntimeUserInputEvidence();
    const resolveMessage = (events as unknown as { resolveMessage?: (sessionId: string, callId: string, toolName: string) => unknown }).resolveMessage;
    expect(resolveMessage).toBeTypeOf('function');
    events.observe('owner', {
      type: 'user/message', seq: 30,
      data: { id: 'approval-message-30', role: 'user', source: { kind: 'user', rpcId: 'rpc-30' },
        content: [{ type: 'text', text: '确认本次策略补充' }] },
    });
    events.observe('owner', {
      type: 'tool/call', seq: 31,
      data: { callId: 'save-31', name: 'planning_checklist_save', arguments: '{}' },
    });
    expect(resolveMessage?.call(events, 'owner', 'save-31', 'planning_checklist_save')).toEqual({
      sessionId: 'owner', rpcId: 'rpc-30', messageId: 'approval-message-30', callId: 'save-31',
      toolName: 'planning_checklist_save', userSeq: 30, callSeq: 31, text: '确认本次策略补充',
    });
    expect(resolveMessage?.call(events, 'other-session', 'save-31', 'planning_checklist_save')).toBeNull();
    expect(resolveMessage?.call(events, 'owner', 'save-31', 'planning_prefetch')).toBeNull();

    events.observe('owner', {
      type: 'user/message', seq: 32,
      data: { id: 'question-reply-32', role: 'user', source: { kind: 'user-question-reply', callId: 'old-question' },
        content: [{ type: 'text', text: '确认本次策略补充' }] },
    });
    events.observe('owner', {
      type: 'tool/call', seq: 33,
      data: { callId: 'save-33', name: 'planning_checklist_save', arguments: '{}' },
    });
    expect(resolveMessage?.call(events, 'owner', 'save-33', 'planning_checklist_save')).toBeNull();
  });

  it('continues an environment interruption on the same card through the board continuation path', async () => {
    const { service, store, eventDir, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    // An environment obstacle is an interruption, so the same card continues on
    // itself: the user confirms the continuation and the card gets a new runtime
    // round. No condition-resolution proof is required, but old Host activity
    // must be stopped and recorded before the new round opens.
    const interruptionId = 'interruption-env-1';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'host-side work must stop before retry', evidenceRefs: [],
    });

    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const control = runtimeControlFor(service) as unknown as {
      continueFromBoard(input: {
        requestId: string;
        target: RuntimeTarget;
        expectedInterruptionId: string;
        continuationNote?: string;
      }, host: RuntimeQuiescenceHost): Promise<{ ok: boolean; roundId?: string; code?: string }>;
    };
    const input = {
      requestId: 'board-continue-1',
      target,
      expectedInterruptionId: interruptionId,
      continuationNote: 'Resume with the recorded diagnosis and continue fixing the task.',
    };
    const beforeStale = store.batches.length;
    const stale = await control.continueFromBoard({ ...input, expectedInterruptionId: 'unknown-interruption' }, host);
    expect(stale).toMatchObject({ ok: false, code: 'stale-interruption' });
    expect(agent.cancelCount).toBe(0);
    expect(store.batches).toHaveLength(beforeStale);

    const result = await control.continueFromBoard(input, host);
    expect(result).toMatchObject({ ok: true, roundId: expect.any(String) });
    expect(agent.cancelCount).toBe(1);
    const eventCount = store.readAllSync().length;
    const replay = await control.continueFromBoard(input, host);
    // Replaying the same requestId is idempotent: it returns the same round
    // and does not open a second one.
    expect(replay).toMatchObject({ ok: true, roundId: result.roundId });
    expect(agent.cancelCount).toBe(1);
    expect(store.readAllSync()).toHaveLength(eventCount);

    const state = await service.snapshot();
    expect(state.tasks.get(task.id)?.status).toBe('ready');
    expect(state.tasks.get(task.id)?.attempts).toBe(0);
    expect(state.runtime.rounds.size).toBe(2);
    expect(store.batches.at(-1)?.map(event => event.kind)).toEqual(['runtime/continue-requested', 'runtime/round-opened']);
    const continuation = state.events.at(-2);
    expect(continuation?.kind).toBe('runtime/continue-requested');
    expect(continuation?.payload).toMatchObject({
      requestId: 'board-continue-1', target, expectedInterruptionId: interruptionId,
      sourceKind: 'board', continuationNote: input.continuationNote,
      quiescence: { kind: 'host-agent', evidence: { sessionId: identity.sessionId, agentId: identity.sessionId, liveDescendantAgentIds: [] } },
    });

    const restored = new KanbanService(new FileEventStore(eventDir), undefined, undefined, undefined, () => 'open');
    const replayed = await restored.snapshot();
    expect(replayed.tasks.get(task.id)?.status).toBe('ready');
    expect(replayed.runtime.rounds.size).toBe(2);
    expect(replayed.events.at(-2)?.payload).toEqual(continuation?.payload);
  });

  it('does not release an unverified permission blocker merely because the Host is quiet', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockRuntimeTask(identity, 'required permission has not been granted', 'permission-denied');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const result = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'unverified-permission', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Try despite the missing permission',
    }, 'authenticated-board-peer', host);
    expect(result).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(agent.cancelCount).toBe(0);
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('releases a method-revision blocker whose recorded conclusion no longer satisfies the acceptance rules', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id,
      'contract-v2 method-revision-required: preserve the accepted result and request a formal method revision through the controlled D path',
      'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'review-conclusion-void', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'The recorded review conclusion is void under the current acceptance rules',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
    expect(store.readAllSync().some(event => event.taskId === task.id && event.kind === 'task/unblocked')).toBe(true);
  });

  it('releases the exact legacy evidence-change blocker through the same void-review path', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id,
      'contract-v2 active references or GREEN evidence changed before completed', 'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'legacy-review-conclusion-void', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'The recorded review conclusion was void under the current rules.',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
    expect(store.readAllSync().some(event => event.taskId === task.id && event.kind === 'task/unblocked')).toBe(true);
    const replay = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'legacy-review-conclusion-void', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'The recorded review conclusion was void under the current rules.',
    }, 'authenticated-board-peer', host);
    expect(replay).toMatchObject({ ok: true, disposition: 'continue', roundId: released.ok ? released.roundId : '' });
  });

  it('keeps near matches of the legacy evidence-change blocker fail-closed', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const changed = 'contract-v2 active references or GREEN evidence changed before completed';
    await service.blockTask(task.id, changed + ' (stale copy)', 'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const refused = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'near-match-review-blocker', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'A different blocker must not reuse the void-review proof.',
    }, 'authenticated-board-peer', host);
    expect(refused).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('keeps a method-revision blocker that still carries a legal revision request', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    (service as unknown as { readContractReviewResult: () => Promise<unknown> }).readContractReviewResult = async () => ({
      acceptance: 'method-revision-required', verdict: null, evidenceRefs: [], gaps: [],
      issues: [{
        severity: 'critical', title: 'The approved method cannot decide this delivery', resolved: false,
        basis: 'target-a', problem: 'The approved method cannot decide this approved target.',
      }],
    });
    await service.blockTask(task.id,
      'contract-v2 method-revision-required: preserve the accepted result and request a formal method revision through the controlled D path',
      'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const refused = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'review-conclusion-legal', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Release the legal method revision request',
    }, 'authenticated-board-peer', host);
    expect(refused).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('rejects a signed method-revision block when the recorded conclusion still has a legal blocking issue', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    (service as unknown as { readContractReviewResult: () => Promise<unknown> }).readContractReviewResult = async () => ({
      acceptance: 'method-revision-required', verdict: null, evidenceRefs: [], gaps: [],
      issues: [{
        severity: 'high', title: 'The approved method cannot decide this delivery', resolved: false,
        basis: 'target-a', problem: 'The approved method cannot decide this approved target.',
      }],
    });
    const { signedFailureFact } = await import('../../src/domain/failure-write.js');
    await service.blockTask(task.id,
      'contract-v2 method-revision-required: preserve the accepted result and request a formal method revision through the controlled D path',
      'system', {
        fact: signedFailureFact('real-quality-failure', 'method-revision-required',
          'contract-v2 method-revision-required: preserve the accepted result and request a formal method revision through the controlled D path'),
      });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const refused = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'signed-review-conclusion-legal', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Release the legal method revision request',
    }, 'authenticated-board-peer', host);
    expect(refused).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('releases a signed method-revision block with a non-legacy reason when its review conclusion is void', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    (service as unknown as { readContractReviewResult: () => Promise<unknown> }).readContractReviewResult = async () => null;
    const { signedFailureFact } = await import('../../src/domain/failure-write.js');
    await service.blockTask(task.id, 'method revision required', 'system', {
      fact: signedFailureFact('real-quality-failure', 'method-revision-required', 'method revision required'),
    });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'signed-review-conclusion-void-nonlegacy-reason', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'The recorded conclusion is no longer a legal blocker',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('releases a card an agent blocked on its own judgment', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'the reviewer needs one more read of the plan', 'pt', { boundTaskId: task.id });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'agent-judgment-release', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'The reviewer re-read the plan and can continue',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
    expect(store.readAllSync().some(event => event.taskId === task.id && event.kind === 'task/unblocked')).toBe(true);
  });

  it('renews an exhausted retry budget window without touching the quality gate', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'gave_up: max retries', 'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'budget-window-renewal', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Grant one more attempt window',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('releases a signed protocol-violation block through the same signed recovery classifier', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const { signedFailureFact } = await import('../../src/domain/failure-write.js');
    await service.blockTask(task.id, 'gave_up: protocol_violation after 2 review cycles without complete/block', 'system', {
      fact: signedFailureFact('real-quality-failure', 'protocol-violation-exhausted', 'protocol violation budget exhausted'),
    });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'protocol-violation-release', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Review the repeated closeout failures and resume explicitly',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('names the missing recovery path for a system blocker without one', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'contract-v2 gate unavailable', 'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const refused = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'unsupported-system-blocker', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Try to release it',
    }, 'authenticated-board-peer', host);
    expect(refused).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(refused.ok === false && refused.detail).toContain('no automated recovery path');
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');
  });

  it('releases a checklist blocker only after the same completion preflight passes', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const handoff = { summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues: [] } }, completedAt: 1 };
    // The checklist gate rejected the completion, so the card is blocked with
    // the rejected delivery attached.
    service.setChecklistLifecycleHook(async () => ({
      ok: false, reason: 'checklist-rework-review-invalid: cannot resolve repair issue refs',
    }));
    await service.blockTask(task.id, 'checklist-rework-review-invalid: cannot resolve repair issue refs', 'system', {
      rejectedHandoff: handoff,
    });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    expect(block?.payload['rejectedHandoff']).toBeTruthy();

    // The preflight still fails: the blocker stays, and nothing is released.
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);
    const before = store.readAllSync();
    const stillBlocked = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'checklist-unresolved', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Plugin fixed the review evidence',
    }, 'authenticated-board-peer', host);
    expect(stillBlocked).toMatchObject({ ok: false, code: 'condition-unverified' });
    expect(agent.cancelCount).toBe(0);
    expect(store.readAllSync()).toEqual(before);
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('blocked');

    // The same preflight now passes: the condition is proven and released.
    service.setChecklistLifecycleHook(async () => ({ ok: true, validator: 'local' }));
    const released = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'checklist-resolved', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Plugin fixed the review evidence',
    }, 'authenticated-board-peer', host);
    expect(released).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('recovers the rejected delivery from the role session when the block event carries no handoff', async () => {
    const { service, store, task, target } = await v2TaskService();
    const sessionCwd = service.snapshotSync().chains.get(task.chainId)?.workspaceDir ?? '';
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    // The card was blocked before its completion was persisted: the block
    // event has no rejected delivery attached.
    await service.blockTask(task.id, 'checklist-rework-review-invalid: cannot resolve repair issue refs', 'system');
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    expect(block?.payload['rejectedHandoff']).toBeUndefined();

    // The role's session log still holds the exact delivery it submitted.
    const sessionsRoot = mkdtempSync(join(tmpdir(), 'runtime-control-sessions-'));
    temporaryDirs.push(sessionsRoot);
    const bucket = join(sessionsRoot, sessionSlugForCwd(sessionCwd), encodeSessionDirName(identity.sessionId));
    mkdirSync(bucket, { recursive: true });
    const call = JSON.stringify({
      type: 'tool/call', seq: 1, time: 1,
      data: {
        callId: 'call-1', name: 'kanban_complete',
        arguments: JSON.stringify({
          taskId: task.id, summary: 'DT 复审完成',
          metadata: { review_evidence: { verdict: 'pass', issues: [{ refs: ['1.2'], resolved: true }] } },
          completedAt: 1,
        }),
      },
    });
    writeFileSync(join(bucket, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(call + '\n', 'utf8')));

    service.setChecklistLifecycleHook(async () => ({ ok: true, validator: 'local' }));
    const control = runtimeControlFor(service);
    control.sessionsRoot = sessionsRoot;
    control.sessionCwdHint = sessionCwd;
    const { host } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(host.agents.get(identity.sessionId) as never, identity);
    const result = await control.applyBlockedDispositionFromBoard({
      requestId: 'checklist-from-session', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Plugin fixed the review evidence',
    }, 'authenticated-board-peer', host);
    expect(result).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
    // The recovered delivery is persisted so the replay binds to the same facts.
    expect(service.snapshotSync().events.some(event => event.taskId === task.id
      && event.kind === 'task/blocked-completion-input')).toBe(true);
  });

  it('releases a checklist blocker whose Agent already settled with the block', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const handoff = { summary: 'review', metadata: { review_evidence: { verdict: 'pass', issues: [] } }, completedAt: 1 };
    await service.blockTask(task.id, 'checklist-rework-review-invalid: cannot resolve repair issue refs', 'system', {
      rejectedHandoff: handoff,
    });
    // The blocked card settles its attempt as a failure, so its Agent is gone.
    await service.settleRuntimeAttempt(identity, 'failure', [], { code: 'task-blocked', category: 'unknown', detail: 'blocked' });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();

    service.setChecklistLifecycleHook(async () => ({ ok: true, validator: 'local' }));
    // The Agent is absent and the Host still exposes terminals: the persisted
    // settled failure is the proof that the system stopped it.
    const host = {
      agents: { get: () => undefined, list: () => [], isOwnedBy: () => false },
      terminals: { list: () => [], kill: async () => true, hasOwnerActivity: () => false },
      jobs: { list: () => [], kill: () => 'already-finished', wait: async () => ({ id: 'x', owner: undefined, status: 'completed' }) },
      subagents: { listDescendants: async () => [] },
    } as unknown as RuntimeQuiescenceHost;
    const result = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'checklist-settled-agent', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'Plugin fixed the review evidence',
    }, 'authenticated-board-peer', host);
    expect(result).toMatchObject({ ok: true, disposition: 'continue' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('continues a stale-reclaim block using the runtime condition proof', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.blockTask(task.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');
    await service.settleRuntimeAttempt(identity, 'failure', [], {
      code: 'task-blocked', category: 'session-protocol', detail: 'stale-reclaim',
    });
    const block = [...service.snapshotSync().events].reverse().find(event => event.taskId === task.id && event.kind === 'task/blocked');
    const epoch = (block?.payload['blockEpoch'] as { id: string } | undefined)?.id;
    expect(epoch).toBeTruthy();
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    bindRuntimeIdentity(agent, identity);

    const result = await runtimeControlFor(service).applyBlockedDispositionFromBoard({
      requestId: 'stale-reclaim-continue', taskId: task.id, expectedBlockEpochId: epoch!,
      disposition: 'continue', reason: 'heartbeat recovery verified',
    }, 'authenticated-board-peer', host);

    expect(result).toMatchObject({ ok: true, roundId: expect.any(String), disposition: 'continue' });
    const receipt = service.snapshotSync().events.findLast(event => event.taskId === task.id && event.kind === 'task/unblocked');
    expect(receipt?.payload.runtimeDisposition).toMatchObject({
      blockEpochId: epoch,
      condition: { kind: 'runtime-stale-reclaimed' },
    });
  });

  it('keeps a V2 card interrupted when its exact Host Agent is unavailable', async () => {
    const { service, store, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'interruption-env-missing-agent';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'host-side work must stop before retry', evidenceRefs: [],
    });
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    const control = runtimeControlFor(service) as unknown as {
      continueFromBoard(input: {
        requestId: string;
        target: RuntimeTarget;
        expectedInterruptionId: string;
        continuationNote?: string;
      }, host: RuntimeQuiescenceHost): Promise<{ ok: boolean; code?: string }>;
    };
    const before = store.readAllSync();
    // A continuation does not need a verified condition: the user decides
    // whether the environment is usable again. The absent Agent is accepted
    // only after the Host job and descendant inventories are checked.
    const result = await control.continueFromBoard({
      requestId: 'board-continue-missing-agent', target, expectedInterruptionId: interruptionId,
      continuationNote: 'Try only after Host is quiet.',
    }, host);

    expect(result).toMatchObject({ ok: true });
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('ready');
    expect((await service.snapshot()).runtime.rounds.size).toBe(2);
    expect(store.readAllSync().length).toBeGreaterThan(before.length);
    expect(service.snapshotSync().runtime.continueReceipts.get('board-continue-missing-agent')?.quiescence)
      .toMatchObject({ kind: 'host-agent', evidence: { agentPresence: 'absent', stoppedJobIds: [] } });
  });

  it('continues a settled failed attempt when its absent Agent still has the terminal service', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.settleRuntimeAttempt(identity, 'failure', [], {
      code: 'runtime-unavailable', category: 'environment-unavailable', detail: 'spawn bash ENOENT',
    });
    const interruptionId = 'interruption-settled-missing-terminal-agent';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'The settled Agent is absent.', evidenceRefs: [],
    });
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    host.terminals = { list: () => [], kill: async () => true, hasOwnerActivity: () => false };

    const result = await runtimeControlFor(service).continueFromBoard({
      requestId: 'board-continue-settled-missing-agent', target, expectedInterruptionId: interruptionId,
    }, host);

    expect(result).toMatchObject({ ok: true });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('ready');
  });

  it('keeps a card interrupted when a missing Agent still has an unsettled owned job', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'interruption-orphan-job';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'host-side work must stop before retry', evidenceRefs: [],
    });
    const job = { id: 'bash-orphan', owner: identity.sessionId, status: 'running' };
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    host.jobs = {
      list: owner => owner === identity.sessionId ? [{ ...job }] : [],
      kill: () => 'requested',
      wait: async id => ({ id, owner: identity.sessionId, status: 'running' }),
    };
    const before = service.snapshotSync().events.length;
    const control = runtimeControlFor(service);
    const result = await control.continueFromBoard({
      requestId: 'board-continue-orphan-job', target, expectedInterruptionId: interruptionId,
    }, host);

    expect(result).toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(service.snapshotSync().tasks.get(task.id)?.status).toBe('interrupted');
    expect(service.snapshotSync().events).toHaveLength(before);
  });

  it('continues when the same Host Agent has already rebound to a newer attempt', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'interruption-rebound-agent';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'tool-limit',
      category: 'session-protocol', source: 'tool', confidence: 'verified',
      detail: 'runtime per-round tool budget exhausted', evidenceRefs: [],
    });
    const { host, agent } = fakeQuiescenceHost(identity.sessionId);
    const nextIdentity = { ...identity, roundId: 'round-after-rebind', attemptId: 'attempt-after-rebind' };
    bindRuntimeIdentity(agent, identity);
    expect(markRuntimeAgentQuiescent(agent, identity)).toBe(true);
    bindRuntimeIdentity(agent, nextIdentity);

    const result = await runtimeControlFor(service).continueFromBoard({
      requestId: 'board-continue-after-rebind', target, expectedInterruptionId: interruptionId,
    }, host);

    expect(result).toMatchObject({ ok: true });
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('ready');
  });

  it('continues after plugin reload loses the in-memory attempt binding', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'interruption-after-reload';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'tool-limit',
      category: 'session-protocol', source: 'tool', confidence: 'verified',
      detail: 'runtime per-round tool budget exhausted', evidenceRefs: [],
    });
    const { host } = fakeQuiescenceHost(identity.sessionId);

    const result = await runtimeControlFor(service).continueFromBoard({
      requestId: 'board-continue-after-reload', target, expectedInterruptionId: interruptionId,
    }, host);

    expect(result).toMatchObject({ ok: true });
    expect((await service.snapshot()).tasks.get(task.id)?.status).toBe('ready');
  });

  it('rotates a vanished session to the next incarnation on the same card', async () => {
    const { service, task, target, chain } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    const interruptionId = 'session-gone';
    await service.interruptRuntime(identity, {
      id: interruptionId, identity, target, code: 'activity-unknown',
      category: 'session-protocol', source: 'host', confidence: 'verified',
      detail: 'session-missing: creation receipt exists but stored session is absent. Reconcile the stored session binding before continuing.',
      evidenceRefs: [],
    });
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    const control = runtimeControlFor(service);
    const input = { requestId: 'rotate-1', taskId: task.id, reason: '原会话文件已删除，人工确认换新会话' };

    expect(await control.rotateSessionFromBoard(input, host, undefined)).toMatchObject({
      ok: false, code: 'activity-unknown',
    });
    const recoverable = { stat: async () => ({ header: { id: identity.sessionId, cwd: chain.workspaceDir } }) };
    expect(await control.rotateSessionFromBoard(input, host, recoverable)).toMatchObject({
      ok: false, code: 'session-recoverable',
    });
    const live = fakeQuiescenceHost(identity.sessionId);
    expect(await control.rotateSessionFromBoard(input, live.host, { stat: async () => undefined })).toMatchObject({
      ok: false, code: 'activity-unknown',
    });
    expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(task.sessionId);

    const absent = { stat: async () => undefined };
    expect(await control.rotateSessionFromBoard(input, host, absent)).toMatchObject({
      ok: true, sessionId: `kbn-${task.id}-r1`, delivery: 'dispatch',
    });
    let state = service.snapshotSync();
    const rotated = state.tasks.get(task.id)!;
    expect(rotated.sessionId).toBe(`kbn-${task.id}-r1`);
    expect(rotated.sessionRotations).toBe(1);
    expect(rotated.assignee).toBe(task.assignee);
    expect(rotated.mode).toBe(task.mode);
    expect(rotated.parents).toEqual(task.parents);
    expect(rotated.status).toBe('ready');
    expect(state.events.filter(event => event.kind === 'task/session-rotated')).toHaveLength(1);
    expect(state.events.find(event => event.kind === 'task/session-rotated')?.payload).toMatchObject({
      fromSessionId: task.sessionId, toSessionId: `kbn-${task.id}-r1`, requestId: 'rotate-1',
    });
    const nextRound = state.runtime.currentByTarget.get(runtimeTargetKey(target))!;
    expect(nextRound.attemptId).toBeNull();
    expect(nextRound.interruptionId).toBeNull();

    expect(await control.rotateSessionFromBoard(input, host, absent)).toMatchObject({
      ok: true, sessionId: `kbn-${task.id}-r1`,
    });
    state = service.snapshotSync();
    expect(state.events.filter(event => event.kind === 'task/session-rotated')).toHaveLength(1);

    const nextIdentity = await service.reserveRuntimeAttempt(target, nextRound.roundId);
    expect(nextIdentity.sessionId).toBe(`kbn-${task.id}-r1`);
  });

  it('refuses to rotate a session that is still live or not bound to the current interruption', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.interruptRuntime(identity, {
      id: 'session-gone', identity, target, code: 'activity-unknown',
      category: 'session-protocol', source: 'host', confidence: 'verified',
      detail: 'session-missing: creation receipt exists but stored session is absent', evidenceRefs: [],
    });
    const control = runtimeControlFor(service);
    const live = fakeQuiescenceHost(identity.sessionId);
    expect(await control.rotateSessionFromBoard({ requestId: 'r-live', taskId: task.id, reason: 'r' },
      live.host, { stat: async () => undefined })).toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(task.sessionId);
    expect(service.snapshotSync().events.some(event => event.kind === 'task/session-rotated')).toBe(false);
  });

  it('auto-rotates only a proven absent session and refuses a live or recoverable one', async () => {
    const { service, task, target, chain } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'auto-session-gone', identity, target, code: 'activity-unknown',
      category: 'session-protocol', source: 'host', confidence: 'verified',
      detail: 'session-missing: creation receipt exists but stored session is absent. Reconcile the stored session binding before continuing.',
      evidenceRefs: [],
    });
    const control = runtimeControlFor(service);
    const input = {
      requestId: 'auto:auto-session-gone', taskId: task.id,
      reason: 'auto-recovery: session-missing from durable storage',
    };
    const absent = { stat: async () => undefined };
    const recoverable = { stat: async () => ({ header: { id: identity.sessionId, cwd: chain.workspaceDir } }) };
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    const live = fakeQuiescenceHost(identity.sessionId);

    expect(await control.rotateSessionFromAutoRecovery(input, live.host, absent))
      .toMatchObject({ ok: false, code: 'activity-unknown' });
    expect(await control.rotateSessionFromAutoRecovery(input, host, recoverable))
      .toMatchObject({ ok: false, code: 'session-recoverable' });
    expect(service.snapshotSync().tasks.get(task.id)?.sessionId).toBe(task.sessionId);
    expect(service.snapshotSync().events.some(event => event.kind === 'task/session-rotated')).toBe(false);

    expect(await control.rotateSessionFromAutoRecovery(input, host, absent))
      .toMatchObject({ ok: true, sessionId: `kbn-${task.id}-r1`, delivery: 'dispatch' });
    const state = service.snapshotSync();
    expect(state.tasks.get(task.id)?.sessionId).toBe(`kbn-${task.id}-r1`);
    expect(state.events.find(event => event.kind === 'task/session-rotated')).toMatchObject({
      author: 'system',
      payload: { fromSessionId: task.sessionId, toSessionId: `kbn-${task.id}-r1`, requestId: input.requestId },
    });
  });

  it('rejects automatic rotation without an auto request or for a recoverable session', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'auto-session-gone', identity, target, code: 'activity-unknown',
      category: 'session-protocol', source: 'host', confidence: 'verified',
      detail: 'session-missing: creation receipt exists but stored session is absent', evidenceRefs: [],
    });
    const control = runtimeControlFor(service);
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    expect(await control.rotateSessionFromAutoRecovery({
      requestId: 'manual-request', taskId: task.id, reason: 'auto-recovery: session missing',
    }, host, { stat: async () => undefined })).toMatchObject({ ok: false, code: 'permission-denied' });
    expect(await control.rotateSessionFromAutoRecovery({
      requestId: 'auto:auto-session-gone', taskId: task.id, reason: 'manual reason',
    }, host, { stat: async () => undefined })).toMatchObject({ ok: false, code: 'permission-denied' });
  });

  it('keeps automatic rotation unavailable for non-session-missing interruptions', async () => {
    const { service, task, target } = await v2TaskService();
    const round = await service.openRuntimeRound(target);
    const identity = await service.reserveRuntimeAttempt(target, round.id);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    });
    await service.interruptRuntime(identity, {
      id: 'other-interruption', identity, target, code: 'runtime-unavailable',
      category: 'environment-unavailable', source: 'host', confidence: 'verified',
      detail: 'temporary infrastructure failure', evidenceRefs: [],
    });
    const control = runtimeControlFor(service);
    const { host } = fakeQuiescenceHost(identity.sessionId, false);
    expect(await control.rotateSessionFromAutoRecovery({
      requestId: 'auto:other-interruption', taskId: task.id,
      reason: 'auto-recovery: session-missing',
    }, host, { stat: async () => undefined })).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
