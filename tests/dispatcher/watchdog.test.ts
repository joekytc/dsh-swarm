import { describe, it, expect } from 'vitest';
import { Watchdog } from '../../src/dispatcher/watchdog.js';
import { Dispatcher } from '../../src/dispatcher/dispatcher.js';
import { EventWaker } from '../../src/dispatcher/event-waker.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';

async function runningTask() {
  const dir = mkdtempSync(join(tmpdir(), 'wd-'));
  const svc = v2FixtureService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: '', out_of_scope: '' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const t = await svc.createTask({ chainId: chain.id, title: 'w', assignee: 'w', mode: 'kb' }, 'v');
  await svc.claimTask(t.id, 'system');
  // 伪造心跳时间：直接写事件
  const evStore = (svc as unknown as { store: FileEventStore }).store;
  await evStore.append({ chainId: chain.id, taskId: t.id, kind: 'task/heartbeat', payload: {}, author: 'w', at: Date.now() } as never);
  return { svc, dir, t };
}

/** 真实调度器重派路径：runner 仅承担 AgentRunner 的 claim 步骤（failed→claim→running），
 *  重派/熔断决策由 Dispatcher.tick 全量执行（B1）。 */
function makeDispatcher(svc: KanbanService, dir: string, wd: Watchdog, maxRetries: number) {
  return new Dispatcher({
    kanban: svc,
    runner: { runTask: async (id: string) => { await svc.claimTask(id, 'system'); } },
    waker: new EventWaker({} as never, {} as never),
    watchdog: wd,
    maxRetries,
    stateFile: join(dir, 'dispatcher-state.json'),
    logFile: join(dir, 'dispatcher.log'),
  });
}

describe('Watchdog', () => {
  it('reclaims stale running task', async () => {
    const { svc, dir, t } = await runningTask();
    try {
      const wd = new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 });
      await wd.tick(Date.now() + 200_000); // 200s 前最后心跳
      const state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('blocked');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  /** Adopted V2 chains reject task/failed in projection. A stale V2 task must
   *  become a runtime block, not throw out of the watchdog tick: the throw would
   *  abort the whole dispatch round and leave every other task unscheduled. */
  it('blocks a stale adopted-V2 task instead of throwing task/failed at projection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wd-v2-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'v2 watchdog', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, checklistContractVersion: 1,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const task = await seedV2TaskStateForDownstreamTest(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      await svc.claimTask(task.id, 'system');

      const wd = new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 });
      await expect(wd.tick(Date.now() + 200_000)).resolves.toBeUndefined();

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('blocked');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/failed')).toEqual([]);
      const blocked = state.events.find(event => event.taskId === task.id && event.kind === 'task/blocked')!;
      expect(String(blocked.payload['reason'])).toContain('stale-reclaim');
      // The V2 block must carry the disposition epoch the projection requires.
      expect(blocked.payload['blockEpoch']).toMatchObject({ reasonDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A resume starts a new attempt while the previous attempt's heartbeat stays
   *  in the card history. Reclaiming on that stale beat would kill the freshly
   *  claimed attempt on the first tick, so the newest claim or attempt start is
   *  the reclaim baseline. */
  it('does not block an active V2 runtime attempt from the card heartbeat alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wd-v2-active-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'v2 watchdog active', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const store = (svc as unknown as { store: FileEventStore }).store;
      await store.append({ chainId: chain.id, taskId: null, kind: 'chain/executing',
        payload: {}, author: 'system', at: Date.now() });
      const task = await seedV2TaskStateForDownstreamTest(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await svc.openRuntimeRound(target);
      const identity = await svc.reserveRuntimeAttempt(target, round.id);
      await svc.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
        roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
      });
      // The host still owns this active attempt even though its old card
      // heartbeat is older than the watchdog threshold.
      const live = { id: identity.sessionId, status: 'running' as const, cancel: () => {}, whenIdle: async () => {} };
      const wd = new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 },
        { get: (id: string) => id === identity.sessionId ? live : undefined });
      await wd.tick(Date.now() + 200_000);
      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)?.status).toBe('running');
      expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not reclaim a re-claimed V2 task whose last heartbeat belongs to a dead attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wd-v2-resume-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'v2 watchdog resume', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, checklistContractVersion: 1,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const task = await seedV2TaskStateForDownstreamTest(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      await svc.claimTask(task.id, 'system');
      // The heartbeat is appended after the claim because the projection only
      // accepts it while running; its timestamp still belongs to the dead attempt.
      const evStore = (svc as unknown as { store: FileEventStore }).store;
      const deadAttemptBeat = Date.now() - 8 * 60 * 60_000;
      await evStore.append({ chainId: chain.id, taskId: task.id, kind: 'task/heartbeat', payload: {}, author: 'p', at: deadAttemptBeat } as never);

      const wd = new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 3 });
      await wd.tick(Date.now() + 30_000);

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('running');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stale reclaim guard', () => {
  /** The guard must live in the domain layer: a host that still runs an older
   *  watchdog build would otherwise reclaim the attempt it just started. */
  it('refuses a system stale reclaim when the card was claimed after its last heartbeat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wd-guard-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'v2 guard', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, checklistContractVersion: 1,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const task = await seedV2TaskStateForDownstreamTest(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      await svc.claimTask(task.id, 'system');
      const evStore = (svc as unknown as { store: FileEventStore }).store;
      await evStore.append({ chainId: chain.id, taskId: task.id, kind: 'task/heartbeat', payload: {}, author: 'p', at: Date.now() - 8 * 60 * 60_000 } as never);
      // The guard reads the projected state, so the appended beat must be visible
      // before the reclaim is attempted — exactly the order the watchdog uses.
      await svc.snapshot();

      await svc.blockTask(task.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('running');
      expect(state.events.filter(event => event.taskId === task.id && event.kind === 'task/blocked')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still blocks when the newest activity is the heartbeat itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wd-guard-ok-'));
    const fixture = contractFixture();
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
      };
      const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
      const chain = await svc.createChain({
        title: 'v2 guard ok', ownerSessionId: 'owner', workspaceDir: fixture.tempDir, checklistContractVersion: 1,
        v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const task = await seedV2TaskStateForDownstreamTest(svc, {
        chainId: chain.id, title: 'P', assignee: 'p', mode: 'openspec',
      });
      await svc.claimTask(task.id, 'system');
      await svc.blockTask(task.id, 'stale-reclaim: heartbeat expired; host activity is unknown', 'system');

      const state = await svc.snapshot();
      expect(state.tasks.get(task.id)!.status).toBe('blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
