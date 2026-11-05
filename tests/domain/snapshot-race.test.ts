import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';

describe('snapshot and concurrent batch', () => {
  it('does not roll back the cache when an earlier read resolves after a batch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snapshot-race-'));
    try {
      const store = new FileEventStore(dir);
      const service = new KanbanService(store);
      const chain = await service.createChain({ title: 'race', ownerSessionId: 's' }, 'human');

      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const readAll = store.readAll.bind(store);
      const spy = vi.spyOn(store, 'readAll').mockImplementationOnce(async () => {
        const captured = await readAll();
        await barrier;
        return captured;
      });
      const oldSnapshot = service.snapshot();
      try {
        const task = await service.createTask({ chainId: chain.id, title: 'new task', assignee: 'd', mode: 'execute' }, 'v');
        expect(store.readAllSync().some((event) => event.taskId === task.id)).toBe(true);
        expect((await service.listTasks()).map((entry) => entry.id)).toContain(task.id);
        release();
        await oldSnapshot;
        expect((await service.listTasks()).map((entry) => entry.id)).toContain(task.id);
      } finally {
        release();
        await oldSnapshot;
        spy.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
