import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import { registerMainSessionTools } from '../../src/tools/main-session-tools.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { WikiError } from '../../src/wiki/wiki-vault-client.js';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const baseChecklist = {
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '目的?', a: 'A' }], doubts: [],
  sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
  tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
};

function mainExecution(cwd: string) {
  const services: Record<string, unknown> = {
    tools: { schemas: () => [] },
    agentPresets: { list: async () => ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm'].map((id) => ({ id })) },
  };
  return { agent: { ctx: { get: (name: string) => services[name] }, session: { header: { id: 'planning-route-main', origin: 'user', delegationDepth: 0, agentPreset: 'swarm', cwd } } } };
}

function initializePlanningRepository(workspaceDir: string) {
  execFileSync('git', ['init', '--initial-branch=feature/login', workspaceDir], { stdio: 'pipe', timeout: 5000 });
}

function planningRuntime(dir: string) {
  const svc = new KanbanService(new FileEventStore(dir), undefined, new PlanningScanJournal(join(dir, 'planning')), undefined, () => 'acceptance');
  mkdirSync(join(dir, 'artifacts'));
  const artifactStore = new FileContractArtifactStore(join(dir, 'artifacts'));
  const pages = new Map<string, string>();
  const wiki = { search: async () => [], write: async (path: string, body: string) => { pages.set(path, body); return { path }; },
    read: async (path: string) => { if (!pages.has(path)) throw new WikiError('kb-rejected', 404); return { path, rawMd: pages.get(path)! }; } };
  const questions = { count: 0, async ask() { questions.count++; return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }; } };
  return { svc, wiki, artifactStore, questions };
}

describe('main-session planning route (v2)', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, { timeoutMs: 120_000, pollIntervalMs: 1_000 }); }); // 防线D 注入短超时后恢复默认

  it('/plan: 零建卡 + planning_checklist_save + /openspec: 建链→executing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-workspace-')));
    try {
      initializePlanningRepository(workspaceDir);
      const runtime = planningRuntime(dir);
      const { svc } = runtime;
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return runtime.wiki;
          if (key === 'userQuestions') return runtime.questions;
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, contracts: { v2Admission: 'acceptance' } }) } as never, { contractArtifactStore: runtime.artifactStore });
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const plan = await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: workspaceDir } } } }) as { kind: string };
      expect(plan.kind).toBe('plan');
      let state = await svc.snapshot();
      expect(state.chains.size).toBe(0);
      // 保存清单
      const save = registry.find((t) => t.name === 'planning_checklist_save')!;
      const checklist = { ...baseChecklist, requirementName: '优化登录', targetBranch: 'feature/login', manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: workspaceDir } } };
      await save.execute({ checklist }, mainExecution(workspaceDir));
      expect(runtime.questions.count).toBe(0);
      // /openspec: 建链（防线D：建链成功后同步等首卡，本用例无 V 建卡 → 注入短超时走 {pending:true}）
      OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const open = await route.execute({ message: '/openspec: 确认' }, mainExecution(workspaceDir)) as { kind: string; chainId?: string };
      expect(open.kind).toBe('openspec');
      expect(open, JSON.stringify(open)).toMatchObject({ approved: true });
      expect(runtime.questions.count).toBe(1);
      state = await svc.snapshot();
      expect(state.chains.size).toBe(1);
      expect(state.chains.get(open.chainId!)!.status).toBe('executing');
      expect(state.chains.get(open.chainId!)!.workspaceDir).toBe(workspaceDir);
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('护栏：主 agent 工具面无 spec_card_edit/approve 与 kanban_create', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const names: string[] = [];
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { if (def.name) names.push(def.name); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return new WikiVaultClient(() => ({ baseUrl: 'http://mock', pagePrefix: 'projects/' }));
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES }) } as never);
      expect(names).not.toContain('spec_card_edit');
      expect(names).not.toContain('spec_card_approve');
      expect(names).not.toContain('kanban_create');
      expect(names).not.toContain('kanban_complete');
      expect(names).toContain('kanban_route');
      expect(names).toContain('planning_checklist_save');
      expect(names).not.toContain('planning_prefetch');
      expect(names).not.toContain('planning_prd_collect');
      expect(names).toContain('spec_card_view');
      expect(names).toContain('planning_learning_save');
      expect(names).toContain('planning_memory_recall');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/openspec: 无清单 → 拒绝（ok:false, reason:no-checklist）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr3-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? new WikiVaultClient(() => ({ baseUrl: 'http://mock', pagePrefix: 'projects/' })) : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } });
      const open = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; approved?: boolean };
      expect(open.kind).toBe('openspec');
      expect(open.approved).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('非前缀消息 → kind:none（不落入 openspec 误判）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr4-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? new WikiVaultClient(() => ({ baseUrl: 'http://mock', pagePrefix: 'projects/' })) : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '普通消息，无前缀' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string };
      expect(res.kind).toBe('none');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/openspec: 内存丢失 + KB 有候选页 → 硬拦，guidance 带候选列表（路由2：LLM 读页重建）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr5-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const wiki = {
        search: async () => [{ path: 'projects/ws/checklists/session_main-a1.md', title: '【需求】优化登录', score: 1 }],
        write: async (p: string) => ({ path: p }),
      };
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? wiki : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } });
      const open = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; approved?: boolean; reason?: string; recovery?: string; checklistCandidates?: string[]; guidance?: string };
      expect(open.kind).toBe('openspec');
      expect(open.approved).toBe(false);
      expect(open.reason).toBe('no-checklist');
      expect(open.recovery).toBe('kb');
      expect(open.checklistCandidates).toContain('projects/ws/checklists/session_main-a1.md');
      expect(open.guidance).toContain('restoreRef');
      expect((await svc.snapshot()).chains.size).toBe(0); // 硬拦：不建链
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/openspec: 内存丢失 + KB 不可达 → 硬拦，两条路皆空指引（禁止编造进程诊断）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr6-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const wiki = { search: async () => { throw new Error('kb-unreachable'); }, write: async (p: string) => ({ path: p }) };
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? wiki : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } });
      const open = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; approved?: boolean; recovery?: string; guidance?: string };
      expect(open.kind).toBe('openspec');
      expect(open.approved).toBe(false);
      expect(open.recovery).toBe('none');
      expect(open.guidance).toContain('消化当前对话上下文');
      expect(open.guidance).toContain('planning_checklist_save');
      expect((await svc.snapshot()).chains.size).toBe(0); // 硬拦：不建链
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/plan: 响应 guidance 含 KB 记忆索引块（mock wiki 命中）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr7-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'mr7-workspace-')));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const wiki = { search: async (q: string) => q === '【需求】' ? [] : [{ path: `projects/${basename(workspaceDir).toLowerCase()}/learnings/a.md`, title: 'A 经验', score: 5, mtime: 1000 }], write: async (p: string) => ({ path: p }) };
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? wiki : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, memory: { enabled: true, maxIndexEntries: 8 } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: workspaceDir } } } }) as { kind: string; guidance: string };
      expect(res.kind).toBe('plan');
      expect(res.guidance).toContain('KB 记忆索引');
      expect(res.guidance).toContain('A 经验');
      expect(res.guidance).toContain('planning_memory_recall');
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/plan: KB 不可达 → 无索引块但 guidance 照常（非阻塞）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr8-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const wiki = { search: async () => { throw new Error('kb-unreachable'); }, write: async (p: string) => ({ path: p }) };
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? wiki : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, memory: { enabled: true, maxIndexEntries: 8 } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; guidance: string };
      expect(res.kind).toBe('plan');
      expect(res.guidance).not.toContain('KB 记忆索引');
      expect(res.guidance).toContain('看板工作流 v2');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/learning 分支返回 brief + guidance（最近链）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr9-'));
    try {
      const svc = v2FixtureService(new FileEventStore(dir));
      await svc.createChain({ title: '【需求】优化登录', ownerSessionId: 'session_main' }, 'human');
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get: (k: string) => k === 'tools' ? { register: (d: never) => { registry.push(d as never); return () => {}; } } : k === 'kanban' ? { service: svc } : k === 'wiki' ? { search: async () => [], write: async (p: string) => ({ path: p }) } : undefined } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, memory: { enabled: true, maxIndexEntries: 8 } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/learning' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; brief?: string; guidance?: string };
      expect(res.kind).toBe('learning');
      expect(res.brief).toContain('【需求】优化登录');
      expect(res.guidance).toContain('planning_learning_save');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('swarm mode 端到端（intent 全程，无前缀）', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, { timeoutMs: 120_000, pollIntervalMs: 1_000 }); });

  it("intent:'plan' → checklist_save(带 nextStep) → 确认后 intent:'openspec' → executing", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-swarm-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-swarm-workspace-')));
    try {
      initializePlanningRepository(workspaceDir);
      const runtime = planningRuntime(dir);
      const { svc } = runtime;
      const registry: Array<{ name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return runtime.wiki;
          if (key === 'userQuestions') return runtime.questions;
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: DEFAULT_PREFIX_ROUTES, contracts: { v2Admission: 'acceptance' } }) } as never, { contractArtifactStore: runtime.artifactStore });
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const EXEC = mainExecution(workspaceDir);
      // 1. 意图触发规划（零副作用）
      const plan = await route.execute({ message: '优化登录性能', intent: 'plan' }, EXEC) as { kind: string; guidance: string };
      expect(plan.kind).toBe('plan');
      expect(plan.guidance).toContain('确认闸'); // swarm handoff 分叉
      expect(plan.guidance).toContain('PRD 链接必采集'); // v5 引导：父代理 CLI/skill 优先采集
      expect(plan.guidance).toContain('每条决策可追溯'); // 来源三有：决策有依据
      expect((await svc.snapshot()).chains.size).toBe(0);
      // 2. 清单落库（swarm → nextStep）
      const save = registry.find((t) => t.name === 'planning_checklist_save')!;
      const checklist = { ...baseChecklist, requirementName: '优化登录', targetBranch: 'feature/login', manifest: { ...baseChecklist.manifest, repo: { ...baseChecklist.manifest.repo, localPath: workspaceDir } } };
      const saved = await save.execute({ checklist }, EXEC) as { ok: boolean; nextStep?: string };
      expect(saved.ok).toBe(true);
      expect(saved.nextStep).toContain('intent:"openspec"');
      expect(runtime.questions.count).toBe(0);
      // 3. 用户确认后建链
      OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const open = await route.execute({ message: '确认开干', intent: 'openspec' }, EXEC) as { kind: string; chainId?: string };
      expect(open.kind).toBe('openspec');
      expect(open, JSON.stringify(open)).toMatchObject({ approved: true });
      expect(runtime.questions.count).toBe(1);
      const state = await svc.snapshot();
      expect(state.chains.size).toBe(1);
      expect(state.chains.get(open.chainId!)!.status).toBe('executing');
      expect(state.chains.get(open.chainId!)!.workspaceDir).toBe(workspaceDir);
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
