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

async function runningTask() {
  const dir = mkdtempSync(join(tmpdir(), 'wd-'));
  const svc = new KanbanService(new FileEventStore(dir));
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
      expect(state.tasks.get(t.id)!.status).toBe('failed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  /** Legacy chains are frozen: a stale legacy card becomes `failed` once and is
   *  never re-dispatched or circuit-broken, because the dispatcher no longer
   *  starts work on non-V2 chains. */
  it('does not re-dispatch or circuit-break a stale legacy card', async () => {
    const { svc, dir, t } = await runningTask();
    try {
      const wd = new Watchdog(svc, { staleTimeoutSeconds: 60, maxRetries: 2 });
      const dispatcher = makeDispatcher(svc, dir, wd, 2);
      await wd.tick(Date.now() + 200_000);
      let state = await svc.snapshot();
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      expect(state.tasks.get(t.id)!.attempts).toBe(1);

      await dispatcher.tick();
      await wd.tick(Date.now() + 400_000);
      await dispatcher.tick();
      state = await svc.snapshot();
      // Frozen history: no re-dispatch, no gave_up block.
      expect(state.tasks.get(t.id)!.status).toBe('failed');
      expect(state.events.filter((e) => e.taskId === t.id && e.kind === 'task/blocked')).toEqual([]);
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
        title: 'v2 watchdog', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
        executionContractVersion: 2, checklistContractVersion: 1,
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
});
