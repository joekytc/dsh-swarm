import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startupRewakeExecutingChains } from '../../src/dispatcher/reconcile.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

function liveService(mode: 'closed' | 'open' = 'closed'): { service: KanbanService; dispose: () => void; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'startup-rewake-service-'));
  const service = new KanbanService(new FileEventStore(dir), undefined, undefined, undefined, () => mode);
  return { service, dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

async function createExecutingV2Chain(service: KanbanService, suffix: string) {
  const fixture = contractFixture();
  const originalApproval = fixture.index.approvals.get('approval-a')!;
  const approval = {
    ...originalApproval,
    id: `approval-${suffix}`,
    requestId: `approval-request-${suffix}`,
    context: { kind: 'planning' as const, sessionId: `owner-${suffix}`, repoDir: fixture.tempDir },
  };
  const policy = {
    ...fixture.policy,
    ref: { ...fixture.policy.ref, id: `policy-${suffix}` },
    sourceRefs: [approval.id],
  };
  const admission = approvedPolicyAdmission(policy, approval, 'open');
  const chain = await service.createChain({
    title: `persisted v2 ${suffix}`,
    ownerSessionId: `owner-${suffix}`,
    workspaceDir: fixture.tempDir,
    checklistContractVersion: 1,
    executionContractVersion: 2,
    v2Admission: admission.v2Admission,
    approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const idempotencyKey = `planning:${canonicalDigest(approval)}`;
  const card = await service.createSpecCard(chain.id, {
    problem: 'Persisted V2 startup fixture',
    solution: 'Create through the service admission path',
    user_stories: [],
    impl_decisions: [],
    testing: 'Exercise startup re-wake',
    out_of_scope: 'No other behavior',
  }, 'human', undefined, undefined, undefined, idempotencyKey);
  await service.approveSpecCard(card.id, 'human', idempotencyKey);
  return { chain, dispose: fixture.dispose };
}

describe('startup executing-chain re-wake', () => {
  it('only evaluates live service state from a real KanbanService instance', async () => {
    const { service, dispose, dir } = liveService('open');
    const { chain, dispose: disposeFixture } = await createExecutingV2Chain(service, 'gate-entry');
    try {
      const input = { site: 'v-wake' as const, kind: 'chain' as const, chainId: chain.id };
      // The decision is the receiver's own method: it reads its own persisted
      // facts and accepts nothing from the caller.
      expect(service.evaluateLegacyExecution(input)).toEqual({ action: 'admit', reason: null });

      const forgedService = { snapshotSync: () => service.snapshotSync() };
      // A foreign object is not a receiver: it has no decision method.
      expect(() => (forgedService as never as { evaluateLegacyExecution: (value: unknown) => unknown })
        .evaluateLegacyExecution(input)).toThrow();

      const SubclassWithOverriddenProjection = class extends KanbanService {
        override snapshotSync() {
          return service.snapshotSync();
        }
      };
      const forgedSubclass = new SubclassWithOverriddenProjection(
        new FileEventStore(join(dir, 'forged-subclass')),
      );
      // The overridden reader is bypassed: the decision comes from the
      // instance's own private store, which knows no chain here.
      expect(forgedSubclass.evaluateLegacyExecution(input))
        .toMatchObject({ action: 'refuse', reason: 'v2-context-unresolved' });
    } finally {
      disposeFixture();
      dispose();
    }
  });

  it('re-wakes a persisted legal V2 chain and awaits its wake', async () => {
    const { service, dispose } = liveService('open');
    const { chain, dispose: disposeFixture } = await createExecutingV2Chain(service, 'await');
    try {
      const logs: string[] = [];
      let resolveWake!: () => void;
      let settled = false;
      const wake = vi.fn(() => new Promise<void>(resolve => { resolveWake = resolve; }));
      const startup = startupRewakeExecutingChains(service, wake, line => logs.push(line))
        .then(() => { settled = true; });

      await Promise.resolve();
      expect(wake).toHaveBeenCalledWith(chain.id);
      expect(settled).toBe(false);
      resolveWake();
      await startup;

      expect(settled).toBe(true);
      expect(logs).toContain(`[startup-rewake] executing chain=${chain.id}`);
    } finally {
      disposeFixture();
      dispose();
    }
  });

  it('isolates one persisted chain wake failure and continues waking the other', async () => {
    const { service, dispose } = liveService('open');
    const first = await createExecutingV2Chain(service, 'failed');
    const second = await createExecutingV2Chain(service, 'healthy');
    try {
      const logs: string[] = [];
    const wake = vi.fn(async (chainId: string) => {
        if (chainId === first.chain.id) throw new Error('wake failed');
    });
      await expect(startupRewakeExecutingChains(service, wake, line => logs.push(line))).resolves.toBeUndefined();

      expect(wake).toHaveBeenCalledTimes(2);
      expect(wake).toHaveBeenCalledWith(first.chain.id);
      expect(wake).toHaveBeenCalledWith(second.chain.id);
      expect(logs).toContain(`[startup-rewake] failed chain=${first.chain.id} Error: wake failed`);
      expect(logs).toContain(`[startup-rewake] executing chain=${second.chain.id}`);
    } finally {
      first.dispose();
      second.dispose();
      dispose();
    }
  });

  it('does not wake abnormal legacy executing chains', async () => {
    const { service, dispose } = liveService();
    try {
      const chain = await service.createChain({ title: 'legacy startup', ownerSessionId: 'owner' }, 'human');
      const card = await service.createSpecCard(chain.id, {
        problem: 'legacy', solution: 'legacy', user_stories: [], impl_decisions: [],
        testing: 'legacy', out_of_scope: 'legacy',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const wake = vi.fn(async () => {});
      const logs: string[] = [];
      await startupRewakeExecutingChains(service, wake, line => logs.push(line));
      expect(wake).not.toHaveBeenCalled();
      expect(logs).toContain(`[startup-rewake] refused chain=${chain.id} reason=legacy-execution-disabled`);
    } finally {
      dispose();
    }
  });

  it('does not consume a caller snapshot to invent receiver facts', async () => {
    const { service, dispose } = liveService();
    try {
      const forged = { chains: new Map([['forged-v2', { status: 'executing' }]]) };
      const wake = vi.fn(async () => {});
      const logs: string[] = [];

      const legacyCallShape = startupRewakeExecutingChains as unknown as (
        service: KanbanService,
        snapshot: unknown,
        wake: (chainId: string) => Promise<void>,
        log: (message: string) => void,
      ) => Promise<void>;
      await legacyCallShape(service, forged, wake, line => logs.push(line));

      expect(wake).not.toHaveBeenCalled();
      expect(logs).toEqual([]);
    } finally {
      dispose();
    }
  });

  it('refuses a real abnormal legacy chain without any persistent side effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'startup-rewake-legacy-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      // A legacy chain: no execution/checklist contract version, no V2 admission.
      const chain = await service.createChain({
        title: 'legacy abnormal chain',
        ownerSessionId: 'owner',
        workspaceDir: '/ws/legacy',
      }, 'human');
      // Legacy chains enter executing only after the spec card is approved.
      const card = await service.createSpecCard(chain.id, {
        problem: 'legacy problem',
        solution: 'legacy solution',
        user_stories: [],
        impl_decisions: [],
        testing: 'legacy testing',
        out_of_scope: 'legacy out of scope',
      }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const task = await service.createTask({
        chainId: chain.id,
        title: 'legacy blocked task',
        body: 'legacy body',
        assignee: 'p',
        mode: 'openspec',
      }, 'human');
      await service.claimTask(task.id, 'system');
      await service.blockTask(task.id, 'role-protocol-violation', 'system');
      const before = await service.snapshot();
      expect(before.tasks.get(task.id)?.status).toBe('blocked');

      // The wake callback must not run for this chain; a call would mean the
      // gate let a legacy chain through to the orchestrator.
      const woken: string[] = [];
      const wake = vi.fn(async (chainId: string) => { woken.push(chainId); });
      const logs: string[] = [];
      await startupRewakeExecutingChains(service, wake, line => logs.push(line));

      expect(woken).toEqual([]);
      expect(wake).not.toHaveBeenCalled();
      expect(logs).toContain(`[startup-rewake] refused chain=${chain.id} reason=legacy-execution-disabled`);
      expect(logs).not.toContain(`[startup-rewake] executing chain=${chain.id}`);

      // Seven dimensions: chain, task, event, heartbeat, session, publication, status.
      const after = await service.snapshot();
      expect(after.chains.size).toBe(before.chains.size);
      expect(after.chains.get(chain.id)).toEqual(before.chains.get(chain.id));
      expect(after.tasks.size).toBe(before.tasks.size);
      expect(after.tasks.get(task.id)).toEqual(before.tasks.get(task.id));
      expect(after.events).toEqual(before.events);
      expect(after.events.length).toBe(before.events.length);
      expect(after.specCards.size).toBe(before.specCards.size);
      expect(after.handoffs.size).toBe(before.handoffs.size);
      expect(after.auditWarnings.size).toBe(before.auditWarnings.size);
      expect(after.runtime.attempts.size).toBe(before.runtime.attempts.size);
      expect(after.runtime.launches.size).toBe(before.runtime.launches.size);
      expect(after.runtime.interruptions.size).toBe(before.runtime.interruptions.size);
      expect(after.runtime.currentByTarget.size).toBe(before.runtime.currentByTarget.size);
      expect(after.contracts?.publications.size ?? 0).toBe(before.contracts?.publications.size ?? 0);
      expect(after.contracts?.pendingPublications.size ?? 0).toBe(before.contracts?.pendingPublications.size ?? 0);
      expect([...after.tasks.values()].flatMap(entry => entry.heartbeats)).toEqual(
        [...before.tasks.values()].flatMap(entry => entry.heartbeats),
      );
      expect([...after.tasks.values()].map(entry => entry.sessionId)).toEqual(
        [...before.tasks.values()].map(entry => entry.sessionId),
      );

      // The refusal survives a restart: replaying the persisted log still refuses.
      const replayedService = new KanbanService(new FileEventStore(dir));
      const replayWoken: string[] = [];
      const replayWake = vi.fn(async (chainId: string) => { replayWoken.push(chainId); });
      const replayLogs: string[] = [];
      await startupRewakeExecutingChains(replayedService, replayWake, line => replayLogs.push(line));
      expect(replayWoken).toEqual([]);
      expect(replayWake).not.toHaveBeenCalled();
      expect(replayLogs).toContain(`[startup-rewake] refused chain=${chain.id} reason=legacy-execution-disabled`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
