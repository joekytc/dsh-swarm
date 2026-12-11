import { describe, it, expect, vi, afterEach } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope } from '@deepseek-ai/dsh-scope';
import { planningBySession, registerMainSessionTools, registerPlanningChildToolScope } from '../../src/tools/main-session-tools.js';
import { OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { WikiError } from '../../src/wiki/wiki-vault-client.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { extractChecklistJson, formatChecklistBody } from '../../src/domain/planning-checklist.js';
import { buildSpecCardTools } from '../../src/tools/spec-card-tools.js';

function fakeCtx(services: Record<string, unknown>): Context {
  return { get: (n: string) => services[n] } as unknown as Context;
}

const MANIFEST = { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] };
/** 澄清阶段冻结的能力快照（/openspec 只读它，不再探测）。 */
const CAPABILITIES: CapabilitySnapshot = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: ['llm-wiki-skill'], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
};
type ChildResult = { stopReason: string; output?: Array<{ type: string; text?: string }>; structured?: unknown; diagnostic?: string; error?: string };

/** Public activation consumer and actual legacy consumer fixtures remain distinct. */
function seamStub(result: ChildResult = { stopReason: 'completed', structured: MANIFEST }) {
  const dispose = vi.fn(async () => undefined);
  const start = vi.fn(async (_name: string, _request: Record<string, unknown>) => ({ id: 'legacy-child', result: Promise.resolve(result), dispose }));
  const startActivation = vi.fn(async (_spec: Record<string, unknown>) => ({ childId: 'activation-child', result: Promise.resolve(result), dispose }));
  const getProvider = vi.fn(() => ({ name: 'spawn', capabilities: { agentOptions: false, agentPreset: true, outputSchema: true, depthLimit: true } }));
  return { start, startActivation, getProvider, dispose };
}

const PARENT = { id: 'agent-main', session: { id: 'session_main' } } as never;
/** 子会话视角：引擎把父 preset 与父会话 id 写进子 header（origin=subagent）。 */
const childExecution = (name: string) => ({
  name, agent: { session: { header: { id: 'activation-child', parentSession: 'session_main', origin: 'subagent', cwd: '/ws/repo' } } },
});

describe('registerPlanningChildToolScope', () => {
  it('restricts inherited tools for live planning children only', () => {
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const parent = { id: 'p', ctx: {} };
    const child = { ctx: {} as { tools?: unknown }, session: { header: { origin: 'subagent', parentSession: 'p', agentPreset: 'stale' } } };
    const other = { ctx: {} as { tools?: unknown }, session: { header: { origin: 'subagent', parentSession: 'p' } } };
    const standardPreset = {};
    const childScope = createScope(new Context(), child, { parent: standardPreset });
    const ctx = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => id === 'p' ? parent : undefined };
        if (name === 'agentPresets') return {
          composedPreset: (agentCtx: unknown) => agentCtx === child.ctx ? 'standard' : agentCtx === parent.ctx ? 'swarm' : 'kanban-d',
        };
        return undefined;
      },
    };
    const tools = {
      schemas: () => ['bash', 'read', 'grep', 'glob', 'working_directory', 'skill', 'web_search', 'web_fetch',
        'write', 'edit', 'planning_checklist_save', 'planning_research_code', 'subagent', 'interrupt_agent'].map(name => ({ name })),
      restrict: vi.fn((_filter: { allow: string[] }) => () => {}),
    };
    child.ctx = childScope.ctx.extend({ tools }) as typeof child.ctx;
    other.ctx.tools = tools;
    registerPlanningChildToolScope(ctx as never);
    for (const listener of listeners) listener({ agent: child });
    const allow = tools.restrict.mock.calls[0]?.[0].allow ?? [];
    expect(allow).toContain('read');
    expect(allow).toContain('web_fetch');
    for (const name of ['write', 'edit', 'planning_checklist_save', 'planning_research_code', 'subagent', 'interrupt_agent']) {
      expect(allow).not.toContain(name);
    }
    tools.restrict.mockClear();
    for (const listener of listeners) listener({ agent: other });
    expect(tools.restrict).not.toHaveBeenCalled();
  });

  it('fails closed if the planning child has no inherited scope', () => {
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const parent = { ctx: {} };
    const child = { ctx: { tools: { schemas: vi.fn(), restrict: vi.fn() } }, session: { header: { origin: 'subagent', parentSession: 'p' } } };
    const host = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => name === 'agents' ? { get: () => parent } : name === 'agentPresets' ? { composedPreset: (ctx: unknown) => ctx === parent.ctx ? 'swarm' : 'standard' } : undefined,
    };
    registerPlanningChildToolScope(host as never);
    expect(() => listeners[0]?.({ agent: child })).toThrow(/planning child.*scope/i);
    expect(child.ctx.tools.restrict).not.toHaveBeenCalled();
  });

  it('rejects a context bound to a different agent scope', () => {
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const parent = { ctx: {} };
    const child = { ctx: {} as { tools?: unknown }, session: { header: { origin: 'subagent', parentSession: 'p' } } };
    const wrongScope = createScope(new Context(), {}, { parent: {} });
    const restrict = vi.fn(() => () => {});
    child.ctx = wrongScope.ctx.extend({ tools: { schemas: () => [], restrict } }) as typeof child.ctx;
    const host = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => name === 'agents' ? { get: () => parent } : name === 'agentPresets' ? { composedPreset: (ctx: unknown) => ctx === parent.ctx ? 'swarm' : 'standard' } : undefined,
    };
    registerPlanningChildToolScope(host as never);
    expect(() => listeners[0]?.({ agent: child })).toThrow(/planning child.*scope/i);
    expect(restrict).not.toHaveBeenCalled();
  });

  it('rejects a missing restriction effect for a recognized planning child', () => {
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const parent = { ctx: {} };
    const child = { ctx: {} as { tools?: unknown }, session: { header: { origin: 'subagent', parentSession: 'p' } } };
    const childScope = createScope(new Context(), child, { parent: {} });
    child.ctx = childScope.ctx.extend({ tools: { schemas: () => [], restrict: () => undefined } }) as typeof child.ctx;
    const host = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => name === 'agents' ? { get: () => parent } : name === 'agentPresets' ? { composedPreset: (ctx: unknown) => ctx === parent.ctx ? 'swarm' : 'standard' } : undefined,
    };
    registerPlanningChildToolScope(host as never);
    expect(() => listeners[0]?.({ agent: child })).toThrow(/planning child.*restrict/i);
  });

  it('applies the allowlist to inherited tools in the live child scope', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    const parent = { ctx: undefined as Context | undefined, session: { header: { id: 'p', agentPreset: 'swarm' } } };
    const child = { ctx: undefined as Context | undefined, session: { header: { id: 'c', origin: 'subagent', parentSession: 'p', agentPreset: 'standard' } } };
    const swarmPreset = {};
    const standardPreset = {};
    const swarmScope = createScope(root, swarmPreset);
    const standardScope = createScope(root, standardPreset);
    const parentScope = createScope(root, parent, { parent: swarmPreset });
    const childScope = createScope(root, child, { parent: standardPreset });
    parent.ctx = parentScope.ctx;
    child.ctx = childScope.ctx;
    const tool = (name: string) => ({
      name, description: 'Planning child scope fixture', parameters: { type: 'object' as const },
      output: { schema: { type: 'object' as const }, render: () => [] }, execute: async () => ({}),
    });
    const registered = [
      'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
      'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
      'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot', 'write', 'planning_checklist_save',
    ].map(name => root.tools.register(tool(name)));
    const standardTools = [
      'bash', 'read', 'grep', 'glob', 'skill', 'web_search', 'web_fetch',
    ].map(name => standardScope.ctx.tools.register(tool(name)));
    const parentTools = [swarmScope.ctx.tools.register(tool('bash'))];
    const mcpTools = [
      'mcp__codegraph__codegraph_search', 'mcp__yapi-auto-mcp__yapi_global_search',
      'mcp__yapi-auto-mcp__yapi_search_apis', 'mcp__yapi-auto-mcp__yapi_get_api_desc',
      'mcp__yapi-auto-mcp__yapi_get_categories', 'mcp__yapi-auto-mcp__yapi_list_projects',
      'mcp__yapi-auto-mcp__yapi_save_api',
    ].map(name => root.tools.register(tool(name)));
    const childTools = [
      childScope.ctx.tools.register(tool('working_directory')),
      childScope.ctx.tools.register(tool('subagent')),
      childScope.ctx.tools.register(tool('list_subagent_models')),
    ];
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const host = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => id === 'p' ? parent : undefined };
        if (name === 'agentPresets') return { composedPreset: (ctx: unknown) => ctx === parent.ctx ? 'swarm' : ctx === child.ctx ? 'standard' : '' };
        return undefined;
      },
    };
    try {
      registerPlanningChildToolScope(host as never);
      for (const listener of listeners) listener({ agent: child });
      const names = root.tools.schemas(child).map(schema => schema.name);
      expect(root.tools.schemas(parent).map(schema => schema.name)).not.toContain('read');
      for (const name of ['bash', 'read', 'grep', 'glob', 'skill', 'web_search', 'web_fetch', 'working_directory',
        'mcp__codegraph__codegraph_search', 'mcp__yapi-auto-mcp__yapi_global_search',
        'mcp__yapi-auto-mcp__yapi_search_apis', 'mcp__yapi-auto-mcp__yapi_get_api_desc',
        'mcp__yapi-auto-mcp__yapi_get_categories', 'mcp__yapi-auto-mcp__yapi_list_projects']) {
        expect(names, name).toContain(name);
      }
      for (const name of ['write', 'planning_checklist_save', 'mcp__yapi-auto-mcp__yapi_save_api']) {
        expect(names, name).not.toContain(name);
      }
      expect(names).toContain('subagent'); // own-scope tools survive restrict; execution guard must deny it.
    } finally {
      for (const dispose of childTools.reverse()) dispose();
      for (const dispose of mcpTools.reverse()) dispose();
      for (const dispose of parentTools.reverse()) dispose();
      for (const dispose of standardTools.reverse()) dispose();
      for (const dispose of registered.reverse()) dispose();
      await childScope.dispose();
      await parentScope.dispose();
      await standardScope.dispose();
      await swarmScope.dispose();
    }
  });

  it('presents native tools to planning children when the host defaults to PTC', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 } as never);
    new ToolRuntime(root, { mode: 'ptc' });
    const parent = { ctx: {} };
    const child = { ctx: undefined as Context | undefined, session: { header: { origin: 'subagent', parentSession: 'p' } } };
    const preset = {};
    const presetScope = createScope(root, preset);
    const childScope = createScope(root, child, { parent: preset });
    child.ctx = childScope.ctx;
    const disposeRead = presetScope.ctx.tools.register({
      name: 'read', description: 'read fixture', parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
    });
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const host = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => name === 'agents' ? { get: () => parent } : name === 'agentPresets' ? { composedPreset: (ctx: unknown) => ctx === parent.ctx ? 'swarm' : 'standard' } : undefined,
    };
    try {
      expect(root.tools.schemas(child).map(schema => schema.name)).toContain('run_code');
      registerPlanningChildToolScope(host as never);
      listeners[0]?.({ agent: child });
      expect(root.tools.schemas(child).map(schema => schema.name)).toContain('read');
      expect(root.tools.schemas(child).map(schema => schema.name)).not.toContain('run_code');
      const result = await root.tools.execute({ callId: 'native-read' as never, name: 'read', arguments: {}, agent: child as never, signal: new AbortController().signal });
      expect(result.isError).toBeFalsy();
      expect(root.tools.schemas().map(schema => schema.name)).toContain('run_code');
    } finally {
      disposeRead();
      await childScope.dispose();
      await presetScope.dispose();
    }
  });

  it('gives every planning child category the same CDP read-only tool surface', () => {
    const listeners: Array<(event: { agent: unknown }) => void> = [];
    const parent = { id: 'p', ctx: {} };
    const ctx = {
      on: (_name: string, listener: (event: { agent: unknown }) => void) => { listeners.push(listener); },
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => id === 'p' ? parent : undefined };
        if (name === 'agentPresets') return {
          composedPreset: (agentCtx: unknown) => agentCtx === parent.ctx ? 'swarm' : 'standard',
        };
        return undefined;
      },
    };
    registerPlanningChildToolScope(ctx as never);
    const allNames = [
      'bash', 'read', 'grep', 'glob', 'working_directory', 'skill', 'web_search', 'web_fetch',
      'mcp__codegraph__codegraph_search',
      'mcp__yapi-auto-mcp__yapi_global_search', 'mcp__yapi-auto-mcp__yapi_search_apis',
      'mcp__yapi-auto-mcp__yapi_get_api_desc', 'mcp__yapi-auto-mcp__yapi_get_categories',
      'mcp__yapi-auto-mcp__yapi_list_projects', 'mcp__yapi-auto-mcp__yapi_save_api',
      'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
      'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
      'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot',
      'mcp__huashu-chrome__click', 'mcp__huashu-chrome__fill', 'mcp__huashu-chrome__type',
      'mcp__huashu-chrome__key', 'mcp__huashu-chrome__download', 'mcp__huashu-chrome__upload',
      'mcp__huashu-chrome__eval', 'mcp__huashu-chrome__fetch', 'wiki_read', 'wiki_search',
    ];
    const allows: string[][] = [];
    for (const childId of ['code', 'doc', 'web']) {
      const child = { ctx: {} as { tools?: unknown }, session: { header: { origin: 'subagent', parentSession: 'p', agentPreset: 'standard', category: childId } } };
      const standardPreset = {};
      const childScope = createScope(new Context(), child, { parent: standardPreset });
      const tools = {
        schemas: vi.fn((scope?: unknown) => (scope === standardPreset
          ? allNames
          : ['mcp__huashu-chrome__tabs']).map(name => ({ name }))),
        restrict: vi.fn((_filter: { allow: string[] }) => () => {}),
      };
      child.ctx = childScope.ctx.extend({ tools }) as typeof child.ctx;
      for (const listener of listeners) listener({ agent: child });
      expect(tools.schemas).toHaveBeenCalledWith(standardPreset);
      const allow = tools.restrict.mock.calls[0]?.[0].allow ?? [];
      for (const name of ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text', 'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll', 'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot']) {
        expect(allow, `${childId} ${name}`).toContain(name);
      }
      expect(allow).toContain('working_directory');
      for (const name of ['mcp__huashu-chrome__click', 'mcp__huashu-chrome__download', 'mcp__huashu-chrome__eval', 'mcp__huashu-chrome__fetch', 'wiki_read', 'wiki_search', 'mcp__yapi-auto-mcp__yapi_save_api', 'subagent', 'list_subagent_models']) {
        expect(allow, `${childId} ${name}`).not.toContain(name);
      }
      expect(allow, `${childId} codegraph`).toContain('mcp__codegraph__codegraph_search');
      for (const name of ['mcp__yapi-auto-mcp__yapi_global_search', 'mcp__yapi-auto-mcp__yapi_search_apis', 'mcp__yapi-auto-mcp__yapi_get_api_desc', 'mcp__yapi-auto-mcp__yapi_get_categories', 'mcp__yapi-auto-mcp__yapi_list_projects']) {
        expect(allow, `${childId} ${name}`).toContain(name);
      }
      allows.push(allow);
    }
    expect(allows[1]).toEqual(allows[0]);
    expect(allows[2]).toEqual(allows[0]);
  });
});

describe('registerMainSessionTools (ConfigProvider 接线)', () => {
  it('stub configProvider 注册工具面 + 前缀路由经 getEffective() 调用时热读取', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const baseConfig = {
        storageDir: dir,
        wikiVault: { baseUrl: 'http://mock', pagePrefix: 'projects/' },
        prefixRoutes: { ...DEFAULT_PREFIX_ROUTES },
        memory: { enabled: true, maxIndexEntries: 8 },
      };
      const configProvider = { getEffective: () => baseConfig } as never;
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, configProvider);
      expect(registry.map((t) => t.name)).toContain('kanban_route');
      expect(registry.map((t) => t.name)).toContain('planning_checklist_save');
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const plan = await route.execute({ message: '/plan: 优化登录' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string };
      expect(plan.kind).toBe('plan');
      // 热生效：变更基线配置后，前缀路由按 getEffective() 最新值匹配（注册时未捕获旧值）
      baseConfig.prefixRoutes = { plan: '/p:', openspec: '/o:', learning: '/l', send: '/sms' };
      const hot = await route.execute({ message: '/p: 需求二' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string };
      expect(hot.kind).toBe('plan');
      const old = await route.execute({ message: '/plan: 需求三' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string };
      expect(old.kind).toBe('none');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('schema-invalid custom-tool arguments return actionable guidance before route side effects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-invalid-'));
    planningBySession.delete('session_main');
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((tool) => tool.name === 'kanban_route')!;
      const exec = { agent: { session: { header: { id: 'schema-error-session', agentPreset: 'swarm', cwd: '/ws' } } } };

      await expect(route.execute({ message: 42 }, exec)).rejects.toThrow(/本次调用未执行.*按上述字段路径修正对应参数后重新调用/);
      expect(planningBySession.has('session_main')).toBe(false);
      expect((await svc.snapshot()).chains.size).toBe(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps equivalent tool arguments at 50 and all calls to one tool at 50 per session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-call-cap-'));
    planningBySession.delete('session_main');
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((tool) => tool.name === 'kanban_route')!;
      const session = { header: { id: 'call-cap-session', agentPreset: 'swarm', cwd: '/ws' } };
      const exec = { agent: { session } };
      const equivalentArgs = [
        { message: 'not-a-route', intent: 'unknown' },
        { intent: 'unknown', message: 'not-a-route' },
      ];

      for (let attempt = 0; attempt < 50; attempt += 1) {
        await expect(route.execute(equivalentArgs[attempt % 2], exec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute(equivalentArgs[0], exec)).rejects.toThrow(/同一工具与同一组参数最多调用 50 次/);

      const freshSessionExec = { agent: { session: { header: { id: 'fresh-call-cap-session', agentPreset: 'swarm', cwd: '/ws' } } } };
      await expect(route.execute({ message: 'new-session-call' }, freshSessionExec)).resolves.toMatchObject({ kind: 'none' });

      // Use distinct JSON argument values in a fresh session to hit the independent per-tool budget.
      const toolBudgetExec = { agent: { session: { header: { id: 'tool-budget-session', agentPreset: 'swarm', cwd: '/ws' } } } };
      for (let index = 0; index < 50; index += 1) {
        await expect(route.execute({ message: `plain-${index}` }, toolBudgetExec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute({ message: 'plain-50' }, toolBudgetExec)).rejects.toThrow(/每个工具在单个会话最多调用 50 次/);
    } finally {
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears tool-call retry counters when a session agent is disposed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-call-cap-dispose-'));
    planningBySession.delete('session_main');
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const globalRegistry = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const scopedRegistry = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const listeners = new Map<string, (event: { agent: unknown }) => unknown>();
      const agent = {
        id: 'disposed-main-agent',
        session: { header: { id: 'call-cap-disposed-session', agentPreset: 'swarm', cwd: '/ws' } },
        ctx: { tools: { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { scopedRegistry.set(def.name ?? '', def); return () => scopedRegistry.delete(def.name ?? ''); } } },
      };
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { globalRegistry.set(def.name ?? '', def); return () => globalRegistry.delete(def.name ?? ''); } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
          if (key === 'agents') return { list: () => [agent] };
          return undefined;
        },
        on(event: string, listener: (event: { agent: unknown }) => unknown) {
          listeners.set(event, listener);
          return () => undefined;
        },
        effect() { return undefined; },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = scopedRegistry.get('kanban_route')!;
      const exec = { agent };
      const args = { message: 'before-dispose' };

      for (let attempt = 0; attempt < 50; attempt += 1) {
        await expect(route.execute(args, exec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute(args, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 50 次/);

      listeners.get('agent/disposed')?.({ agent });

      await expect(route.execute(args, exec)).resolves.toMatchObject({ kind: 'none' });
    } finally {
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('main-only tools keep argument guidance when registered into a live agent scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-scoped-'));
    planningBySession.delete('session_main');
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const globalTools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const scopedTools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const roleTools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>();
      const agent = {
        id: 'main-agent',
        session: { header: { id: 'main-scoped-session', agentPreset: 'swarm', cwd: '/ws' } },
        ctx: { tools: { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { scopedTools.set(def.name ?? '', def); return () => {}; } } },
      };
      const roleAgent = {
        id: 'd-agent',
        session: { header: { id: 'd-scoped-session', agentPreset: 'kanban-d', cwd: '/ws' } },
        ctx: { tools: { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { roleTools.set(def.name ?? '', def); return () => {}; } } },
      };
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) { globalTools.set(def.name ?? '', def); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => [], write: async (path: string) => ({ path }) };
          if (key === 'agents') return { list: () => [agent, roleAgent] };
          return undefined;
        },
        on: () => () => {},
        effect: (register: () => () => void) => register(),
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = scopedTools.get('kanban_route')!;
      expect(scopedTools.has('spec_card_tdd_preflight')).toBe(true);
      expect(scopedTools.has('spec_card_amend_tdd_plan')).toBe(true);
      expect(scopedTools.has('kanban_approve_tdd_revision')).toBe(true);
      expect(roleTools.has('spec_card_tdd_preflight')).toBe(false);
      expect(roleTools.has('spec_card_amend_tdd_plan')).toBe(false);
      expect(roleTools.has('kanban_approve_tdd_revision')).toBe(false);
      expect(globalTools.has('spec_card_tdd_preflight')).toBe(false);
      expect(globalTools.has('spec_card_amend_tdd_plan')).toBe(false);
      expect(globalTools.has('kanban_approve_tdd_revision')).toBe(false);

      await expect(route.execute({ message: false }, { agent })).rejects.toThrow(/本次调用未执行.*按上述字段路径修正对应参数后重新调用/);
      expect((await svc.snapshot()).chains.size).toBe(0);
      expect(globalTools.has('kanban_route')).toBe(false);
    } finally {
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('kanban_route /openspec: workspace-mismatch 闸2', () => {
  const validChecklist = {
    requirementName: '优化登录',
    spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
    clarifications: [{ q: 'Execution scope?', a: 'Preserve the captured workspace and frozen capability snapshot.' }], doubts: [],
    sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
    tddPlan: { version: 1 as const, mode: 'tdd' as const, docsOnly: true },
    capabilities: CAPABILITIES,
  };
  function wmCtx(svc: KanbanService, registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>): Context {
    return {
      get(key: string) {
        if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
        if (key === 'kanban') return { service: svc };
        if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
        return undefined;
      },
    } as unknown as Context;
  }

  it('/openspec:: localPath 与 workspaceDir 不一致 → 不建链，返回 workspace-mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-wm1-'));
    const manifestPath = realpathSync(mkdtempSync(join(dir, 'manifest-')));
    const workspacePath = realpathSync(mkdtempSync(join(dir, 'workspace-')));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(wmCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: workspacePath, sessionId: 'session_main',
        checklist: { ...validChecklist, manifest: { ...validChecklist.manifest, repo: { localPath: manifestPath, dirtyFiles: [] } } },
        checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const before = (await svc.snapshot()).chains.size;
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: workspacePath } } } }) as { kind: string; approved?: boolean; reason?: string; error?: string };
      expect(res.kind).toBe('openspec');
      expect(res.approved).toBe(false);
      expect(res.reason).toBe('workspace-mismatch');
      expect(res.error).toContain('[workspace-mismatch]');
      expect(res.error).toContain(manifestPath);
      expect(res.error).toContain(workspacePath);
      expect((await svc.snapshot()).chains.size).toBe(before); // 硬闸：未建链
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });

  it('/openspec accepts a manifest path that is a symlink spelling of the captured target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-wm-symlink-'));
    const realWorkspace = realpathSync(mkdtempSync(join(dir, 'repo-')));
    const workspaceAlias = join(dir, 'repo-alias');
    symlinkSync(realWorkspace, workspaceAlias, 'dir');
    const previousTimeout = OPENSPEC_FIRST_CARD.timeoutMs;
    const previousPoll = OPENSPEC_FIRST_CARD.pollIntervalMs;
    try {
      const svc = new KanbanService(new FileEventStore(join(dir, 'events')));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(wmCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: workspaceAlias, sessionId: 'session_main',
        checklist: { ...validChecklist, manifest: { ...validChecklist.manifest, repo: { localPath: realWorkspace, dirtyFiles: [] } } },
        checklistRef: 'projects/repo/checklists/session_main.md', checklistSource: 'kb', requirementName: '优化登录',
      });
      OPENSPEC_FIRST_CARD.timeoutMs = 20;
      OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const result = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-symlink-test', agentPreset: 'swarm', cwd: workspaceAlias } } } }) as { approved?: boolean; reason?: string };
      expect(result.reason).not.toBe('workspace-mismatch');
      expect(result.approved).toBe(true);
      const chain = [...(await svc.snapshot()).chains.values()][0];
      expect(chain?.workspaceDir).toBe(realWorkspace);
    } finally {
      planningBySession.delete('session_main');
      OPENSPEC_FIRST_CARD.timeoutMs = previousTimeout;
      OPENSPEC_FIRST_CARD.pollIntervalMs = previousPoll;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/openspec:: workspaceDir 为 null 且 exec 无 headerCwd → 补捕解析 null，仍 fail-fast workspace-unknown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-wm2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(wmCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: null, sessionId: 'session_main',
        checklist: validChecklist, checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-wm2-test', agentPreset: 'swarm' } } } }) as { kind: string; approved?: boolean; reason?: string; chainId?: string };
      expect(res.kind).toBe('openspec');
      expect(res.reason).not.toBe('workspace-mismatch');
      // workspaceDir=null 不触发闸2；exec 无 headerCwd → 恢复补捕解析 null → 走 workspace-unknown fail-fast
      //（不建链、不猜测工作区，fail-closed 语义原样）
      expect(res.reason).toBe('workspace-unknown');
      expect(res.approved).toBe(false);
      expect((await svc.snapshot()).chains.size).toBe(0);
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('kanban_route /openspec: 能力快照冻结（不探测）', () => {
  const capCtx = (svc: KanbanService, registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>): Context => ({
    get(key: string) {
      if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
      if (key === 'kanban') return { service: svc };
      if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
      return undefined;
    },
  } as unknown as Context);

  const checklist = (over: Record<string, unknown> = {}) => ({
    requirementName: '优化登录',
    spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
    clarifications: [], doubts: [],
    sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
    tddPlan: { version: 1 as const, mode: 'tdd' as const, docsOnly: true },
    ...over,
  });

  it('清单缺 capabilities → 拒绝建链（clarification-incomplete），指回澄清重存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-cap0-'));
    const workspaceDir = realpathSync(mkdtempSync(join(dir, 'workspace-')));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(capCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir, sessionId: 'session_main',
        checklist: checklist({ manifest: { repo: { localPath: workspaceDir, dirtyFiles: [] }, files: [] } }) as never,
        checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-cap0-test', agentPreset: 'swarm', cwd: workspaceDir } } } }) as { approved?: boolean; reason?: string; guidance?: string };
      expect(res.approved).toBe(false);
      expect(res.reason).toBe('clarification-incomplete: capabilities');
      expect(res.guidance).toContain('/plan:');
      expect((await svc.snapshot()).chains.size).toBe(0);
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });

  it('冻结快照随建链落库到 Chain.capabilities', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-cap1-'));
    const workspaceDir = realpathSync(mkdtempSync(join(dir, 'workspace-')));
    const saved = { ...OPENSPEC_FIRST_CARD };
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(capCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir, sessionId: 'session_main',
        checklist: checklist({
          clarifications: [{ q: 'Frozen capabilities?', a: 'Use the saved capability snapshot without probing again.' }],
          capabilities: CAPABILITIES,
          manifest: { repo: { localPath: workspaceDir, dirtyFiles: [] }, files: [] },
        }) as never, checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-cap1-test', agentPreset: 'swarm', cwd: workspaceDir } } } }) as { approved?: boolean; chainId?: string };
      expect(res.approved).toBe(true);
      expect((await svc.snapshot()).chains.get(res.chainId!)!.capabilities).toEqual(CAPABILITIES);
    } finally {
      Object.assign(OPENSPEC_FIRST_CARD, saved);
      planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('kanban_route /openspec: 恢复路径补捕 cwd', () => {
  function checklistWith(localPath: string) {
    return {
      requirementName: '优化登录',
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath, dirtyFiles: [] }, files: [] },
      clarifications: [{ q: 'Execution scope?', a: 'Preserve the captured workspace and frozen capability snapshot.' }], doubts: [],
      sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      tddPlan: { version: 1 as const, mode: 'tdd' as const, docsOnly: true },
      capabilities: CAPABILITIES,
    };
  }
  function recoveryCtx(
    svc: KanbanService,
    registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>,
    opts?: { wsResolve?: (p: string) => unknown; create?: (p: string) => Promise<unknown>; ask?: unknown },
  ): Context {
    return {
      get(key: string) {
        if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
        if (key === 'kanban') return { service: svc };
        if (key === 'wiki') return { search: async () => [{ path: 'projects/ws/checklists/session_main.md' }], write: async (p: string) => ({ path: p }) };
        if (key === 'workspaceRegistry') return { resolveByPath: async (p: string) => opts?.wsResolve?.(p), create: opts?.create ?? (async () => ({ id: 'ws-new' })) };
        if (key === 'userQuestions') return { ask: opts?.ask };
        return undefined;
      },
    } as unknown as Context;
  }

  it('路由1 补捕：内存有清单 workspaceDir=null + exec 带 headerCwd → 捡回工作区，建链收到补捕后的 workspaceDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-rc1-'));
    const workspaceDir = realpathSync(mkdtempSync(join(dir, 'workspace-')));
    const saved = { timeoutMs: OPENSPEC_FIRST_CARD.timeoutMs, pollIntervalMs: OPENSPEC_FIRST_CARD.pollIntervalMs };
    OPENSPEC_FIRST_CARD.timeoutMs = 60; // 防线D fail-open 短值：无 V 建卡时快速返回 pending，不挂测试
    OPENSPEC_FIRST_CARD.pollIntervalMs = 10;
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(recoveryCtx(svc, registry, { wsResolve: (p) => (p === workspaceDir ? { id: 'ws-x', attachSession: async () => undefined } : undefined) }), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: null, sessionId: 'session_main',
        checklist: checklistWith(workspaceDir), checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-recovery1-test', agentPreset: 'swarm', cwd: workspaceDir } } } }) as { kind: string; approved?: boolean; reason?: string; chainId?: string };
      expect(planningBySession.get('session_main')?.workspaceDir).toBe(workspaceDir); // 补捕①回写 planningBySession
      expect(res.kind).toBe('openspec');
      expect(res.approved).toBe(true); // 不再 workspace-unknown
      const chain = (await svc.snapshot()).chains.get(res.chainId!);
      expect(chain?.workspaceDir).toBe(workspaceDir); // handleOpenspecRoute 收到捕获工作区
    } finally {
      OPENSPEC_FIRST_CARD.timeoutMs = saved.timeoutMs;
      OPENSPEC_FIRST_CARD.pollIntervalMs = saved.pollIntervalMs;
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('路由1 补捕解析 null（exec 无 headerCwd）→ 仍 fail-fast workspace-unknown，不被猜路径污染', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-rc2-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(recoveryCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: null, sessionId: 'session_main',
        checklist: checklistWith('/ws/repo'), checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const before = (await svc.snapshot()).chains.size;
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { id: 'session-main-recovery2-test', agentPreset: 'swarm' } } } }) as { kind: string; approved?: boolean; reason?: string };
      expect(res.kind).toBe('openspec');
      expect(res.reason).toBe('workspace-unknown');
      expect(res.approved).toBe(false);
      expect((await svc.snapshot()).chains.size).toBe(before); // 未建链
      expect(planningBySession.get('session_main')?.workspaceDir).toBeNull(); // 解析 null 不回写、不猜路径
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });

  it('路由2 补捕：无内存条目 + exec 带 headerCwd → planningBySession 写入 workspaceDir，恢复 guidance 行为不回归', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-rc3-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(recoveryCtx(svc, registry, { wsResolve: (p) => (p === '/ws/x' ? { id: 'ws-x', attachSession: async () => undefined } : undefined) }), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.delete('session_main');
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws/x' } } } }) as { kind: string; approved?: boolean; reason?: string; recovery?: string; guidance?: string };
      const saved = planningBySession.get('session_main');
      expect(saved?.workspaceDir).toBe('/ws/x'); // 补捕②写入
      expect(saved?.sessionId).toBe('session_main'); // PlanningContext 完整形状
      expect(res.reason).toBe('no-checklist');
      expect(res.recovery).toBe('kb');
      expect(res.guidance).toContain('恢复步骤'); // 恢复 guidance 照常返回
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });

  it('路由2 无 headerCwd → 行为与现状一致：不抛错，恢复 guidance 照常，不写 workspaceDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-rc4-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(recoveryCtx(svc, registry), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.delete('session_main');
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; reason?: string; recovery?: string; guidance?: string };
      expect(res.reason).toBe('no-checklist');
      expect(res.recovery).toBe('kb');
      expect(res.guidance).toContain('恢复步骤');
      expect(planningBySession.get('session_main')?.workspaceDir ?? null).toBeNull(); // 无 cwd 不写入
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });

  it('快乐路径：workspaceDir 已有值 → 不调 resolveOrCreateWorkspace（无多余弹 ask、不回写）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-rc5-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ask = vi.fn(async () => ({ answers: [] }));
      const create = vi.fn(async () => ({ id: 'ws-new', attachSession: async () => undefined }));
      // resolveByPath 永 miss + create/ask 可观察：若补捕误触发（cwd='/ws' 未注册）必弹 ask
      registerMainSessionTools(recoveryCtx(svc, registry, { wsResolve: () => undefined, create, ask }), { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.set('session_main', {
        workspaceDir: '/ws/repo', sessionId: 'session_main',
        checklist: checklistWith('/ws/elsewhere'), checklistRef: 'projects/ws/checklists/session_main.md',
        checklistSource: 'kb', requirementName: '优化登录',
      });
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws' } } } }) as { kind: string; reason?: string };
      expect(ask).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(planningBySession.get('session_main')?.workspaceDir).toBe('/ws/repo'); // 未被改写
      expect(res.reason).toBe('workspace-mismatch'); // 正常走到闸2（用已有 workspaceDir 判定）
    } finally { planningBySession.delete('session_main'); rmSync(dir, { recursive: true, force: true }); }
  });
});

/** /sms 系列共享夹具：ctx（注入 tools/kanban/wiki/dshIm + 可选附加服务）、configProvider、已完成链（W3 收尾满足完成判据）。 */
function smsCtx(
  svc: KanbanService,
  registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>,
  dshIm: unknown,
  extra: Record<string, unknown> = {},
): Context {
  return {
    get(key: string) {
      if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
      if (key === 'kanban') return { service: svc };
      if (key === 'wiki') return { search: async () => [], write: async (p: string) => ({ path: p }) };
      if (key === 'dshIm') return dshIm;
      if (key in extra) return extra[key];
      return undefined;
    },
  } as unknown as Context;
}
function smsConfigProvider(dir: string) {
  return { getEffective: () => ({
    storageDir: dir,
    wikiVault: { baseUrl: 'http://mock', pagePrefix: 'projects/' },
    prefixRoutes: { ...DEFAULT_PREFIX_ROUTES },
    memory: { enabled: true, maxIndexEntries: 8 },
    imDelivery: { enabled: false, botId: '', targetId: '' },
  }) } as never;
}
const publicationSourceRefs = [{ id: 'publication-source', revision: 1, digest: 'a'.repeat(64) }];
const publicationResult = { path: 'pages/p.md', sha256: 'c'.repeat(64), mediaType: 'text/markdown', complete: true as const };
async function seedW3Publication(store: FileEventStore, chainId: string, taskId: string, pagePath = 'p.md'): Promise<void> {
  const base = { requestId: `publication-${taskId}`, taskId, phase: 'w3' as const, sourceRefs: publicationSourceRefs, pagePath, contentDigest: 'b'.repeat(64) };
  const seed = (kind: string, publication: Record<string, unknown>) => ({ chainId, taskId, kind, payload: { chainId, publication }, author: 'system', at: Date.now() });
  await store.appendBatch([
    seed('contract/publication-checkpoint', { ...base, step: 'requested', result: null }),
    seed('contract/publication-checkpoint', { ...base, step: 'written', result: publicationResult }),
    seed('contract/publication-checkpoint', { ...base, step: 'verified', result: publicationResult }),
    seed('contract/publication-recorded', { taskId, phase: 'w3', sourceRefs: publicationSourceRefs, pagePath, contentDigest: 'b'.repeat(64), result: publicationResult }),
  ] as never);
}

async function completedChain(dir: string) {
  const store = new FileEventStore(dir);
  const svc = v2FixtureService(store);
  const chain = await svc.createChain({ title: '【需求】完成链', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd 实施', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  await store.append({ chainId: chain.id, taskId: d.id, kind: 'task/completed', author: 'system', at: Date.now(), payload: { summary: 'i', metadata: { changed_files: ['a.ts'], commit_hash: 'h', push: true, tdd: { test_files: ['t.ts'], test_first: true } }, completedAt: Date.now() } } as never);
  await svc.snapshot();
  const w3 = await svc.createTask({ chainId: chain.id, title: 'w3 沉淀', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  await seedW3Publication(store, chain.id, w3.id);
  await svc.snapshot();
  await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://kb/#/page/p.md', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
  return { svc, chainId: chain.id };
}

describe('kanban_route /sms 手动投递', () => {
  function fakeIm() {
    const calls: Array<{ botId: string; targetId: string; text: string }> = [];
    return {
      calls,
      async send(botId: string, targetId: string, text: string) { calls.push({ botId, targetId, text }); return { sent: true }; },
      async listBots() { return [{ botId: 'wecom_a', channel: 'wecom' }]; },
      async listTargets(botId: string) { void botId; return [{ targetId: 'tgt_g', kind: 'group', route: {} }]; }, // 宿主真实形状：裸数组
    };
  }

  it('bare /sms → 最近完成链投递成功（imDelivery.enabled=false 不门控手动投递）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sms1-'));
    try {
      const im = fakeIm();
      const { svc, chainId } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, im), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; chainId?: string; botId?: string; targetId?: string; guidance?: string; error?: string };
      expect(res.kind).toBe('send');
      expect(res.error).toBeUndefined();
      expect(res.chainId).toBe(chainId);
      expect(res.botId).toBe('wecom_a');
      expect(res.targetId).toBe('tgt_g');
      expect(res.guidance).toContain('勿复述消息正文');
      expect(im.calls).toHaveLength(1);
      expect(im.calls[0]!.text).toContain('【DSH 需求完成】');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('/sms blocked → 最近阻塞链通知', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sms2-'));
    try {
      const im = fakeIm();
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: '【需求】阻塞链', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      await svc.blockChain(chain.id, '[stall-watchdog] phase=p 持续无进展');
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, im), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms blocked' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; chainId?: string; guidance?: string; error?: string };
      expect(res.kind).toBe('send');
      expect(res.chainId).toBe(chain.id);
      expect(res.guidance).toContain('阻塞通知已投递');
      expect(im.calls[0]!.text).toContain('【交付阻塞】');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('dshIm 缺失 → kind send + 可识别错误 + 安装指引（0.3.1：不重试，友好提醒）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sms3-'));
    try {
      const { svc } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, undefined), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; error?: string; guidance?: string };
      expect(res.kind).toBe('send');
      expect(res.error).toContain('dsh-im-not-installed');
      expect(res.guidance).toContain('安装并启用 @xmanrui/dsh-im');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

/** 多机器人投递全链路：ctx 提供 userQuestions/webServer/connection，探针走 stub 的全局 fetch。
 *  钉死「会话 preset → 机器人」与「未命中 → 交互选择」两条主路径。 */
describe('/sms 多机器人消歧（preset 匹配 / 交互选择）', () => {
  type Tool = { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> };
  const TWO_BOTS = [{ botId: 'wecom_a', channel: 'wecom' }, { botId: 'wecom_b', channel: 'wecom' }];
  /** 假 agent ctx（引擎真相读取的入参身份校验用）。 */
  const AGENT_CTX = { agentScope: true };

  function fakeIm2() {
    const calls: Array<{ botId: string; targetId: string; text: string }> = [];
    return {
      calls,
      async send(botId: string, targetId: string, text: string) { calls.push({ botId, targetId, text }); return { sent: true }; },
      async listBots() { return TWO_BOTS; },
      async listTargets(botId: string) { return [{ targetId: `tgt_${botId}`, kind: 'group', route: {} }]; },
    };
  }

  /** connection.status 探针响应（换 cookie 用 302 + Set-Cookie，状态查询返回给定 bots）。 */
  function stubProbe(bots: Array<{ botId: string; agentPreset: string; connected?: boolean; appIdMasked?: string }>) {
    vi.stubGlobal('fetch', async (url: unknown) => {
      if (String(url).includes('/wecom/connection.status')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            result: {
              ok: true,
              value: {
                bots: bots.map((b) => ({
                  botId: b.botId, connected: b.connected ?? true, agentPreset: b.agentPreset,
                  bot: { appIdMasked: b.appIdMasked ?? '' },
                })),
              },
            },
          }),
          headers: { getSetCookie: () => [], get: () => null },
        };
      }
      return {
        status: 302,
        ok: false,
        json: async () => ({}),
        headers: { getSetCookie: () => ['dsh-auth-k=v1.a.b; Path=/'], get: () => null },
      };
    });
  }

  const probeCtx = { webServer: { port: 3080 }, connection: { authenticatedUrl: (b: string) => b + '?token=t' } };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('会话 preset=swarm → 命中 swarm 机器人（探针读 dsh-im 侧 agentPreset）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti1-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([
        { botId: 'wecom_a', agentPreset: 'swarm', appIdMasked: 'aibA••••1' },
        { botId: 'wecom_b', agentPreset: 'kanban-dt', appIdMasked: 'aibB••••2' },
      ]);
      registerMainSessionTools(smsCtx(svc, registry, im, probeCtx), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { error?: string; botId?: string; targetId?: string; via?: string };
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_a');
      expect(res.targetId).toBe('tgt_wecom_a');
      expect(res.via).toBe('preset');
      expect(im.calls[0]!.botId).toBe('wecom_a');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('header 无 agentPreset → live composedPreset 授权并命中机器人', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti2-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const agentCtx = {};
      const composedPreset = vi.fn((candidate: unknown) => candidate === agentCtx ? 'swarm' : undefined);
      registerMainSessionTools(
        smsCtx(svc, registry, im, { ...probeCtx, agentPresets: { defaultId: 'ptc', composedPreset } }),
        smsConfigProvider(dir),
      );
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { ctx: agentCtx, session: { header: {} } } }) as { error?: string; botId?: string; via?: string };
      expect(composedPreset).toHaveBeenCalledWith(agentCtx);
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_a');
      expect(res.via).toBe('preset');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('未命中且无默认 → 交互选择（候选含脱敏名与模式），按所选机器人投递', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti3-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      const asked: Array<{ agent?: unknown; questions: Array<{ id: string; options?: Array<{ label: string }> }> }> = [];
      stubProbe([
        { botId: 'wecom_a', agentPreset: 'swarm', appIdMasked: 'aibA••••1' },
        { botId: 'wecom_b', agentPreset: 'kanban-dt', appIdMasked: 'aibB••••2' },
      ]);
      const userQuestions = {
        async ask(req: { agent?: unknown; questions: Array<{ id: string; options?: Array<{ label: string }> }> }) {
          asked.push(req);
          return { answers: [{ id: 'im-bot', selected: ['aibB••••2·kanban-dt（wecom_b）'] }, { id: 'im-bot-default', selected: ['仅本次'] }] };
        },
      };
      registerMainSessionTools(smsCtx(svc, registry, im, { ...probeCtx, userQuestions }), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const EXEC = { agent: { id: 'agent-main', session: { header: { agentPreset: 'ptc' } } } };
      const res = await route.execute({ message: '/sms' }, EXEC) as { error?: string; botId?: string; via?: string; guidance?: string };
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_b');
      expect(res.via).toBe('interactive');
      expect(res.guidance).toContain('交互选定');
      expect(asked).toHaveLength(1);
      // GUI answerer 挂在 Agent-scoped waterfall：ask 必须带 live agent，否则 NO_PROVIDER 无人应答。
      expect(asked[0]!.agent).toBe(EXEC.agent);
      expect(asked[0]!.questions.map((q) => q.id)).toEqual(['im-bot', 'im-bot-default']);
      expect(asked[0]!.questions[0]!.options!.map((o) => o.label))
        .toEqual(['aibA••••1·swarm（wecom_a）', 'aibB••••2·kanban-dt（wecom_b）']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('header=ptc 但会话投影=swarm（会话内切模式）→ 以投影为准，命中 swarm 机器人不弹窗', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti5-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const sessionProjections = { stateOf: (_s: unknown, key: string) => (key === 'agentPreset' ? 'swarm' : undefined) };
      registerMainSessionTools(smsCtx(svc, registry, im, { ...probeCtx, sessionProjections }), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { session: { header: { agentPreset: 'ptc' } } } }) as { error?: string; botId?: string; via?: string };
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_a');
      expect(res.via).toBe('preset');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('引擎真相优先：composedPreset=swarm 时即使 header/投影都写 ptc 也命中 swarm 机器人', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti6-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const agentPresets = {
        composedPreset: (agentCtx: unknown) => (agentCtx === AGENT_CTX ? 'swarm' : undefined),
        defaultId: 'ptc',
      };
      const sessionProjections = { stateOf: () => 'ptc' };
      registerMainSessionTools(
        smsCtx(svc, registry, im, { ...probeCtx, agentPresets, sessionProjections }),
        smsConfigProvider(dir),
      );
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { ctx: AGENT_CTX, session: { header: { agentPreset: 'ptc' } } } }) as { error?: string; botId?: string; via?: string };
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_a');
      expect(res.via).toBe('preset');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('引擎读取抛错 → 降级到会话投影，不阻断投递', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti7-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const agentPresets = { composedPreset: () => { throw new Error('scope-broken'); }, defaultId: 'ptc' };
      const sessionProjections = { stateOf: () => 'swarm' };
      registerMainSessionTools(
        smsCtx(svc, registry, im, { ...probeCtx, agentPresets, sessionProjections }),
        smsConfigProvider(dir),
      );
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { ctx: {}, session: { header: { agentPreset: 'ptc' } } } }) as { error?: string; botId?: string; via?: string };
      expect(res.error).toBeUndefined();
      expect(res.botId).toBe('wecom_a');
      expect(res.via).toBe('preset');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('sms_send 失败返回不含 undefined 值（工具输出须过 lossless-JSON 校验）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsloss-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const userQuestions = { async ask() { const e = new Error('no answerer'); (e as never as { code: string }).code = 'NO_PROVIDER'; throw e; } };
      registerMainSessionTools(smsCtx(svc, registry, im, { ...probeCtx, userQuestions }), smsConfigProvider(dir));
      const tool = registry.find((t) => t.name === 'sms_send')!;
      const res = await tool.execute({ text: '正文', dm: false }, { agent: { session: { header: { agentPreset: 'ptc' } } } }) as Record<string, unknown>;
      expect(res.error).toBeTruthy();
      expect(Object.values(res).every((v) => v !== undefined)).toBe(true);
      expect(JSON.parse(JSON.stringify(res))).toEqual(res);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('ask 服务端拒绝（如 NO_PROVIDER）→ fail-closed 不投，错误原样透出', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsmulti4-'));
    try {
      const im = fakeIm2();
      const { svc } = await completedChain(dir);
      const registry: Tool[] = [];
      stubProbe([{ botId: 'wecom_a', agentPreset: 'swarm' }, { botId: 'wecom_b', agentPreset: 'kanban-dt' }]);
      const userQuestions = {
        async ask() { const e = new Error('no user-questions answerer accepted the request'); (e as never as { code: string }).code = 'NO_PROVIDER'; throw e; },
      };
      registerMainSessionTools(smsCtx(svc, registry, im, { ...probeCtx, userQuestions }), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms' }, { agent: { session: { header: { agentPreset: 'ptc' } } } }) as { error?: string };
      expect(res.error).toContain('未选择投递机器人');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('kanban_route intent 路径（蜂群模式）', () => {
  function setup(dir: string, acceptance = false, approvalAvailable = true, open = false, localWiki?: WikiVaultClient, remoteUnavailable = false) {
    if (acceptance) mkdirSync(join(dir, 'artifacts'));
    const admissionMode = open ? 'open' : acceptance ? 'acceptance' : 'closed';
    const svc = new KanbanService(new FileEventStore(dir), undefined,
      acceptance ? new PlanningScanJournal(join(dir, 'planning')) : undefined, undefined, () => admissionMode);
    const pages = new Map<string, string>();
    let loseResponse = false;
    let kbUnavailable = false;
    let readPathTransform = (path: string) => path;
    const ask = vi.fn(async () => ({ answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] }));
    const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
    const ctx = {
      get(key: string) {
        if (key === 'tools') return { register(def: { name?: string }): () => void { registry.push(def as never); return () => {}; } };
        if (key === 'kanban') return { service: svc };
        if (key === 'wiki') return { baseUrl: 'http://mock', search: async () => (remoteUnavailable || kbUnavailable) ? [] : [...pages.keys()].map(path => ({ path })), write: async (p: string, body: string) => {
          if (remoteUnavailable || kbUnavailable) throw new WikiError('kb-unreachable');
          pages.set(p, body);
          if (loseResponse) { loseResponse = false; throw new Error('response lost after checkpoint write'); }
          return { path: p }; },
          read: async (p: string) => {
            if (remoteUnavailable || kbUnavailable) throw new WikiError('kb-unreachable');
            if (!pages.has(p)) throw new WikiError('kb-rejected', 404);
            return { path: readPathTransform(p), rawMd: pages.get(p) };
          } };
        if (key === 'userQuestions' && acceptance && approvalAvailable) return { ask };
        return undefined;
      },
    } as unknown as Context;
    registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES }, contracts: { v2Admission: admissionMode } }) } as never,
      acceptance ? { contractArtifactStore: new FileContractArtifactStore(join(dir, 'artifacts')),
        localWikiUnavailable: () => kbUnavailable,
        localWikiClient: localWiki,
        ...(open ? { resolveV2Readiness: async request => ({
          policyDigest: request.policyDigest, approvalDigest: request.approvalDigest, artifactIdentity: request.artifactIdentity,
          currentArtifactDigest: request.artifactIdentity, checkedAt: request.requestedAt, expiresAt: request.requestedAt + 60_000,
          complete: true, missingCapabilities: [],
        }) } : {}),
      } : {});
    return { svc, registry, ask, pages, loseWriteResponse: () => { loseResponse = true; }, disableKb: () => { kbUnavailable = true; },
      setReadPathTransform: (transform: (path: string) => string) => { readPathTransform = transform; } };
  }
  const EXEC = { agent: {
    session: { header: { agentPreset: 'swarm', cwd: '/ws' } },
    ctx: {
      get(name: string) {
        if (name === 'tools') return { schemas: () => [] };
        if (name === 'agentPresets') return { list: async () => [
          { id: 'kanban-v' }, { id: 'kanban-p' }, { id: 'kanban-w' }, { id: 'kanban-d' },
          { id: 'kanban-pt' }, { id: 'kanban-dt' }, { id: 'swarm' },
        ] };
        return undefined;
      },
    },
  } };

  it("intent:'plan' 无前缀 message → 走 plan 分支（等价于 /plan:）", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent1-'));
    try {
      const { svc, registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '帮我做个登录页', intent: 'plan' }, EXEC) as { kind: string };
      expect(res.kind).toBe('plan');
      expect((await svc.snapshot()).chains.size).toBe(0); // 零副作用
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a KB URL outside the captured repository before reading it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-url-scope-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'restore-url-repo-')));
    try {
      const { svc, registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header, cwd: workspaceDir } } } };
      const result = await route.execute({
        message: '开工', intent: 'openspec',
        restoreRef: 'http://mock/#/page/projects/another-repo/checklists/other.md',
      }, exec) as { approved: boolean; reason?: string };
      expect(result).toMatchObject({ approved: false, reason: 'restore-ref-invalid' });
      expect((await svc.snapshot()).chains.size).toBe(0);
    } finally {
      planningBySession.clear();
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("intent 优先于 message 前缀：message='/plan: x' + intent:'learning' → learning 分支", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent2-'));
    try {
      const { svc, registry } = setup(dir);
      await svc.createChain({ title: '【需求】优化登录', ownerSessionId: 'session_main' }, 'human');
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/plan: x', intent: 'learning' }, EXEC) as { kind: string; brief?: string };
      expect(res.kind).toBe('learning');
      expect(res.brief).toContain('【需求】优化登录');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("intent:'learning' rest 传递：message='优化登录' ≡ '/learning 优化登录'", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent3-'));
    try {
      const { svc, registry } = setup(dir);
      await svc.createChain({ title: '【需求】优化登录', ownerSessionId: 'session_main' }, 'human');
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const viaIntent = await route.execute({ message: '优化登录', intent: 'learning' }, EXEC) as { kind: string; chainId?: string };
      expect(viaIntent.kind).toBe('learning');
      expect(viaIntent.chainId).toBeDefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('非法 intent → 回退 parsePrefix（普通消息 kind:none）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent4-'));
    try {
      const { registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '普通消息', intent: 'wat' }, EXEC) as { kind: string };
      expect(res.kind).toBe('none');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('description 含意图场景教学（intent 枚举 + 场景词）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent5-'));
    try {
      const { registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')! as unknown as { description: string };
      expect(route.description).toContain('intent');
      expect(route.description).toContain("'plan'");
      expect(route.description).toContain("'openspec'");
      expect(route.description).toContain("'learning'");
      expect(route.description).toContain("'send'");
      expect(route.description).toContain('swarm');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['content-change', 'lost-response'] as const)('retains a recoverable checkpoint after %s at the real registered start entry', async failure => {
    const dir = mkdtempSync(join(tmpdir(), 'planning-start-fault-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'planning-start-fault-repo-')));
    try {
      const { svc, registry, pages, ask, loseWriteResponse } = setup(dir, true);
      const route = registry.find(tool => tool.name === 'kanban_route')!;
      const save = registry.find(tool => tool.name === 'planning_checklist_save')!;
      const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header,
        id: 'registered-start-fault', cwd: workspaceDir, origin: 'user', delegationDepth: 0 } } } };
      await route.execute({ message: 'Docs', intent: 'plan' }, exec);
      const saved = await save.execute({ checklist: {
        requirementName: 'Docs', targetBranch: 'feature/docs',
        spec: { problem: 'Document behavior', solution: 'Write docs', user_stories: ['Read docs'], impl_decisions: [], testing: 'Review docs', out_of_scope: 'Code' },
        manifest: { repo: { localPath: workspaceDir, dirtyFiles: [] }, files: [] },
        clarifications: [{ q: 'Scope?', a: 'Documentation only' }], doubts: [],
        sources: [{ type: '其他', url: '', note: 'User request' }], prdCollection: [], tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
      } }, exec) as { ref: string };
      if (failure === 'lost-response') loseWriteResponse();
      else ask.mockImplementationOnce(async () => {
        const current = extractChecklistJson(pages.get(saved.ref)!)!;
        current.spec.testing = 'Externally revised while the card was open';
        pages.set(saved.ref, formatChecklistBody(current));
        return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] };
      });
      OPENSPEC_FIRST_CARD.timeoutMs = 0;
      const first = await route.execute({ message: '确认开工', intent: 'openspec' }, exec) as { approved?: boolean; reason?: string };
      expect(first.approved).toBe(false);
      expect((await svc.snapshot()).chains.size).toBe(0);
      expect(ask).toHaveBeenCalledTimes(1);
      if (failure === 'content-change') {
        expect(first.reason).toBe('planning-start-stale');
        expect(extractChecklistJson(pages.get(saved.ref)!)?.status).toBe('draft');
        expect(extractChecklistJson(pages.get(saved.ref)!)?.spec.testing).toContain('Externally revised');
      } else {
        expect(first.reason).toContain('response lost');
        planningBySession.clear();
        const restored = await route.execute({ message: '开工', intent: 'openspec' }, exec) as { approved?: boolean };
        expect(restored.approved).toBe(true);
        expect((await svc.snapshot()).chains.size).toBe(1);
        expect(ask).toHaveBeenCalledTimes(1);
      }
    } finally { planningBySession.clear(); rmSync(workspaceDir, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
  });

  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, { timeoutMs: 120_000, pollIntervalMs: 1_000 }); }); // 防线D 注入短超时后恢复默认

  it('uses the local KB consistently when save falls back from remote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'local-kb-start-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'local-kb-repo-')));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
        { cwd: workspaceDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-b', 'main');
      writeFileSync(join(workspaceDir, 'package.json'), '{"scripts":{"test":"vitest run"}}\n');
      git('add', 'package.json');
      git('commit', '-m', 'Initial runner');
      const remotePages = new Map<string, string>();
      const localPages = new Map<string, string>();
      const localWiki = {
        write: vi.fn(async (path: string, body: string) => { localPages.set(path, body); return { path }; }),
        read: vi.fn(async (path: string) => ({ path, rawMd: localPages.get(path)! })),
        search: vi.fn(async () => [...localPages.keys()].map(path => ({ path }))),
      } as unknown as WikiVaultClient;
      const { svc, registry, ask } = setup(dir, true, true, false, localWiki, true);
      const route = registry.find(tool => tool.name === 'kanban_route')!;
      const save = registry.find(tool => tool.name === 'planning_checklist_save')!;
      const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header,
        id: 'local-kb-owner', cwd: workspaceDir, origin: 'user', delegationDepth: 0 } } } };
      await route.execute({ message: '本地 KB 验证', intent: 'plan' }, exec);
      const saved = await save.execute({ requirementName: '本地 KB 验证', draft: {
        problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't',
        docsOnly: true, sources: [{ type: '其他', url: '', note: '无来源原因' }], prdCollection: [],
        clarifications: [{ q: '目的?', a: '完整决策正文：采用方案 A，字段名 foo' }],
        targetBranch: 'main',
      } }, exec) as { ok: boolean; ref: string; source: string; kbBackend?: string; remotePending?: boolean };
      expect(saved).toMatchObject({ ok: true, source: 'kb', kbBackend: 'local', remotePending: true });
      expect(saved.ref.startsWith('wiki/queries/checklists/')).toBe(true);
      expect(localPages.has(saved.ref)).toBe(true);
      expect(remotePages.size).toBe(0);
      planningBySession.clear();
      OPENSPEC_FIRST_CARD.timeoutMs = 0;
      const opened = await route.execute({ message: '开工', intent: 'openspec', restoreRef: saved.ref }, exec) as { approved: boolean; reason?: string; chainId: string };
      expect(opened.approved, opened.reason).toBe(true);
      expect((await svc.snapshot()).chains.size).toBe(1);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(localPages.get(saved.ref)).toContain('startApprovalRef');
      expect(remotePages.size).toBe(0);
    } finally {
      planningBySession.clear();
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it.each(['advanced', 'changed-during-confirmation', 'cancelled', 'approval-unavailable', 'permission-changed', 'prd-gap', 'temporary', 'open', 'runner-unavailable', 'dirty-change', 'restore-url', 'restore-readback-url', 'restore-path-mismatch'] as const)(
    'routes the semantic draft through the registered save and start tools: %s', async scenario => {
      const dir = mkdtempSync(join(tmpdir(), 'semantic-planning-'));
      const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'semantic-repo-')));
      let tempRef: string | undefined;
      try {
        const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
          { cwd: workspaceDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        git('init', '-b', 'main');
        writeFileSync(join(workspaceDir, 'package.json'), '{"scripts":{"test":"vitest run"}}\n');
        git('add', 'package.json');
        git('commit', '-m', 'Initial runner');
        const initialSha = git('rev-parse', 'HEAD');
        const advance = () => git('commit', '--allow-empty', '-m', 'Unrelated repository update');
        const { svc, registry, ask, pages, disableKb, setReadPathTransform } = setup(dir, true, scenario !== 'approval-unavailable', scenario === 'open');
        const route = registry.find(tool => tool.name === 'kanban_route')!;
        const save = registry.find(tool => tool.name === 'planning_checklist_save')!;
        let presetAvailable = true;
        const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header,
          id: `semantic-planning-owner-${scenario}`, cwd: workspaceDir, origin: 'user', delegationDepth: 0 } },
          ctx: { get(key: string) {
            if (key === 'agentPresets' && !presetAvailable) return { list: async () => [{ id: 'swarm' }] };
            return EXEC.agent.ctx.get(key);
          } } } };
        const requirementName = '登录超时提示';
        const prdUrl = 'https://docs.example.test/login';
        const designDecisions = ['超时弹窗保留输入，用户可重试。'];
        const draft = {
          problem: '用户需要知道登录已超时。', solution: '在登录状态提示超时。', outOfScope: '认证协议变更',
          acceptance: ['超时显示可重试提示', '成功登录不显示超时提示'],
          ...(scenario === 'temporary' ? {} : { designDecisions }),
          testing: '复用现有 Vitest，覆盖成功和超时。',
          ...(scenario === 'runner-unavailable' ? {
            runnerUnavailable: { reason: 'No safe runnable verification method was established in clarification.',
              evidence: ['package.json#scripts.test is present but its scope was not verified'] },
          } : {
            existingRunner: { runner: 'vitest', command: ['npm', 'test'], source: 'package.json#scripts.test',
              testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'] },
          }),
          sources: [{ type: '其他', url: prdUrl, note: '登录状态需求' }],
          prdCollection: [{ url: prdUrl, status: scenario === 'prd-gap' ? 'blocked' : 'collected',
            summary: '登录状态章节', ...(scenario === 'prd-gap' ? { blockedReason: '关键边界未读' } : {}) }],
          clarifications: [{ q: '超时时如何处理？', a: '保留输入，允许重试。' }],
          findings: [{ question: '如何测试？', conclusion: '复用测试脚本',
            evidence: [{ path: 'package.json', lines: '1', excerpt: '{"scripts":{"test":"vitest run"}}' }] }],
          fileBaselinePaths: ['package.json'],
        };
        await route.execute({ message: requirementName, intent: 'plan' }, exec);
        if (scenario === 'temporary') disableKb();
        if (scenario === 'advanced') {
          await expect(save.execute({ requirementName: '', draft }, exec)).rejects.toThrow('requirementName');
        }
        const saved = await save.execute({ requirementName, draft: scenario === 'advanced' ? JSON.stringify(draft) : draft }, exec) as { ref: string; source: string };
        expect(ask).not.toHaveBeenCalled();
        if (scenario === 'temporary') {
          expect(saved).toMatchObject({ source: 'temp', kbWriteFailed: true });
          tempRef = saved.ref;
        } else {
          expect(saved.ref).toMatch(/\/登录超时提示\.md$/);
          expect(saved.source).toBe('kb');
          const stored = extractChecklistJson(pages.get(saved.ref)!)!;
          expect(scenario === 'runner-unavailable' ? stored.policyCandidate?.repo.baselineSha : stored.policyCandidate?.repo.baselineSha ?? undefined)
            .toBe(scenario === 'runner-unavailable' ? undefined : initialSha);
          expect(stored.manifest.repo.localPath).toBe(workspaceDir);
          expect(stored.executionContract).toBeUndefined();
          expect((await save.execute({ requirementName, draft }, exec) as { ref: string }).ref).toBe(saved.ref);
        }
        if (scenario === 'advanced') advance();
        if (scenario === 'dirty-change') writeFileSync(join(workspaceDir, 'package.json'), '{"scripts":{"test":"vitest run"}}\n\n');
        if (scenario === 'changed-during-confirmation') ask.mockImplementationOnce(async () => {
          advance();
          return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] };
        });
        if (scenario === 'permission-changed') ask.mockImplementationOnce(async () => {
          presetAvailable = false;
          return { answers: [{ id: 'planning-policy-approval', selected: ['确认清单并开工'] }] };
        });
        if (scenario === 'cancelled') ask.mockImplementationOnce(async () =>
          ({ answers: [{ id: 'planning-policy-approval', selected: ['取消并保留草稿'] }] }));
        if (scenario === 'restore-readback-url') setReadPathTransform(path => `http://mock/#/page/${encodeURI(path)}`);
        if (scenario === 'restore-path-mismatch') setReadPathTransform(path => path.replace(/[^/]+$/, 'other.md'));
        planningBySession.clear();
        OPENSPEC_FIRST_CARD.timeoutMs = 0;
        const request = { message: '开工', intent: 'openspec',
          restoreRef: scenario === 'restore-url' || scenario === 'restore-readback-url'
            ? `http://mock/#/page/${encodeURI(saved.ref)}` : saved.ref };
        const first = await route.execute(request, exec) as { approved: boolean; chainId: string; specCardId: string; reason?: string };
        if (scenario !== 'advanced' && scenario !== 'temporary' && scenario !== 'open'
          && scenario !== 'restore-url' && scenario !== 'restore-readback-url') {
          const reasons = { 'changed-during-confirmation': 'planning-start-stale', cancelled: 'declined',
            'approval-unavailable': 'confirmation-service-unavailable', 'permission-changed': 'planning-start-stale', 'prd-gap': 'checklist-invalid',
            'runner-unavailable': 'planning-method-unresolved', 'dirty-change': 'planning-dirty-state-changed',
            'restore-path-mismatch': 'checklist-readback-path-mismatch' };
          expect(first).toMatchObject({ approved: false, reason: reasons[scenario] });
          expect((await svc.snapshot()).chains.size).toBe(0);
          expect(ask).toHaveBeenCalledTimes(scenario === 'prd-gap' || scenario === 'approval-unavailable'
            || scenario === 'runner-unavailable' || scenario === 'dirty-change' || scenario === 'restore-path-mismatch' ? 0 : 1);
          expect(extractChecklistJson(pages.get(saved.ref)!)?.status).toBe('draft');
          return;
        }
        expect(first.approved, first.reason).toBe(true);
        expect((await svc.snapshot()).specCards.get(first.specCardId)?.baselineSha).toBe(git('rev-parse', 'HEAD'));
        expect(ask.mock.calls).toHaveLength(1);
        const target = { kind: 'orchestration' as const, chainId: first.chainId, phase: 'p' as const };
        const round = await svc.openRuntimeRound(target);
        const attempt = await svc.reserveRuntimeAttempt(target, round.id);
        await svc.activateRuntimeAttempt(attempt, 1, 1, 0, new AbortController().signal,
          { roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [] });
        const requestBinding = { chainId: first.chainId, phase: 'p' as const, phaseRevision: 1, createRequestId: 'create-p', callId: 'call-p' };
        const admission = await svc.issuePhaseCardAdmission(requestBinding);
        const realTask = await svc.createPhaseTask({ ...requestBinding, admission, title: 'Plan the approved requirement' }, 'v');
        await svc.settleRuntimeAttempt(attempt, 'success');
        const view = buildSpecCardTools(svc, () => ({ actor: 'p', boundTaskId: realTask.id })).find(tool => tool.name === 'spec_card_view')!;
        const result = await (view.execute as Function)({ cardId: first.specCardId });
        expect(result.planningChecklist).toMatchObject({ requirementName,
          spec: { impl_decisions: scenario === 'temporary' ? [] : designDecisions, user_stories: draft.acceptance, testing: draft.testing },
          sources: draft.sources, prdCollection: draft.prdCollection, clarifications: draft.clarifications,
          manifest: { findings: draft.findings }, tddPlan: { existingRunner: (draft as { existingRunner?: unknown }).existingRunner },
          policyCandidate: { dependencyGrants: [], environmentEffects: [] },
        });
        planningBySession.clear();
        expect(await route.execute(request, exec)).toMatchObject({ approved: true, chainId: first.chainId });
        expect((await svc.snapshot()).chains.size).toBe(1);
        expect(ask).toHaveBeenCalledTimes(1);
      } finally {
        planningBySession.clear();
        if (tempRef) rmSync(tempRef, { force: true });
        rmSync(dir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

  it("intent:'openspec' 全链路：plan → checklist_save → 建链 executing（合成消息必达 handleOpenspecRoute）", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent6-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'intent6-workspace-')));
    try {
      const { svc, registry, ask } = setup(dir, true);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const save = registry.find((t) => t.name === 'planning_checklist_save')!;
      const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header, id: 'session-real-main-integration', cwd: workspaceDir } } } };
      // 1) intent:'plan' 捕获规划上下文（workspaceDir 指向现存测试目录）
      const plan = await route.execute({ message: '帮我做个登录页', intent: 'plan' }, exec) as { kind: string };
      expect(plan.kind).toBe('plan');
      // 2) 保存清单（localPath 与捕获工作区一致）
      await save.execute({ checklist: {
        requirementName: '优化登录',
        targetBranch: 'feature/login',
        spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        manifest: { repo: { localPath: workspaceDir, dirtyFiles: [] }, files: [] },
        clarifications: [{ q: '目的?', a: 'A' }], doubts: [],
        sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
        tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
      } }, exec);
      expect(ask).not.toHaveBeenCalled();
      planningBySession.delete('session_main');
      // 3) intent:'openspec' + raw words message（无前缀）→ 合成 '/openspec: …' 必须进 handleOpenspecRoute
      //（防线D：无 V 建卡 → 注入短超时快速 pending，不挂测试）
      OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const [res, duplicate] = await Promise.all([
        route.execute({ message: '确认开工', intent: 'openspec' }, exec),
        route.execute({ message: '确认开工', intent: 'openspec' }, exec),
      ]) as Array<{ kind: string; approved?: boolean; chainId?: string; reason?: string; guidance?: string }>;
      expect(res.kind).toBe('openspec');
      expect(res.approved).toBe(true);
      expect(duplicate.chainId).toBe(res.chainId);
      expect(ask).toHaveBeenCalledTimes(1);
      planningBySession.delete('session_main');
      const recovered = await route.execute({ message: '开工', intent: 'openspec' }, exec) as { approved?: boolean; chainId?: string };
      expect(recovered).toMatchObject({ approved: true, chainId: res.chainId });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(res.guidance).not.toContain('提醒用户'); // swarm 会话建链 guidance 走确认闸形态，不教旧命令
      const state = await svc.snapshot();
      expect(state.chains.size).toBe(1);
      expect(state.chains.get(res.chainId!)!.status).toBe('executing');
      expect(state.chains.get(res.chainId!)!.ownerSessionId).toBe('session-real-main-integration');
    } finally {
      planningBySession.delete('session_main');
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('plan 分支记录 mode：intent → swarm；前缀 → prefix（Task 4 flowMode 数据源）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent6-'));
    try {
      const { registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      await route.execute({ message: '做个登录页', intent: 'plan' }, EXEC);
      expect(planningBySession.get('session_main')?.mode).toBe('swarm');
      await route.execute({ message: '/plan: 另一个需求' }, EXEC);
      expect(planningBySession.get('session_main')?.mode).toBe('prefix');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});

describe('kanban_route send 自由投递三岔', () => {
  it('rest 非链意图 → mode free + guidance（kanban_show 基准 + sms_send 出口 + 红线分界）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsf1-'));
    try {
      const { svc } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, undefined), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '/sms 总结一下当前进度' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; mode?: string; dm?: boolean; guidance?: string };
      expect(res.kind).toBe('send');
      expect(res.mode).toBe('free');
      expect(res.dm).toBe(false);
      expect(res.guidance).toContain('kanban_show');
      expect(res.guidance).toContain('sms_send');
      expect(res.guidance).toContain('链完成/阻塞汇报正文由系统渲染');
      // dm=false 文案：不得诱导照抄字面值，私聊语义时显式教改传 dm: true
      expect(res.guidance).toContain('dm: false');
      expect(res.guidance).toContain('改传 dm: true');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('-s 剥离 → dm:true 透传 guidance；链 id rest 仍走既有完成汇报（先链后自由）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsf2-'));
    try {
      const im = { calls: [] as Array<{ botId: string; targetId: string; text: string }>, async send(botId: string, targetId: string, text: string) { this.calls.push({ botId, targetId, text }); return { sent: true }; }, async listBots() { return [{ botId: 'wecom_a', channel: 'wecom' }]; }, async listTargets() { return [{ targetId: 'tgt_g', kind: 'group', route: {} }, { targetId: 'u1', kind: 'user', route: {} }]; } };
      const { svc, chainId } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, im), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const free = await route.execute({ message: '/sms 发私聊 -s' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; mode?: string; dm?: boolean; guidance?: string };
      expect(free.mode).toBe('free');
      expect(free.dm).toBe(true);
      expect(free.guidance).toContain('dm: true'); // dm=true 文案：目标已确定，不再教 dm 切换
      expect(free.guidance).not.toContain('改传');
      const done = await route.execute({ message: `/sms ${chainId}` }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; mode?: string };
      expect(done.mode).toBeUndefined(); // 既有完成汇报路径，不带 mode
      expect(im.calls).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('蜂群 intent:\'send\' 与前缀路径同构（自由投递走同一三岔）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smsf3-'));
    try {
      const { svc } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, undefined), smsConfigProvider(dir));
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const res = await route.execute({ message: '把当前进度发到群', intent: 'send' }, { agent: { session: { header: { agentPreset: 'swarm' } } } }) as { kind: string; mode?: string; dm?: boolean };
      expect(res.kind).toBe('send');
      expect(res.mode).toBe('free');
      expect(res.dm).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('sms_send 工具', () => {
  function smsTool(registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>) {
    return registry.find((t) => t.name === 'sms_send')! as unknown as { execute(args: { text: string; dm?: boolean }): Promise<{ kind: string; error?: string; guidance?: string; botId?: string; targetId?: string }> };
  }
  it('群投递成功 / 私聊投递成功 / text 校验 throw / 缺插件返回安装指引', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smss1-'));
    try {
      const im = { calls: [] as Array<{ botId: string; targetId: string; text: string }>, async send(botId: string, targetId: string, text: string) { this.calls.push({ botId, targetId, text }); return { sent: true }; }, async listBots() { return [{ botId: 'wecom_a', channel: 'wecom' }]; }, async listTargets() { return [{ targetId: 'tgt_g', kind: 'group', route: {} }, { targetId: 'u1', kind: 'user', route: {} }]; } };
      const { svc } = await completedChain(dir);
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      registerMainSessionTools(smsCtx(svc, registry, im), smsConfigProvider(dir));
      const t = smsTool(registry);
      const g = await t.execute({ text: '进度总结正文' });
      expect(g.botId).toBe('wecom_a');
      expect(g.targetId).toBe('tgt_g');
      const dm = await t.execute({ text: '私聊正文', dm: true });
      expect(dm.targetId).toBe('u1');
      await expect(t.execute({ text: '   ' })).rejects.toThrow(/text required/);
      await expect(t.execute({ text: 'x'.repeat(4001) })).rejects.toThrow(/4000/);
      const none = mkdtempSync(join(tmpdir(), 'smss2-'));
      try {
        const { svc: svc2 } = await completedChain(none);
        const reg2: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
        registerMainSessionTools(smsCtx(svc2, reg2, undefined), smsConfigProvider(none));
        const missing = await smsTool(reg2).execute({ text: '正文' });
        expect(missing.error).toContain('dsh-im-not-installed');
        expect(missing.guidance).toContain('安装并启用 @xmanrui/dsh-im');
      } finally { rmSync(none, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


describe('main-session waiver cancellation', () => {
  it('main-session waiver cancels only its archived rework and follow-up agents after service success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-http-waive-cancel-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');
      const p = await svc.createTask({ chainId: chain.id, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
      await svc.claimTask(p.id, 'system');
      await svc.completeTask(p.id, { summary: 'plan', metadata: { artifacts_path: '/x/plan', pt_decision: { needed: true, reason: 'r' } }, completedAt: Date.now() }, 'p', { boundTaskId: p.id });

      const pendingReview = await svc.createTask({ chainId: chain.id, title: 'pending review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const unrelatedRework = await svc.createReworkTask({ sourceTaskId: p.id, reviewTaskId: pendingReview.id, reason: 'unrelated' }, 'system');
      const cancelled: string[] = [];
      const agentTasks = new Map([unrelatedRework].map((task) => [
        'kbn-' + task.id,
        { cancel: async (reason: string) => {
          const state = await svc.snapshot();
          expect(state.tasks.get(task.id)?.status).toBe('archived');
          expect(reason).toBe('waived-rework-closed');
          cancelled.push(task.id);
        } },
      ]));
      const agents = { get: (id: string) => agentTasks.get(id) };
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      const ctx = { get(key: string) {
        if (key === 'tools') return { register(tool: unknown) { registry.push(tool as never); return () => {}; } };
        if (key === 'kanban') return { service: svc };
        if (key === 'agents') return agents;
        return undefined;
      } } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const tool = registry.find(t => t.name === 'kanban_waive_review')!;

      await expect(tool.execute({ taskId: pendingReview.id, reason: 'not failed yet' })).rejects.toThrow();
      expect(cancelled).toEqual([]);

      const review = await svc.createTask({ chainId: chain.id, title: 'failed review', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const issues = [{ severity: 'high' as const, title: 'x', detail: 'y', refs: ['1.1'], resolved: false }];
      await svc.recordReview(review.id, p.id, { verdict: 'fail', issues }, 'system');
      const cycle = await svc.createReworkCycle({
        sourceTaskId: p.id, reviewTaskId: review.id, reason: 'review failed', issues,
        followup: { title: 'follow-up review', assignee: 'pt', mode: 'review-plan', body: 'recheck' },
      }, 'system');
      expect(cycle).not.toBeNull();
      for (const task of [cycle!.rework, cycle!.review]) {
        agentTasks.set('kbn-' + task.id, { cancel: async (reason: string) => {
          const state = await svc.snapshot();
          expect(state.tasks.get(task.id)?.status).toBe('archived');
          expect(reason).toBe('waived-rework-closed');
          cancelled.push(task.id);
        } });
      }

      await svc.claimTask(cycle!.rework.id, 'system');
      await tool.execute({ taskId: review.id, reason: 'accept original plan' }, { agent: { session: { header: { agentPreset: 'swarm' } } } });
      expect(cancelled).toEqual([cycle!.rework.id, cycle!.review.id]);
      expect((await svc.snapshot()).tasks.get(unrelatedRework.id)?.status).toBe('todo');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});
