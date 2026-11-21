import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { DEFAULT_RUNTIME_POLICY } from '../../src/domain/runtime-budget.js';
import { runtimeAttemptKey } from '../../src/domain/runtime-execution.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const temporaryDirs: string[] = [];

class RecordingEventStore extends FileEventStore {
  readonly batches: Array<Array<Omit<KanbanEvent, 'seq'>>> = [];

  override async appendBatch(events: Omit<KanbanEvent, 'seq'>[]): Promise<KanbanEvent[]> {
    this.batches.push([...events]);
    return super.appendBatch(events);
  }
}

describe('new V2 runtime adoption', () => {
  afterEach(() => {
    for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('persists policy adoption in the same batch as approved V2 chain creation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-adoption-'));
    temporaryDirs.push(dir);
    const fixture = contractFixture();
    const store = new RecordingEventStore(join(dir, 'events'));
    const service = new KanbanService(store, undefined, undefined, undefined, () => 'open');
    try {
      const approval = {
        ...fixture.index.approvals.get('approval-a')!,
        candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');

      const chain = await service.createChain({
        title: 'new V2 runtime chain',
        ownerSessionId: 'owner',
        workspaceDir: fixture.tempDir,
        executionContractVersion: 2,
        v2Admission: admission.v2Admission,
        approvedPolicy: admission.approvedPolicy,
      }, 'human');

      const batch = store.batches.find(events => events.some(event => event.kind === 'chain/created' && event.chainId === chain.id));
      expect(batch?.map(event => event.kind)).toEqual([
        'chain/created',
        'contract/policy-approved',
        'runtime/adopted',
      ]);
      const expectedPolicySnapshot = {
        ...DEFAULT_RUNTIME_POLICY,
        deliveryAnchorVersion: 1 as const,
        blockedDispositionVersion: 1 as const,
        blockedConditionVersion: 1 as const,
      };
      expect(batch?.[2]?.payload).toEqual({ version: 1, policySnapshot: expectedPolicySnapshot });
      expect((await service.snapshot()).runtime.adoptedChains.get(chain.id)).toEqual(expectedPolicySnapshot);
      const replayed = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
      expect(replayed.runtime.adoptedChains.get(chain.id)).toEqual(expectedPolicySnapshot);
    } finally {
      await fixture.dispose();
    }
  });

  it.each(['continue', 'external-fixed', 'redirect', 'abandon'] as const)(
    'does not apply legacy %s to an adopted V2 runtime blocker without verified disposition control',
    async disposition => {
      const dir = mkdtempSync(join(tmpdir(), 'runtime-blocked-control-'));
      temporaryDirs.push(dir);
      const fixture = contractFixture();
      const store = new RecordingEventStore(join(dir, 'events'));
      try {
        const approval = {
          ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
          context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
        };
        const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
        const initial = new KanbanService(store, undefined, undefined, undefined, () => 'open');
        const chain = await initial.createChain({
          title: 'blocked V2', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
          executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
        }, 'human');
        const taskId = 'task_blocked';
        await store.appendBatch([
          { chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: 1 },
          { chainId: chain.id, taskId, kind: 'task/created', author: 'system', at: 1, payload: {
            id: taskId, chainId: chain.id, title: 'blocked worker', assignee: 'w', status: 'todo', mode: 'execute',
            sessionId: 'kbn-task_blocked', parents: [],
          } },
        ]);
        const service = new KanbanService(store);
        const target = { kind: 'task' as const, chainId: chain.id, taskId };
        const round = await service.openRuntimeRound(target);
        const identity = await service.reserveRuntimeAttempt(target, round.id);
        await service.blockRuntimeTask(identity, 'real unresolved blocker');
        const blockEvent = service.snapshotSync().events.findLast(event => event.taskId === taskId && event.kind === 'task/blocked');
        const blockEpoch = blockEvent?.payload['blockEpoch'] as Record<string, unknown> | undefined;
        expect(blockEpoch).toMatchObject({ identity, reasonDigest: expect.stringMatching(/^[0-9a-f]{64}$/i) });
        const before = service.snapshotSync();
        const action = disposition === 'abandon'
          ? service.replaceBlockedTask(taskId, 'requested', 'human')
          : service.unblockTask(taskId, { disposition, reason: 'requested' }, 'human');
        await expect(action).rejects.toThrow(/verified V2 blocked disposition/i);
        const after = service.snapshotSync();
        expect(after.tasks.get(taskId)?.status).toBe('blocked');
        expect(after.events).toEqual(before.events);
      } finally {
        await fixture.dispose();
      }
    },
  );

  it('fences new tool calls after a task is blocked while accepting known late results', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-blocked-tool-'));
    temporaryDirs.push(dir);
    const fixture = contractFixture();
    const store = new RecordingEventStore(join(dir, 'events'));
    try {
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const initial = new KanbanService(store, undefined, undefined, undefined, () => 'open');
      const chain = await initial.createChain({
        title: 'block tool fence', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const taskId = 'task_block_fence';
      await store.appendBatch([
        { chainId: chain.id, taskId: null, kind: 'chain/executing', payload: {}, author: 'system', at: 1 },
        { chainId: chain.id, taskId, kind: 'task/created', author: 'system', at: 1, payload: {
          id: taskId, chainId: chain.id, title: 'worker', assignee: 'w', status: 'todo', mode: 'execute',
          sessionId: 'kbn-task_block_fence', parents: [],
        } },
      ]);
      const service = new KanbanService(store);
      const target = { kind: 'task' as const, chainId: chain.id, taskId };
      const round = await service.openRuntimeRound(target);
      const identity = await service.reserveRuntimeAttempt(target, round.id);
      await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      const use = { callId: 'known-call', tool: 'kanban_comment', signatureDigest: 'c'.repeat(64),
        contextDigest: 'd'.repeat(64), counterClass: 'ordinary' as const };
      expect(await service.recordRuntimeToolUse(identity, use)).toEqual({ allowed: true });
      await service.blockTask(taskId, 'human requested stop', 'human');
      const blockedEvent = service.snapshotSync().events.findLast(event => event.taskId === taskId && event.kind === 'task/blocked');
      const blockEpoch = blockedEvent?.payload['blockEpoch'] as Record<string, unknown> | undefined;
      expect(blockEpoch?.['id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(blockEpoch).toMatchObject({ identity, reasonDigest: expect.stringMatching(/^[0-9a-f]{64}$/i) });
      expect(service.snapshotSync().runtime.attempts.get(runtimeAttemptKey(identity))?.status).toBe('active');
      const before = service.snapshotSync().events.length;
      expect(await service.recordRuntimeToolUse(identity, { ...use, callId: 'late-new-call' }))
        .toMatchObject({ allowed: false, code: 'stale-attempt' });
      expect(service.snapshotSync().events).toHaveLength(before);
      await service.recordRuntimeToolResult(identity, use.callId, 'dispatch', 'success', null);
      await service.recordRuntimeToolResult(identity, use.callId, 'final', 'success', null);
      const replayed = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
      expect(replayed.tasks.get(taskId)?.status).toBe('blocked');
      expect([...replayed.runtime.toolResults.values()].filter(entry => entry.result.callId === use.callId))
        .toHaveLength(2);
      expect([...replayed.runtime.toolUses.values()].some(entry => entry.use.callId === 'late-new-call')).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it('persists and reuses a rework D anchor only for its reserved runtime attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-d-anchor-'));
    temporaryDirs.push(dir);
    const store = new FileEventStore(join(dir, 'events'));
    const chainId = 'ch_anchor';
    const sourceTaskId = 'task_source';
    const taskId = 'task_rework';
    const baseSha = 'e'.repeat(40);
    const policySnapshot = { ...DEFAULT_RUNTIME_POLICY, deliveryAnchorVersion: 1 as const };
    const seed = (taskId: string | null, kind: string, payload: Record<string, unknown>) => ({
      chainId, taskId, kind: kind as KanbanEvent['kind'], payload, author: 'system' as const, at: 1,
    });
    await store.appendBatch([
      seed(null, 'chain/created', {
        id: chainId, title: 'anchor test', status: 'executing', ownerSessionId: 'owner',
        executionContractVersion: 2, createdAt: 1,
      }),
      seed(null, 'chain/executing', {}),
      seed(null, 'runtime/adopted', { version: 1, policySnapshot }),
      seed(sourceTaskId, 'task/created', {
        id: sourceTaskId, chainId, title: 'completed D', assignee: 'd', status: 'todo', mode: 'execute',
        sessionId: 'kbn-task_source', reworkOfTaskId: null, parents: [],
      }),
      seed(sourceTaskId, 'task/claimed', {}),
      seed(sourceTaskId, 'task/completed', {
        summary: 'accepted source delivery', metadata: { commit_hash: baseSha }, completedAt: 2,
      }),
      seed(taskId, 'task/created', {
        id: taskId, chainId, title: 'D rework', assignee: 'd', status: 'todo', mode: 'execute',
        sessionId: 'kbn-task_rework', reworkOfTaskId: sourceTaskId, parents: [sourceTaskId],
      }),
      seed(taskId, 'runtime/round-opened', {
        target: { kind: 'task', chainId, taskId }, roundId: 'round-1', previousRoundId: null,
        cause: 'initial', controlRef: `initial:${taskId}`, policySnapshot,
      }),
      seed(taskId, 'runtime/attempt-reserved', {
        identity: { target: { kind: 'task', chainId, taskId }, roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task_rework' },
        ordinal: 1, launchRequestId: 'launch-1',
      }),
    ]);
    const service = new KanbanService(store);
    const identity = {
      target: { kind: 'task' as const, chainId, taskId },
      roundId: 'round-1', attemptId: 'attempt-1', sessionId: 'kbn-task_rework',
    };
    const anchor = {
      repoDir: '/repo', commonGitDir: '/repo/.git', worktreeDir: '/storage/worktrees/task_rework',
      branch: 'dsh-swarm/ch-anchor/task-rework', baseSha, sourceTaskId,
      initialStatusSha256: 'f'.repeat(64), initialFiles: [],
    };

    const activationContext = {
      roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
    };
    await expect(service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, activationContext))
      .rejects.toThrow(/delivery worktree anchor/i);
    expect(service.snapshotSync().tasks.get(taskId)?.status).toBe('ready');
    expect([...service.snapshotSync().runtime.attempts.values()]
      .find(value => value.identity.attemptId === 'attempt-1')?.status).toBe('reserved');

    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    const seqAfterFirstBind = service.snapshotSync().events.length;
    await service.bindRuntimeDeliveryAnchor(identity, anchor);
    expect(service.snapshotSync().events.length).toBe(seqAfterFirstBind);
    expect(service.snapshotSync().runtime.deliveryAnchors.get(taskId)).toMatchObject({ ...anchor, taskId, chainId, identity });
    await expect(service.bindRuntimeDeliveryAnchor(identity, { ...anchor, baseSha: 'a'.repeat(40) }))
      .rejects.toThrow(/already bound to different source state/i);
    await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, activationContext);
    expect([...service.snapshotSync().runtime.attempts.values()]
      .find(value => value.identity.attemptId === 'attempt-1')?.status).toBe('active');

    const replayed = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
    expect(replayed.runtime.deliveryAnchors.get(taskId)).toMatchObject({ ...anchor, taskId, chainId, identity });
    await expect(service.bindRuntimeDeliveryAnchor({ ...identity, attemptId: 'stale-attempt' }, anchor))
      .rejects.toThrow(/current reserved V2 D attempt/i);

    await service.interruptRuntime(identity, {
      id: 'interruption-1', identity, target: identity.target, code: 'host-interrupted',
      category: 'runtime-assembly', source: 'host', confidence: 'verified',
      detail: 'host stopped before session receipt', evidenceRefs: [],
    });
    service.setRuntimeControlVerifier(() => true);
    const continuation = await service.continueRuntime({
      requestId: 'continue-1', target: identity.target, expectedInterruptionId: 'interruption-1',
    }, {
      controlId: 'control-1', origin: 'board', action: 'continue-runtime', ownerSessionId: 'owner',
      messageId: 'continue-1', target: identity.target, expectedInterruptionId: 'interruption-1', qualityScope: [],
      quiescence: {
        kind: 'host-agent',
        evidence: {
          sessionId: identity.sessionId, agentId: identity.sessionId,
          liveDescendantAgentIds: [], terminalSessionIds: [], inactiveOneShotDescendantIds: [],
          drainedContinuableChildIds: [],
        },
      },
    });
    if (!continuation.ok) throw new Error(`${continuation.code}: ${continuation.detail}`);
    expect(continuation.ok).toBe(true);
    const resumedIdentity = await service.reserveRuntimeAttempt(identity.target, continuation.roundId);
    await service.bindRuntimeDeliveryAnchor(resumedIdentity, anchor);
    await expect(service.recordSessionCreated(taskId, resumedIdentity.sessionId, 'system', identity))
      .rejects.toThrow(/invalid v2 runtime session creation receipt/i);
    await service.recordSessionCreated(taskId, resumedIdentity.sessionId, 'system', resumedIdentity);
    const resumed = new KanbanService(new FileEventStore(join(dir, 'events'))).snapshotSync();
    expect(resumed.runtime.deliveryAnchors.get(taskId)?.identity).toEqual(identity);
    expect(resumed.events.find(event => event.kind === 'task/session-created')?.payload['runtimeIdentity'])
      .toEqual(resumedIdentity);
  });
});
