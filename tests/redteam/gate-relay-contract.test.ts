import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildContext } from '../../src/dispatcher/task-context.js';

const roles = ['p', 'd', 'w', 'dt', 'pt'] as const;
const modes = { p: 'openspec', d: 'execute', w: 'kb', dt: 'review-impl', pt: 'review-plan' } as const;

describe('versioned gate and error routing contract', () => {
  it.each(roles)('%s receives actionable legacy error routes instead of blanket human escalation', async (role) => {
    const dir = mkdtempSync(join(tmpdir(), `gate-route-${role}-`));
    try {
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: role, ownerSessionId: 's', workspaceDir: '/repo' }, 'human');
      const task = await service.createTask({ chainId: chain.id, title: role, assignee: role, mode: modes[role] }, 'v');
      const context = buildContext({ mode: 'remote', getEffective: () => ({ reviewEngine: { mode: 'delegate' } }) } as never,
        task, await service.snapshot(), false);
      expect(context).toContain('executionContractMode=legacy');
      expect(context).toContain('按系统反馈');
      expect(context).toContain('不绕过 ToolGuard');
      expect(context).not.toContain('门禁拒绝或本任务阻塞时');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
