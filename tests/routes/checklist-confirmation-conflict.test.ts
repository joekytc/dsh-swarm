import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildRepoSlug } from '../../src/domain/memory.js';
import {
  formatChecklistBody,
  type PlanningChecklist,
  type RequirementConfirmationDecision,
} from '../../src/domain/planning-checklist.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { planningBySession, registerMainSessionTools } from '../../src/tools/main-session-tools.js';

const CAPABILITIES = {
  openspec: { layout: true, validator: 'local' as const, state: 'available' as const },
  skills: { installed: ['llm-wiki-skill'], state: 'available' as const },
  presets: { registered: ['kanban-v'], state: 'available' as const },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded' as const, state: 'degraded' as const },
};

function conflictingChecklist(localPath: string, requirementName: string): PlanningChecklist {
  const typed = (decision: RequirementConfirmationDecision) => ({
    version: 1 as const,
    type: 'requirement-confirmation' as const,
    decision,
    requirementName,
  });
  return {
    requirementName,
    spec: {
      problem: '实现需求',
      solution: '按清单实现',
      user_stories: ['用户可完成操作'],
      impl_decisions: [],
      testing: '运行测试',
      out_of_scope: '无关模块',
    },
    manifest: { repo: { localPath, dirtyFiles: [] }, files: [] },
    clarifications: [
      { q: '目标需求与执行前提是否确认？', a: `用户确认${requirementName}`, requirementConfirmation: typed('confirmed') },
      { q: '本需求身份确认', a: `用户否决${requirementName}`, requirementConfirmation: typed('rejected') },
    ],
    doubts: [],
    sources: [{ type: '其他', url: '', note: '用户在当前会话确认' }],
    prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
    capabilities: CAPABILITIES,
    targetBranch: 'release/conflict',
  };
}

function mainCtx(service: KanbanService, pages: Map<string, PlanningChecklist>, searchPaths: string[]) {
  const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
  const wiki = {
    search: vi.fn(async (query: string) => query === '【需求】'
      ? searchPaths.map((path, index) => ({ path, title: '【需求】', score: 10 - index, mtime: index }))
      : []),
    read: vi.fn(async (path: string) => {
      const page = pages.get(path);
      if (!page) throw new Error('missing page ' + path);
      return { path, rawMd: formatChecklistBody(page) };
    }),
    write: vi.fn(async (path: string) => ({ path })),
  };
  const ctx = {
    get(key: string) {
      if (key === 'tools') {
        return { register(def: { name?: string }): () => void { registry.push(def as never); return () => undefined; } };
      }
      if (key === 'kanban') return { service };
      if (key === 'wiki') return wiki;
      return undefined;
    },
  } as unknown as Context;
  registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
  return { registry, wiki };
}

describe('/openspec requirement confirmation conflict gate', () => {
  let root: string;
  const savedFirstCard = { ...OPENSPEC_FIRST_CARD };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'checklist-conflict-'));
    vi.stubEnv('DSH_HOME', join(root, 'dsh-home'));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
  });

  afterEach(() => {
    Object.assign(OPENSPEC_FIRST_CARD, savedFirstCard);
    planningBySession.delete('session_main');
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['direct', 'memory', 'kb'] as const)(
    'rejects a confirmed+rejected identity through the %s entry without persisting work',
    async (entry) => {
      const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
      const dataDir = join(root, 'kanban');
      const checklist = conflictingChecklist(workspace, '优化登录');
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/conflict.md`;
      const service = new KanbanService(new FileEventStore(dataDir));

      let result: { approved?: boolean; reason?: string; specCardId?: string };
      if (entry === 'direct') {
        result = await handleOpenspecRoute(
          '/openspec: 优化登录 确认',
          service,
          DEFAULT_PREFIX_ROUTES,
          { workspaceDir: workspace, checklist, checklistRef: ref },
          'session_main',
        );
      } else {
        if (entry === 'memory') {
          planningBySession.set('session_main', {
            workspaceDir: workspace,
            sessionId: 'session_main',
            checklist,
            checklistRef: ref,
            checklistSource: 'kb',
            requirementName: '优化登录',
          });
        }
        const { registry } = mainCtx(service, new Map([[ref, checklist]]), [ref]);
        result = await registry.find(item => item.name === 'kanban_route')!.execute(
          { message: '/openspec: 优化登录 确认' },
          { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
        ) as { approved?: boolean; reason?: string; specCardId?: string };
      }

      expect(result).toMatchObject({ approved: false, reason: 'checklist-confirmation-conflict' });
      expect(result.specCardId).toBeUndefined();
      // 每个入口都必须做到「零持久化」：不只断言 rejected。
      const persisted = new KanbanService(new FileEventStore(dataDir)).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.tasks.size).toBe(0);
      expect(persisted.events).toEqual([]);
    },
  );

  it('keeps a checklist with confirmations for different requirements legal', async () => {
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    const dataDir = join(root, 'kanban');
    const checklist = conflictingChecklist(workspace, '优化登录');
    // 第二条记录改为另一个需求 → 不构成同一身份冲突。
    checklist.clarifications = [
      checklist.clarifications[0]!,
      {
        q: '另一个需求的身份确认',
        a: '用户否决修复支付',
        requirementConfirmation: {
          version: 1,
          type: 'requirement-confirmation',
          decision: 'rejected',
          requirementName: '修复支付',
        },
      },
    ];
    const ref = `projects/${buildRepoSlug(workspace)}/checklists/mixed.md`;
    const service = new KanbanService(new FileEventStore(dataDir));

    const result = await handleOpenspecRoute(
      '/openspec: 优化登录 确认',
      service,
      DEFAULT_PREFIX_ROUTES,
      { workspaceDir: workspace, checklist, checklistRef: ref },
      'session_main',
    );

    expect(result.approved).not.toBe(false);
    expect(result.specCardId).toEqual(expect.any(String));
    expect(result.chainId).toEqual(expect.any(String));
  });
});
