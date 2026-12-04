import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { handleOpenspecRoute } from '../../src/routes/prefix-router.js';

describe('/openspec checklist validation order', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'checklist-order-'));
    vi.stubEnv('DSH_HOME', join(root, 'dsh-home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['workspace', 'workspace-unknown'],
    ['capabilities', 'clarification-incomplete: capabilities'],
    ['tddPlan', 'clarification-incomplete: tdd-plan'],
    ['targetBranch', 'checklist-assembly-invalid'],
    ['none', 'checklist-invalid'],
  ] as const)('preserves the %s gate before generic checklist validation', async (missing, reason) => {
    const service = new KanbanService(new FileEventStore(join(root, 'events')));
    const checklist: PlanningChecklist = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: root, dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: 'Requirement source' }], prdCollection: [],
      tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
      capabilities: {
        openspec: { layout: true, validator: 'local', state: 'available' },
        skills: { installed: [], state: 'degraded' },
        presets: { registered: ['kanban-v'], state: 'available' },
        mcp: { tapd: false, semble: false, codegraph: false },
        ocr: { available: false, mode: 'degraded', state: 'degraded' },
      },
    };
    if (missing === 'capabilities') delete checklist.capabilities;
    if (missing === 'tddPlan') delete checklist.tddPlan;
    if (missing === 'targetBranch') checklist.targetBranch = 'feature/approved';

    const result = await handleOpenspecRoute('/openspec: confirm', service, DEFAULT_PREFIX_ROUTES, {
      workspaceDir: missing === 'workspace' ? null : root,
      checklist,
      checklistRef: 'projects/repo/checklists/main.md',
    }, 'main', { assembleTargetBranch: () => null });

    expect(result).toMatchObject({ approved: false, reason });
    if (missing === 'none') expect(result.guidance).toContain('checklist.clarifications must be a non-empty array');
    const state = await service.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
    expect(state.events).toEqual([]);
  });
});
