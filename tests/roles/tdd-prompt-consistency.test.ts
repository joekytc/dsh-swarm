import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildContext } from '../../src/dispatcher/task-context.js';

describe('D prompt exit-code accounting', () => {
  it('keeps legacy nonzero process facts in the runtime body while the stable kernel stays version neutral', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tdd-prompt-legacy-'));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'D', ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const context = buildContext({ mode: 'remote', getEffective: () => ({}) } as never,
        task, await service.snapshot(), false);
      expect(context).toContain('executionContractMode=legacy');
      expect(context).toContain('126/127');
      expect(context).toContain('任何非零退出码');
      expect(context).not.toContain('本链任务项 ≥3');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
