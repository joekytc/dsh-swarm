import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { buildRepoSlug } from '../../src/domain/memory.js';
import {
  canonicalChecklistSnapshot,
  checklistDigestOf,
  checklistIdentityOf,
  checklistMatchesRequest,
  extractChecklistJson,
  formatChecklistBody,
  parseChecklistIdentityAttachment,
  validatePlanningChecklist,
  type PlanningChecklist,
  type RequirementConfirmationDecision,
} from '../../src/domain/planning-checklist.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { planningBySession, registerMainSessionTools } from '../../src/tools/main-session-tools.js';
import { buildPlanningTools } from '../../src/tools/planning-tools.js';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';

const CAPABILITIES = {
  openspec: { layout: true, validator: 'local' as const, state: 'available' as const },
  skills: { installed: ['llm-wiki-skill'], state: 'available' as const },
  presets: { registered: ['kanban-v'], state: 'available' as const },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded' as const, state: 'degraded' as const },
};

function checklist(localPath: string, opts: {
  requirementName?: string | null;
  problem?: string;
  targetBranch?: string;
  clarification?: string;
  typedConfirmations?: Array<{ requirementName: string; decision?: RequirementConfirmationDecision }> | false;
  clarificationQuestion?: string;
  sourceNote?: string;
} = {}): PlanningChecklist {
  const problem = opts.problem ?? '实现需求';
  const typedConfirmations = opts.typedConfirmations === false
    ? []
    : opts.typedConfirmations ?? (opts.requirementName ? [{ requirementName: opts.requirementName }] : []);
  const clarifications = typedConfirmations.length > 0
    ? typedConfirmations.map((record, index) => ({
        q: index === 0 ? (opts.clarificationQuestion ?? '目标需求与执行前提是否确认？') : '本需求身份确认',
        a: opts.clarification ?? `用户确认${record.requirementName}`,
        requirementConfirmation: {
          version: 1 as const,
          type: 'requirement-confirmation' as const,
          decision: record.decision ?? 'confirmed' as const,
          requirementName: record.requirementName,
        },
      }))
    : [{ q: opts.clarificationQuestion ?? '目标需求与执行前提是否确认？', a: opts.clarification ?? '用户确认按需求执行' }];
  return {
    requirementName: opts.requirementName === undefined ? '优化登录' : opts.requirementName,
    spec: { problem, solution: '按清单实现', user_stories: ['用户可完成操作'], impl_decisions: [], testing: '运行测试', out_of_scope: '无关模块' },
    manifest: { repo: { localPath, dirtyFiles: [] }, files: [] },
    clarifications,
    doubts: [],
    sources: [{ type: '其他', url: '', note: opts.sourceNote ?? '用户在当前会话确认' }],
    prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
    capabilities: CAPABILITIES,
    ...(opts.targetBranch ? { targetBranch: opts.targetBranch } : {}),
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
      if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => undefined; } };
      if (key === 'kanban') return { service };
      if (key === 'wiki') return wiki;
      return undefined;
    },
  } as unknown as Context;
  registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
  return { registry, wiki };
}

function identityOf(card: ReturnType<KanbanService['snapshotSync']>['specCards'] extends Map<string, infer C> ? C : never) {
  const parsed = parseChecklistIdentityAttachment(card.attachments);
  return parsed.ok ? parsed.value : null;
}

function invalidRequirementConfirmationChecklist(localPath: string): PlanningChecklist {
  const value = checklist(localPath, { requirementName: '优化登录', targetBranch: 'release/invalid' });
  return {
    ...value,
    clarifications: [{
      ...value.clarifications[0]!,
      requirementConfirmation: { version: 77 },
    } as never],
  };
}

const savedFirstCard = { ...OPENSPEC_FIRST_CARD };
const previousDshHome = process.env.DSH_HOME;
const isolatedDshHome = mkdtempSync(join(tmpdir(), 'planning-identity-dsh-home-'));
beforeAll(() => { process.env.DSH_HOME = isolatedDshHome; });
afterAll(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(isolatedDshHome, { recursive: true, force: true });
});
afterEach(() => {
  Object.assign(OPENSPEC_FIRST_CARD, savedFirstCard);
  planningBySession.delete('session_main');
});

describe('/openspec checklist identity recovery and spec-card persistence', () => {
  it('rejects an invalid checklist during KB machine recovery without creating persisted work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-invalid-kb-'));
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    try {
      const invalid = invalidRequirementConfirmationChecklist(workspace);
      const slug = buildRepoSlug(workspace);
      const path = `projects/${slug}/checklists/invalid.md`;
      const service = new KanbanService(new FileEventStore(join(root, 'kanban')));
      const { registry } = mainCtx(service, new Map([[path, invalid]]), [path]);
      const route = registry.find(item => item.name === 'kanban_route')!;

      const result = await route.execute(
        { message: '/openspec: 优化登录 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { approved?: boolean; reason?: string };

      expect(result).toMatchObject({ approved: false, reason: 'checklist-invalid' });
      const persisted = new KanbanService(new FileEventStore(join(root, 'kanban'))).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an invalid checklist from memory without creating persisted work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-invalid-memory-'));
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    try {
      const invalid = invalidRequirementConfirmationChecklist(workspace);
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/invalid.md`;
      planningBySession.set('session_main', {
        workspaceDir: workspace, sessionId: 'session_main', checklist: invalid,
        checklistRef: ref, checklistSource: 'kb', requirementName: '优化登录',
      });
      OPENSPEC_FIRST_CARD.timeoutMs = 1;
      OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const service = new KanbanService(new FileEventStore(join(root, 'kanban')));
      const { registry } = mainCtx(service, new Map(), []);
      const route = registry.find(item => item.name === 'kanban_route')!;

      const result = await route.execute(
        { message: '/openspec: 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { approved?: boolean; reason?: string };

      expect(result).toMatchObject({ approved: false, reason: 'checklist-invalid' });
      const persisted = new KanbanService(new FileEventStore(join(root, 'kanban'))).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an invalid checklist passed directly to handleOpenspecRoute without persisted work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-invalid-direct-'));
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    try {
      const invalid = invalidRequirementConfirmationChecklist(workspace);
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/invalid.md`;
      OPENSPEC_FIRST_CARD.timeoutMs = 1;
      OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const service = new KanbanService(new FileEventStore(join(root, 'kanban')));

      const result = await handleOpenspecRoute('/openspec: 确认', service, DEFAULT_PREFIX_ROUTES, {
        workspaceDir: workspace, checklist: invalid, checklistRef: ref,
      }, 'session_main');

      expect(result).toMatchObject({ approved: false, reason: 'checklist-invalid' });
      expect(result.guidance).toContain('requirementConfirmation');
      const persisted = new KanbanService(new FileEventStore(join(root, 'kanban'))).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'wrong version', typed: { version: 77 }, path: 'version' },
    { label: 'extra field', typed: { unexpected: 'accepted' }, path: null },
  ])('rejects $label in both the tool schema and domain validator', ({ typed, path }) => {
    const tool = buildPlanningTools({
      service: new KanbanService(new FileEventStore(join(tmpdir(), 'planning-schema-extra-'))),
      wiki: { write: vi.fn(), read: vi.fn() } as never,
      getCaller: () => ({ actor: 'human' }),
      tempDir: () => join(tmpdir(), 'planning-schema-extra-temp'),
      prefixRoutes: DEFAULT_PREFIX_ROUTES,
    } as never).find(item => item.name === 'planning_checklist_save')! as unknown as {
      parameters: Parameters<typeof validateJsonSchemaValue>[0];
    };
    const base = checklist('/tmp/repo', { requirementName: '优化登录' });
    const invalid = {
      ...base,
      clarifications: [{
        ...base.clarifications[0]!,
        requirementConfirmation: path === 'version'
          ? typed
          : { ...base.clarifications[0]!.requirementConfirmation!, ...typed },
      }],
    };
    const schemaErrors = validateJsonSchemaValue(tool.parameters, { checklist: invalid }, '').join('; ');
    const domainErrors = validatePlanningChecklist(invalid).join('; ');
    expect(schemaErrors).toContain('oneOf');
    expect(domainErrors).toContain('requirementConfirmation');
    if (path !== null) expect(domainErrors).toContain('requirementConfirmation');
  });

  it('rejects duplicate and malformed persisted identity attachments on FileEventStore readback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-readback-'));
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const value = checklist(workspace, { requirementName: '优化登录', targetBranch: 'release/readback' });
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/readback.md`;
      const service = new KanbanService(new FileEventStore(join(root, 'kanban')));
      const chain = await service.createChain({ title: 'readback', ownerSessionId: 'session_main' }, 'human');
      const card = await service.createSpecCard(chain.id, value.spec, 'human', value.targetBranch, value.tddPlan);
      const identity = checklistIdentityOf(ref, value)!;
      const attachment = { name: 'checklist-identity', kind: 'other' as const, ref: JSON.stringify(identity) };
      await service.addSpecCardAttachment(card.id, attachment, 'v');
      await service.addSpecCardAttachment(card.id, attachment, 'v');
      await service.approveSpecCard(card.id, 'human');

      const replayed = new KanbanService(new FileEventStore(join(root, 'kanban'))).snapshotSync().specCards.get(card.id)!;
      expect(parseChecklistIdentityAttachment(replayed.attachments))
        .toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining('exactly one')]) });

      const malformedDir = join(root, 'malformed-kanban');
      const malformedService = new KanbanService(new FileEventStore(malformedDir));
      const malformedChain = await malformedService.createChain({ title: 'malformed', ownerSessionId: 'session_main' }, 'human');
      const malformedCard = await malformedService.createSpecCard(malformedChain.id, value.spec, 'human', value.targetBranch, value.tddPlan);
      await malformedService.addSpecCardAttachment(malformedCard.id, { ...attachment, ref: '{broken' }, 'v');
      const replayedMalformed = new KanbanService(new FileEventStore(malformedDir)).snapshotSync().specCards.get(malformedCard.id)!;
      expect(parseChecklistIdentityAttachment(replayedMalformed.attachments))
        .toMatchObject({ ok: false, errors: expect.arrayContaining([expect.stringContaining('valid JSON')]) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects the repository and requirement identity match instead of the first parseable checklist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-select-'));
    const dataDir = join(root, 'kanban');
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const slug = buildRepoSlug(workspace);
      const wrongPath = `projects/${slug}/checklists/wrong.md`;
      const rightPath = `projects/${slug}/checklists/right.md`;
      const wrong = checklist(workspace, { requirementName: '修复支付', targetBranch: 'release/wrong', clarification: '用户确认修复支付' });
      const right = checklist(workspace, { requirementName: '优化登录', targetBranch: 'release/1.0', clarification: '用户确认优化登录' });
      const service = new KanbanService(new FileEventStore(dataDir));
      const { registry, wiki } = mainCtx(service, new Map([[wrongPath, wrong], [rightPath, right]]), [wrongPath, rightPath]);
      const route = registry.find(item => item.name === 'kanban_route')!;

      const result = await route.execute(
        { message: '/openspec: 优化登录 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { kind: string; approved?: boolean; chainId?: string; specCardId?: string };

      expect(wiki.read).toHaveBeenCalledWith(wrongPath);
      expect(wiki.read).toHaveBeenCalledWith(rightPath);
      expect(result).toMatchObject({ kind: 'openspec', approved: true });
      const persisted = new KanbanService(new FileEventStore(dataDir)).snapshotSync();
      const card = persisted.specCards.get(result.specCardId!)!;
      expect(card.targetBranch).toBe('release/1.0');
      expect(identityOf(card)).toEqual({
        version: 1,
        kind: 'checklist-identity',
        ref: rightPath,
        digest: checklistDigestOf(right),
        repoSlug: slug,
        requirementName: '优化登录',
      });
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects the same-repo same-name checklist whose typed confirmation matches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-confirmed-'));
    const dataDir = join(root, 'kanban');
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const slug = buildRepoSlug(workspace);
      const currentPath = `projects/${slug}/checklists/current.md`;
      const stalePath = `projects/${slug}/checklists/stale.md`;
      const current = checklist(workspace, {
        requirementName: '优化登录', targetBranch: 'release/current',
        typedConfirmations: [{ requirementName: '优化登录' }],
      });
      const stale = checklist(workspace, {
        requirementName: '优化登录', targetBranch: 'release/stale',
        typedConfirmations: [{ requirementName: '修复支付' }],
      });
      const service = new KanbanService(new FileEventStore(dataDir));
      const { registry } = mainCtx(service, new Map([[currentPath, current], [stalePath, stale]]), [stalePath, currentPath]);
      const route = registry.find(item => item.name === 'kanban_route')!;
      const result = await route.execute(
        { message: '/openspec: 优化登录 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { approved?: boolean; chainId?: string; specCardId?: string; reason?: string };

      expect(result).toMatchObject({ kind: 'openspec', approved: true });
      const card = new KanbanService(new FileEventStore(dataDir)).snapshotSync().specCards.get(result.specCardId!)!;
      expect(card.targetBranch).toBe('release/current');
      expect(identityOf(card)).toMatchObject({ ref: currentPath, requirementName: '优化登录' });
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on conflicting typed confirmation records for the same exact requirement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-conflict-'));
    const dataDir = join(root, 'kanban');
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    try {
      const slug = buildRepoSlug(workspace);
      const conflictPath = `projects/${slug}/checklists/conflict.md`;
      const otherPath = `projects/${slug}/checklists/payment.md`;
      const conflict = checklist(workspace, {
        requirementName: '优化登录', targetBranch: 'release/conflict',
        typedConfirmations: [
          { requirementName: '优化登录', decision: 'confirmed' },
          { requirementName: '优化登录', decision: 'rejected' },
        ],
      });
      const other = checklist(workspace, {
        requirementName: '优化登录', targetBranch: 'release/payment',
        typedConfirmations: [{ requirementName: '修复支付' }],
      });
      const service = new KanbanService(new FileEventStore(dataDir));
      const { registry } = mainCtx(service, new Map([[conflictPath, conflict], [otherPath, other]]), [conflictPath, otherPath]);
      const route = registry.find(item => item.name === 'kanban_route')!;
      const result = await route.execute(
        { message: '/openspec: 优化登录 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { approved?: boolean; reason?: string; specCardId?: string };

      expect(result).toMatchObject({ approved: false, reason: 'checklist-confirmation-conflict' });
      expect(result.specCardId).toBeUndefined();
      expect(new KanbanService(new FileEventStore(dataDir)).snapshotSync().events).toHaveLength(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an ambiguous recovery and returns selection candidates without creating persisted work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-ambiguous-'));
    const dataDir = join(root, 'kanban');
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const slug = buildRepoSlug(workspace);
      const firstPath = `projects/${slug}/checklists/first.md`;
      const secondPath = `projects/${slug}/checklists/second.md`;
      const first = checklist(workspace, { targetBranch: 'release/first', problem: '第一版' });
      const second = checklist(workspace, { targetBranch: 'release/second', problem: '第二版' });
      const service = new KanbanService(new FileEventStore(dataDir));
      const { registry } = mainCtx(service, new Map([[firstPath, first], [secondPath, second]]), [firstPath, secondPath]);
      const route = registry.find(item => item.name === 'kanban_route')!;

      const result = await route.execute(
        { message: '/openspec: 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { kind: string; approved?: boolean; reason?: string; checklistCandidates?: string[]; guidance?: string };

      expect(result).toMatchObject({ kind: 'openspec', approved: false, reason: 'checklist-ambiguous' });
      expect(result.checklistCandidates).toEqual(expect.arrayContaining([firstPath, secondPath]));
      expect(result.guidance).toMatch(/选择|选择指定清单|术语/);
      const persisted = new KanbanService(new FileEventStore(dataDir)).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists the selected checklist identity and digest on a legacy spec card', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'planning-identity-persist-'));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-identity-workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const value = checklist(workspace, { requirementName: '优化登录', targetBranch: 'release/1.0' });
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/login.md`;
      const service = new KanbanService(new FileEventStore(dataDir));
      const result = await handleOpenspecRoute('/openspec: 确认', service, DEFAULT_PREFIX_ROUTES, {
        workspaceDir: workspace, checklist: value, checklistRef: ref,
      }, 'session_main');
      expect(result.chainId).toEqual(expect.any(String));
      expect(result.specCardId).toEqual(expect.any(String));
      const card = new KanbanService(new FileEventStore(dataDir)).snapshotSync().specCards.get(result.specCardId!)!;
      expect(identityOf(card)).toEqual({
        version: 1,
        kind: 'checklist-identity',
        ref,
        digest: checklistDigestOf(value),
        repoSlug: buildRepoSlug(workspace),
        requirementName: '优化登录',
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('fails closed before persistence when checklist declares a branch but spec-card assembly loses it', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'planning-identity-null-'));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-identity-null-workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const value = checklist(workspace, { targetBranch: 'release/1.0' });
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/login.md`;
      const service = new KanbanService(new FileEventStore(dataDir));
      const result = await handleOpenspecRoute('/openspec: 确认', service, DEFAULT_PREFIX_ROUTES, {
        workspaceDir: workspace, checklist: value, checklistRef: ref,
      }, 'session_main', { assembleTargetBranch: () => null });
      expect(result).toMatchObject({ approved: false, reason: 'checklist-assembly-invalid' });
      expect(result.guidance).toContain('targetBranch assembly lost');
      expect(result.guidance).toContain(ref);
      expect(result.guidance).toMatch(/清单 digest: [0-9a-f]{64}/);
      const persisted = new KanbanService(new FileEventStore(dataDir)).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('fails closed before persistence when assembled branch differs from the checklist branch', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'planning-identity-mismatch-'));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-identity-mismatch-workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const value = checklist(workspace, { targetBranch: 'release/1.0' });
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/login.md`;
      const service = new KanbanService(new FileEventStore(dataDir));
      const result = await handleOpenspecRoute('/openspec: 确认', service, DEFAULT_PREFIX_ROUTES, {
        workspaceDir: workspace, checklist: value, checklistRef: ref,
      }, 'session_main', { assembleTargetBranch: () => 'release/other' });
      expect(result).toMatchObject({ approved: false, reason: 'checklist-assembly-invalid' });
      expect(result.guidance).toContain('release/1.0');
      expect(result.guidance).toContain('release/other');
      const persisted = new KanbanService(new FileEventStore(dataDir)).snapshotSync();
      expect(persisted.chains.size).toBe(0);
      expect(persisted.specCards.size).toBe(0);
      expect(persisted.events).toHaveLength(0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps an explicitly undeclared branch legal and persists null with checklist identity', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'planning-identity-undeclared-'));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'planning-identity-undeclared-workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const value = checklist(workspace, { requirementName: null });
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/undeclared.md`;
      const service = new KanbanService(new FileEventStore(dataDir));
      const result = await handleOpenspecRoute('/openspec: 确认', service, DEFAULT_PREFIX_ROUTES, {
        workspaceDir: workspace, checklist: value, checklistRef: ref,
      }, 'session_main');
      expect(result.chainId).toEqual(expect.any(String));
      expect(result.specCardId).toEqual(expect.any(String));
      const card = new KanbanService(new FileEventStore(dataDir)).snapshotSync().specCards.get(result.specCardId!)!;
      expect(card.targetBranch).toBeNull();
      expect(identityOf(card)).toMatchObject({ ref, requirementName: null });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps null requirementName legal when the current confirmation identifies exactly one checklist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-null-name-'));
    const dataDir = join(root, 'kanban');
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    OPENSPEC_FIRST_CARD.timeoutMs = 1;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const slug = buildRepoSlug(workspace);
      const loginPath = `projects/${slug}/checklists/login.md`;
      const paymentPath = `projects/${slug}/checklists/payment.md`;
      const login = checklist(workspace, {
        requirementName: null, targetBranch: 'release/login',
        typedConfirmations: [{ requirementName: '优化登录' }],
      });
      const payment = checklist(workspace, {
        requirementName: null, targetBranch: 'release/payment',
        typedConfirmations: [{ requirementName: '修复支付' }],
      });
      const service = new KanbanService(new FileEventStore(dataDir));
      const { registry } = mainCtx(service, new Map([[loginPath, login], [paymentPath, payment]]), [loginPath, paymentPath]);
      const route = registry.find(item => item.name === 'kanban_route')!;
      const result = await route.execute(
        { message: '/openspec: 优化登录 确认' },
        { agent: { session: { header: { id: workspace, origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd: workspace } } } },
      ) as { chainId?: string; specCardId?: string };
      const card = new KanbanService(new FileEventStore(dataDir)).snapshotSync().specCards.get(result.specCardId!)!;
      expect(card.targetBranch).toBe('release/login');
      expect(identityOf(card)).toMatchObject({ ref: loginPath, requirementName: null });
    } finally {
      planningBySession.delete('session_main');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not use substring identity or unrelated clarification text as confirmation', () => {
    const shortName = checklist('/tmp/repo', {
      requirementName: '登录',
      typedConfirmations: [{ requirementName: '登录' }],
    });
    expect(checklistMatchesRequest(shortName, '优化登录')).toEqual({ kind: 'no-match' });

    const unrelatedQuestion = checklist('/tmp/repo', {
      requirementName: null,
      clarificationQuestion: '登录页使用什么颜色?',
      clarification: '蓝色',
      typedConfirmations: false,
    });
    expect(checklistMatchesRequest(unrelatedQuestion, '登录')).toEqual({ kind: 'no-match' });

    const sourceOnly = checklist('/tmp/repo', {
      requirementName: null,
      sourceNote: '在优化登录任务中确认',
      typedConfirmations: false,
    });
    expect(checklistMatchesRequest(sourceOnly, '优化登录')).toEqual({ kind: 'no-match' });
  });

  it('requires a typed confirmation even when the normalized requirementName is exact', () => {
    expect(checklistMatchesRequest(checklist('/tmp/repo', {
      requirementName: '优化登录', typedConfirmations: false,
    }), '优化登录')).toEqual({ kind: 'no-match' });
    expect(checklistMatchesRequest(checklist('/tmp/repo', {
      requirementName: '优化登录', typedConfirmations: [{ requirementName: '优化登录 确认' }],
    }), '优化登录')).toEqual({ kind: 'no-match' });
  });

  it('persists exactly one typed identity attachment through FileEventStore replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planning-identity-replay-'));
    const workspace = realpathSync(mkdtempSync(join(dir, 'workspace-')));
    try {
      const ref = `projects/${buildRepoSlug(workspace)}/checklists/replay.md`;
      const value = checklist(workspace, { requirementName: '优化登录' });
      const identity = checklistIdentityOf(ref, value)!;
      const service = new KanbanService(new FileEventStore(dir));
      const chain = await service.createChain({ title: 'identity replay', ownerSessionId: 'session_main' }, 'human');
      const card = await service.createSpecCard(chain.id, value.spec, 'human');
      await service.addSpecCardAttachment(card.id, {
        name: 'checklist-identity', kind: 'other', ref: JSON.stringify(identity),
      }, 'v');

      const replayedCard = new KanbanService(new FileEventStore(dir)).snapshotSync().specCards.get(card.id)!;
      expect(replayedCard.attachments.filter(item => item.name === 'checklist-identity')).toHaveLength(1);
      expect(parseChecklistIdentityAttachment(replayedCard.attachments)).toEqual({ ok: true, value: identity });

      await service.addSpecCardAttachment(card.id, {
        name: 'checklist-identity', kind: 'other', ref: JSON.stringify(identity),
      }, 'v');
      const duplicate = new KanbanService(new FileEventStore(dir)).snapshotSync().specCards.get(card.id)!;
      expect(parseChecklistIdentityAttachment(duplicate.attachments)).toMatchObject({
        ok: false, errors: expect.arrayContaining([expect.stringContaining('exactly one')]),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed, unversioned, and incomplete identity attachments', () => {
    const workspace = '/tmp/repo';
    const ref = `projects/${buildRepoSlug(workspace)}/checklists/bad.md`;
    const value = checklist(workspace, { requirementName: '优化登录' });
    const identity = checklistIdentityOf(ref, value)!;
    const base = { name: 'checklist-identity', kind: 'other' as const };

    expect(parseChecklistIdentityAttachment([{ ...base, ref: '{broken' }])).toMatchObject({ ok: false });
    expect(parseChecklistIdentityAttachment([{ ...base, ref: JSON.stringify({ ...identity, version: 2 }) }])).toMatchObject({ ok: false });
    expect(parseChecklistIdentityAttachment([{ ...base, ref: JSON.stringify({ ...identity, repoSlug: 'other' }) }])).toMatchObject({ ok: false });
    const { digest: _digest, ...withoutDigest } = identity;
    expect(parseChecklistIdentityAttachment([{ ...base, ref: JSON.stringify(withoutDigest) }])).toMatchObject({ ok: false });
  });

  it('preserves the canonical checklist identity digest across page format and readback', () => {
    const workspace = '/tmp/repo';
    const ref = `projects/${buildRepoSlug(workspace)}/checklists/roundtrip.md`;
    const value = checklist(workspace, {
      requirementName: '优化登录', targetBranch: 'release/1.0',
    });
    delete value.risks;
    delete value.placeholders;
    delete value.greenfield;
    delete value.hardMcpDependencies;
    const before = checklistIdentityOf(ref, value);
    const restored = extractChecklistJson(formatChecklistBody(value))!;
    const after = checklistIdentityOf(ref, restored);

    expect(after?.digest).toBe(before?.digest);
    expect(after?.digest).toBe(checklistDigestOf(value));
  });

  it('preserves the identity digest through the production planning save readback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'planning-identity-save-'));
    const workspace = realpathSync(mkdtempSync(join(root, 'workspace-')));
    const pageBodies = new Map<string, string>();
    let saved: PlanningChecklist | undefined;
    try {
      const tools = buildPlanningTools({
        service: new KanbanService(new FileEventStore(join(root, 'kanban'))),
        wiki: {
          write: vi.fn(async (path: string, body: string) => { pageBodies.set(path, body); return { path }; }),
          read: vi.fn(async (path: string) => { if (!pageBodies.has(path)) throw Object.assign(new Error('page not found'), { code: 'kb-rejected', status: 404 }); return { path, rawMd: pageBodies.get(path)! }; }),
        } as never,
        getCaller: () => ({ actor: 'human' }),
        tempDir: () => join(root, 'temp'),
        prefixRoutes: DEFAULT_PREFIX_ROUTES,
        resolveWorkspaceDir: () => workspace,
        probe: { probe: async () => ({
          workspaceDir: workspace, hasNodeToolchain: true,
          openspec: { cli: { present: false }, layout: true },
          installedSkills: ['llm-wiki-skill'], registeredPresets: ['kanban-v'],
          mcpServers: ['tapd'], requiredPresets: [], hardMcpDependencies: [], ocr: { cliPresent: true },
        }) },
        tddPlanPreflight: async () => ({ ok: true, baseline: null }),
        runtimeCapabilities: async () => ({
          mcpServers: ['tapd'], registeredPresets: ['kanban-v'], failedPresets: [],
        }),
        onChecklistSaved: value => { saved = value.checklist; },
      });
      const save = tools.find(tool => tool.name === 'planning_checklist_save') as unknown as {
        execute(args: unknown, exec?: unknown): Promise<{ ref?: string }>;
      };
      const value = checklist(workspace, { requirementName: '优化登录', targetBranch: 'release/1.0' });
      const result = await save.execute({ checklist: value }, {
        agent: { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } } },
      });
      const restored = extractChecklistJson(pageBodies.get(result.ref!)!)!;
      const ref = result.ref!;
      expect(saved).toBeDefined();
      expect(checklistIdentityOf(ref, restored)?.digest).toBe(checklistIdentityOf(ref, saved!)?.digest);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
