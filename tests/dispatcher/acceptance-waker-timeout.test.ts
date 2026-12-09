import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Dispatcher } from '../../src/dispatcher/dispatcher.js';
import { EventWaker } from '../../src/dispatcher/event-waker.js';
import { Watchdog } from '../../src/dispatcher/watchdog.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { seedControlledV2Chain } from '../helpers/v2-admission-fixture.js';

describe('acceptance wake after dispatcher timeout', () => {
  it.each(['acceptance/passed', 'acceptance/failed'] as const)('recovers unconfirmed %s after restart', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'acceptance-restart-'));
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = () => {};
    const wakeStarted = new Promise<void>(resolve => { started = resolve; });
    try {
      const store = new FileEventStore(dir);
      const chain = await seedControlledV2Chain(store, { id: 'chain-a', title: 'acceptance', ownerSessionId: 'owner', workspaceDir: dir });
      const service = new KanbanService(store);
      const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const oldWakes: string[] = [];
      const oldWaker = new EventWaker(undefined, {} as never);
      oldWaker.setWakeImpl(async id => { oldWakes.push(id); started(); await gate; });
      const stateFile = join(dir, 'state.json');
      const logFile = join(dir, 'dispatcher.log');
      const dispatcher = new Dispatcher({ kanban: service, waker: oldWaker, watchdog: new Watchdog(service, { staleTimeoutSeconds: 60, maxRetries: 3 }), runner: { runTask: async () => {} }, maxRetries: 3, stateFile, logFile });
      vi.useFakeTimers();
      const firstTick = dispatcher.tick();
      await wakeStarted;
      await vi.advanceTimersByTimeAsync(60_000);
      await firstTick;
      expect(readFileSync(logFile, 'utf8')).toContain('timeout: wakeV');
      const at = Date.now();
      const common = { chainId: chain.id, taskId: null, at };
      const candidate = { chainId: chain.id, round: 1, candidateDigest: 'digest', finalDTaskId: 'd', dtReviewTaskId: 'dt', contractRefs: [], scenarios: [] };
      await store.append({ ...common, kind: 'acceptance/requested', author: 'system', payload: { candidate } });
      const payload = kind === 'acceptance/passed'
        ? { acceptance: { chainId: chain.id, round: 1, candidateDigest: 'digest', results: [], acceptedBy: 'human', acceptedAt: at } }
        : { batch: { chainId: chain.id, round: 1, candidateDigest: 'digest', batchId: 'batch', issues: [], reworkTaskId: 'd2', reReviewTaskId: 'dt2', submittedBy: 'human', submittedAt: at } };
      const result = await store.append({ ...common, kind, author: 'human', payload });
      const acceptanceTick = dispatcher.tick();
      await vi.advanceTimersByTimeAsync(60_000);
      await acceptanceTick;
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq).toBeLessThan(result.seq);
      expect(oldWakes).toEqual([chain.id]);

      const restartedService = new KanbanService(new FileEventStore(dir));
      expect((await restartedService.snapshot()).events.some(event => event.seq === result.seq && event.kind === kind)).toBe(true);
      const restartedWakes: string[] = [];
      const restartedWaker = new EventWaker(undefined, {} as never);
      restartedWaker.setWakeImpl(async id => { restartedWakes.push(id); });
      const restarted = new Dispatcher({ kanban: restartedService, waker: restartedWaker, watchdog: new Watchdog(restartedService, { staleTimeoutSeconds: 60, maxRetries: 3 }), runner: { runTask: async () => {} }, maxRetries: 3, stateFile, logFile });
      await restarted.tick();
      expect(restartedWakes).toEqual([chain.id]);
    } finally {
      release();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['acceptance/passed', 'acceptance/failed'] as const)('replays %s after the old wake finishes', async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'acceptance-waker-'));
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = () => {};
    const wakeStarted = new Promise<void>(resolve => { started = resolve; });
    try {
      const store = new FileEventStore(dir);
      const chain = await seedControlledV2Chain(store, { id: 'chain-a', title: 'acceptance', ownerSessionId: 'owner', workspaceDir: dir });
      const service = new KanbanService(store);
      const card = await service.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await service.approveSpecCard(card.id, 'human');
      const wakes: string[] = [];
      const waker = new EventWaker({}, {} as never);
      waker.setWakeImpl(async id => {
        wakes.push(id);
        if (wakes.length === 1) { started(); await gate; }
      });
      const stateFile = join(dir, 'state.json');
      const logFile = join(dir, 'dispatcher.log');
      const dispatcher = new Dispatcher({ kanban: service, waker, watchdog: new Watchdog(service, { staleTimeoutSeconds: 60, maxRetries: 3 }), runner: { runTask: async () => {} }, maxRetries: 3, stateFile, logFile });
      vi.useFakeTimers();
      const firstTick = dispatcher.tick();
      await wakeStarted;
      await vi.advanceTimersByTimeAsync(60_000);
      await firstTick;
      expect(readFileSync(logFile, 'utf8')).toContain('timeout: wakeV');
      const at = Date.now();
      const common = { chainId: chain.id, taskId: null, at };
      const candidate = { chainId: chain.id, round: 1, candidateDigest: 'digest', finalDTaskId: 'd', dtReviewTaskId: 'dt', contractRefs: [], scenarios: [] };
      await store.append({ ...common, kind: 'acceptance/requested', author: 'system', payload: { candidate } });
      const payload = kind === 'acceptance/passed'
        ? { acceptance: { chainId: chain.id, round: 1, candidateDigest: 'digest', results: [], acceptedBy: 'human', acceptedAt: at } }
        : { batch: { chainId: chain.id, round: 1, candidateDigest: 'digest', batchId: 'batch', issues: [], reworkTaskId: 'd2', reReviewTaskId: 'dt2', submittedBy: 'human', submittedAt: at } };
      const result = await store.append({ ...common, kind, author: 'human', payload });
      const acceptanceTick = dispatcher.tick();
      await vi.advanceTimersByTimeAsync(60_000);
      await acceptanceTick;
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).lastSeq).toBeLessThan(result.seq);
      expect(wakes).toEqual([chain.id]);
      release();
      await vi.waitFor(() => expect(wakes).toEqual([chain.id, chain.id]));
    } finally {
      release();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
