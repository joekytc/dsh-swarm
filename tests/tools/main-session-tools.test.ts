import { describe, it, expect, vi, afterEach } from 'vitest';
import { runtimeControlFor } from '../../src/services/runtime-control.js';
import { RuntimeUserInputEvidence } from '../../src/services/runtime-user-input.js';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope } from '@deepseek-ai/dsh-scope';
import { planningBySession, registerMainSessionTools, registerPlanningChildToolScope } from '../../src/tools/main-session-tools.js';
import { OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { seedControlledV2Chain } from '../helpers/v2-admission-fixture.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { WikiError } from '../../src/wiki/wiki-vault-client.js';
import { LocalWikiClient } from '../../src/wiki/local-kb-client.js';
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
      // Hosts that still expose the PTC transport must be switched to native for
      // the restricted child; hosts that dropped PTC (dsh-tools 0.2.2-rc.5+) have
      // no run_code to leak in the first place.
      const hostHasPtc = root.tools.schemas(child).some(schema => schema.name === 'run_code');
      if (hostHasPtc) expect(hostHasPtc).toBe(true);
      registerPlanningChildToolScope(host as never);
      listeners[0]?.({ agent: child });
      expect(root.tools.schemas(child).map(schema => schema.name)).toContain('read');
      expect(root.tools.schemas(child).map(schema => schema.name)).not.toContain('run_code');
      if (hostHasPtc) {
        const result = await root.tools.execute({ callId: 'native-read' as never, name: 'read', arguments: {}, agent: child as never, signal: new AbortController().signal });
        expect(result.isError).toBeFalsy();
      }
      expect(root.tools.schemas().map(schema => schema.name)).not.toContain('read');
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
      // Read-only kanban is main-session-only too: it must never reach the shared
      // registry, or presets outside swarm/ptc/kanban-* (the host's own `cordis`)
      // would see tools whose identity check always fails closed.
      for (const name of ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_comment']) {
        expect(globalTools.has(name), name).toBe(false);
        expect(scopedTools.has(name), name).toBe(true);
        expect(roleTools.has(name), name).toBe(false);
      }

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

  it('kanban_route: KB 检索失败/超时 → checklist-search-unavailable，不误报 no-checklist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mst-search-fail-'));
    try {
      const svc = new KanbanService(new FileEventStore(dir));
      const registry: Array<{ name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }> = [];
      let calls = 0;
      const ctx = {
        get(key: string) {
          if (key === 'tools') return { register(def: { name?: string }) { registry.push(def as never); return () => {}; } };
          if (key === 'kanban') return { service: svc };
          if (key === 'wiki') return { search: async () => { calls += 1; throw new Error('kb-timeout'); } };
          return undefined;
        },
      } as unknown as Context;
      registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      planningBySession.delete('session_main');
      const res = await route.execute({ message: '/openspec: 确认' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/ws/x' } } } }) as {
        reason?: string; recovery?: string; checklistCandidates?: unknown[]; guidance?: string;
      };
      expect(res.reason).toBe('checklist-search-unavailable');
      expect(res.recovery).toBe('retry');
      expect(res.checklistCandidates).toEqual([]);
      expect(res.guidance).toContain('不要重建');
      expect(calls).toBe(2);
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
      const store = new FileEventStore(dir);
      const chain = await seedControlledV2Chain(store, { id: 'ch_sms_blocked', title: '【需求】阻塞链', ownerSessionId: 's' });
      const svc = new KanbanService(store);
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

  it('keeps interleaved top-level planning contexts separate through save and teardown', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'planning-isolation-')));
    const local = new LocalWikiClient(join(dir, 'local'));
    const writeLocal = vi.spyOn(local, 'write');
    const { registry, ask, pages } = setup(dir, true, true, false, local as unknown as WikiVaultClient);
    const route = registry.find(tool => tool.name === 'kanban_route')!;
    const save = registry.find(tool => tool.name === 'planning_checklist_save')!;
    const session = (id: string) => {
      const cwd = join(dir, id);
      mkdirSync(cwd);
      execFileSync('git', ['init', '-b', 'main'], { cwd });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'initial'], { cwd });
      return { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header, id, cwd, origin: 'user', delegationDepth: 0 } } } };
    };
    const first = session('first-owner');
    const second = session('second-owner');
    try {
      await route.execute({ message: 'first', intent: 'plan' }, first);
      await route.execute({ message: '/plan: second' }, second);
      const args = { requirementName: 'first', draft: {
        problem: 'p', solution: 's', outOfScope: 'o', acceptance: ['u'], testing: 't', docsOnly: true,
        sources: [{ type: '其他', url: '', note: '无来源原因' }], prdCollection: [],
        clarifications: [{ q: '目的?', a: '完整决策正文：采用方案 A，字段名 foo' }], targetBranch: 'main',
      } };
      const result = await save.execute(args, first) as { ref: string };
      expect(result).toMatchObject({ ok: true, repoPath: first.agent.session.header.cwd, nextStep: expect.anything() });
      expect(planningBySession.get('second-owner')).toMatchObject({ workspaceDir: second.agent.session.header.cwd, checklist: null, mode: 'prefix' });
      planningBySession.delete('second-owner');
      expect(planningBySession.get('first-owner')).toMatchObject({ checklistRef: result.ref, mode: 'swarm' });
      const original = pages.get(result.ref)!;
      pages.set(result.ref, 'changed by another writer');
      await expect(save.execute(args, first)).rejects.toThrow(/draft-write-conflict/);
      expect(writeLocal).not.toHaveBeenCalled();
      expect(pages.get(result.ref)).toBe('changed by another writer');
      pages.set(result.ref, original);
      await expect(save.execute(args, first)).resolves.toMatchObject({ ref: result.ref, kbBackend: 'remote' });
      expect(ask).not.toHaveBeenCalled();
    } finally {
      planningBySession.delete('first-owner');
      planningBySession.delete('second-owner');
      rmSync(dir, { recursive: true, force: true });
    }
  });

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

  it('kanban_route 描述把「讨论需求实现」与中途出现的开发动作归到 intent=plan', () => {
    const dir = mkdtempSync(join(tmpdir(), 'route-description-'));
    try {
      const { registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      expect(route.description).toContain('discuss how to implement');
      expect(route.description).toContain('mid-conversation');
      expect(route.description).toContain("intent='plan'");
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
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("intent 优先于 message 前缀：message='/plan: x' + intent:'learning' → learning 分支", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent2-'));
    try {
      const { svc, registry } = setup(dir);
      await seedControlledV2Chain((svc as unknown as { store: FileEventStore }).store, { id: 'ch_intent_learning', title: '【需求】优化登录', ownerSessionId: 'session_main' });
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
      await seedControlledV2Chain((svc as unknown as { store: FileEventStore }).store, { id: 'ch_intent_learning', title: '【需求】优化登录', ownerSessionId: 'session_main' });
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

  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, { timeoutMs: 120_000, pollIntervalMs: 1_000 }); }); // 防线D 注入短超时后恢复默认

  it('guides main recovery without replaying writes or treating failed reads as empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'main-recovery-'));
    try {
      const { svc, registry } = setup(dir);
      const tool = (name: string) => registry.find(t => t.name === name)!;
      const reopen = vi.spyOn(svc, 'reopenChain').mockRejectedValueOnce(new Error('response lost'));
      const waive = vi.spyOn(svc, 'waiveReview');
      const role = { agent: { session: { header: { agentPreset: 'kanban-d' } } } };
      const args = { chainId: 'ch_1', reason: 'verified' };
      await expect(tool('kanban_reopen_chain').execute(args, role)).rejects.toThrow(/permission denied.*主会话.*停止/);
      expect(reopen).not.toHaveBeenCalled();
      await expect(tool('kanban_reopen_chain').execute(args, EXEC)).rejects.toThrow(/response lost.*结果未知.*kanban_chain.*blocked.*停止/);
      expect(reopen).toHaveBeenCalledTimes(1);
      await expect(tool('kanban_waive_review').execute({ taskId: 't_bad', reason: 'audit' }, EXEC))
        .rejects.toThrow(/unknown review task.*kanban_show.*最新.*failed.*gave-up.*返工/);
      expect(waive).not.toHaveBeenCalled();
      await expect(tool('kanban_show').execute({ taskId: 't_bad' }, EXEC)).rejects.toThrow(/unknown task.*kanban_list.*停止/);
      await expect(tool('kanban_chain').execute({ chainId: args.chainId }, EXEC)).rejects.toThrow(/unknown chain.*chainId.*停止/);
      vi.spyOn(svc, 'snapshot').mockRejectedValueOnce(new Error('store offline'));
      await expect(tool('kanban_list').execute({}, EXEC)).rejects.toThrow(/store offline.*查询.*恢复.*停止/);
      await expect(tool('kanban_list').execute({}, EXEC)).resolves.toMatchObject({ total: 0 });
      expect(svc.snapshotSync().events).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires current owner RPC and explains continuation failures without replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'continue-recovery-'));
    try {
      const { svc, registry } = setup(dir);
      const tool = registry.find(t => t.name === 'kanban_continue')!;
      const exec = { callId: 'call', agent: { session: { header: { id: 'owner', agentPreset: 'swarm' } } } };
      await expect(tool.execute({}, exec)).rejects.toThrow(/permission denied.*用户.*\/kanban-continue.*停止/);
      vi.spyOn(RuntimeUserInputEvidence.prototype, 'resolve').mockReturnValue({ sessionId: 'owner', rpcId: 'rpc', messageId: 'msg',
        toolName: 'kanban_continue', callId: 'call', target: { kind: 'task', chainId: 'ch_1', taskId: 't_1' }, expectedInterruptionId: 'i_1' });
      const run = vi.spyOn(runtimeControlFor(svc), 'continueFromMainUser');
      for (const [code, hint] of [['real-blocker', /人工.*依赖/], ['activity-unknown', /旧.*停止/], ['stale-interruption', /kanban_show.*中断/], ['terminal-target', /终态.*停止/]] as const) {
        run.mockResolvedValueOnce({ ok: false, code, detail: 'original' });
        await expect(tool.execute({}, exec)).resolves.toMatchObject({ ok: false, code, detail: 'original', guidance: expect.stringMatching(hint) });
      }
      expect(run).toHaveBeenCalledTimes(4);
    } finally { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    { title: 'uses the local KB consistently when save falls back from remote', lostResponse: false },
    { title: 'reconciles a lost approval response against the persisted chain before replay', lostResponse: true },
  ])('$title', async ({ lostResponse }) => {
    const dir = mkdtempSync(join(tmpdir(), 'local-kb-start-'));
    const owner = `local-kb-owner-${lostResponse}`;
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
        id: owner, cwd: workspaceDir, origin: 'user', delegationDepth: 0 } } } };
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
      planningBySession.delete(owner);
      OPENSPEC_FIRST_CARD.timeoutMs = 0;
      const approve = svc.approveSpecCard.bind(svc);
      const writes = vi.spyOn(svc, 'approveSpecCard');
      if (lostResponse) {
        writes.mockImplementationOnce(async (...args) => {
          await approve(...args);
          throw new Error('approval response lost');
        });
        await expect(route.execute({ message: '开工', intent: 'openspec', restoreRef: saved.ref }, exec))
          .rejects.toThrow(/approval response lost.*结果未知.*kanban_chain.*ch_.*停止/);
        const [chain] = [...svc.snapshotSync().chains.values()];
        expect(svc.snapshotSync().specCards.get(chain!.specCardId!)?.status).toBe('approved');
        expect(writes).toHaveBeenCalledTimes(1);
        const read = registry.find(tool => tool.name === 'kanban_chain')!;
        await expect(read.execute({ chainId: chain!.id }, exec)).resolves.toMatchObject({ chain: { id: chain!.id } });
      }
      const opened = await route.execute({ message: '开工', intent: 'openspec', restoreRef: saved.ref }, exec) as { approved: boolean; reason?: string; chainId: string };
      expect(opened.approved, opened.reason).toBe(true);
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await svc.snapshot()).chains.size).toBe(1);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(localPages.get(saved.ref)).toContain('startApprovalRef');
      expect(remotePages.size).toBe(0);
    } finally {
      planningBySession.delete(owner);
      rmSync(dir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it.each(['container-relative', 'container-per-repo', 'container-partial', 'container-move', 'container', 'container-url', 'container-search', 'advanced', 'changed-during-confirmation', 'cancelled', 'approval-unavailable', 'permission-changed', 'prd-gap', 'temporary', 'open', 'runner-unavailable', 'dirty-change', 'restore-url', 'restore-readback-url', 'restore-path-mismatch'] as const)(
    'routes the semantic draft through the registered save and start tools: %s', async scenario => {
      const dir = mkdtempSync(join(tmpdir(), 'semantic-planning-'));
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'semantic-repo-')));
      const partial = scenario === 'container-partial';
      const moving = partial || scenario === 'container-move';
      const localPerRepo = scenario === 'container-per-repo';
      const relativeRepos = scenario === 'container-relative';
      const container = relativeRepos || moving || localPerRepo || scenario === 'container' || scenario === 'container-url' || scenario === 'container-search';
      const workspaceDir = container ? join(root, 'z-primary') : root;
      const sibling = join(root, 'a-additional');
      const destinations = ['.worktree/z-primary-dual', '.worktree/dev_demo/a-additional'];
      if (container) mkdirSync(workspaceDir);
      let tempRef: string | undefined;
      try {
        const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
          { cwd: workspaceDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        git('init', '-b', 'main');
        writeFileSync(join(workspaceDir, 'package.json'), '{"scripts":{"test":"vitest run"}}\n');
        git('add', 'package.json');
        git('commit', '-m', 'Initial runner');
        const initialSha = git('rev-parse', 'HEAD');
        if (container) git('clone', '--local', workspaceDir, sibling);
        if (relativeRepos) for (const directory of [workspaceDir, sibling]) {
          git('-C', directory, 'update-ref', 'refs/remotes/origin/master', initialSha);
        }
        if (moving) for (const repo of partial ? [workspaceDir] : [workspaceDir, sibling]) {
          git('-C', repo, 'worktree', 'add', '-b', 'feat/dual', join(repo, '.worktree', 'feat-dual'), initialSha);
        }
        const advance = () => git('commit', '--allow-empty', '-m', 'Unrelated repository update');
        const disk = localPerRepo ? new LocalWikiClient(join(dir, 'local')) : undefined;
        const { svc, registry, ask, pages, disableKb, setReadPathTransform } = setup(dir, true, scenario !== 'approval-unavailable', scenario === 'open',
          disk as unknown as WikiVaultClient | undefined, localPerRepo);
        const route = registry.find(tool => tool.name === 'kanban_route')!;
        const save = registry.find(tool => tool.name === 'planning_checklist_save')!;
        let presetAvailable = true;
        const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header,
          id: `semantic-planning-owner-${scenario}`, cwd: root, origin: 'user', delegationDepth: 0 } },
          ctx: { get(key: string) {
            if (key === 'agentPresets' && !presetAvailable) return { list: async () => [{ id: 'swarm' }] };
            return EXEC.agent.ctx.get(key);
          } } } };
        const requirementName = '登录超时提示';
        const prdUrl = 'https://docs.example.test/login';
        const designDecisions = ['超时弹窗保留输入，用户可重试。'];
        const repoPaths = relativeRepos ? ['z-primary', 'a-additional'] : [workspaceDir, sibling];
        const draft = {
          ...(container ? {
            repoPaths, ...(localPerRepo ? {} : { targetBranch: 'feat/dual' }), ...(moving || relativeRepos ? {} : { executionMode: 'in-repo-worktree', worktreeName: 'feat-dual' }),
            targetRepos: repoPaths.map((path, index) => ({
              path, role: index ? 'additional' : 'primary', baseBranch: relativeRepos ? 'origin/master' : 'main', baselineSha: initialSha,
              targetBranch: 'feat/dual', mergeTarget: null, dirtyFiles: moving && !(partial && index === 1) ? ['.worktree/'] : [],
              ...(moving || relativeRepos ? { executionDir: destinations[index] } : {}),
              runner: { runner: 'vitest', command: ['npm', 'test'], source: 'package.json#scripts.test' },
            })),
          } : {}),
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
          const stored = extractChecklistJson(localPerRepo
            ? (await new LocalWikiClient(join(dir, 'local')).read(saved.ref)).rawMd : pages.get(saved.ref)!)!;
          if (localPerRepo) expect(stored.targetBranch).toBeNull();
          expect(scenario === 'runner-unavailable' ? stored.policyCandidate?.repo.baselineSha : stored.policyCandidate?.repo.baselineSha ?? undefined)
            .toBe(scenario === 'runner-unavailable' ? undefined : initialSha);
          expect(stored.manifest.repo.localPath).toBe(workspaceDir);
          if (relativeRepos) {
            expect((await svc.snapshot()).chains.size).toBe(0);
            for (const [index, path] of [workspaceDir, sibling].entries()) {
              const executionDir = join(root, destinations[index]!);
              expect(stored.targetRepos?.[index]).toMatchObject({ path, executionDir, mergeTarget: null, baselineSha: initialSha });
              expect(existsSync(executionDir)).toBe(false);
              expect(git('-C', path, 'branch', '--list', 'feat/dual')).toBe('');
            }
          }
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
        if (container) {
          expect(saved.ref).toBe(localPerRepo ? 'wiki/queries/checklists/z-primary/登录超时提示.md' : 'projects/z-primary/checklists/登录超时提示.md');
          const recall = registry.find(tool => tool.name === 'planning_memory_recall')!;
          if (localPerRepo) await expect(recall.execute({ path: saved.ref }, exec)).rejects.toThrow(/outside current-repository/);
          else expect(await recall.execute({ path: saved.ref }, exec)).toMatchObject({ ok: true, path: saved.ref });
        }
        if (scenario !== 'container') planningBySession.delete(`semantic-planning-owner-${scenario}`);
        OPENSPEC_FIRST_CARD.timeoutMs = 0;
        const request = { message: '开工', intent: 'openspec',
          restoreRef: scenario === 'container-url' || scenario === 'restore-url' || scenario === 'restore-readback-url'
            ? `http://mock/#/page/${encodeURI(saved.ref)}` : saved.ref };
        if (disk) {
          // Simulate a lost read after the approval was durably written, not a lost approval.
          const read = disk.read.bind(disk);
          const interrupted = vi.spyOn(disk, 'read').mockImplementation(async path => {
            const page = await read(path);
            if (extractChecklistJson(page.rawMd)?.startApprovalRef) throw new Error('transient-read-fault');
            return page;
          });
          const failed = await route.execute(request, exec) as { reason: string; guidance: string };
          interrupted.mockRestore();
          expect(failed.reason).toBe('planning-start-readback-invalid');
          expect(failed.guidance).toContain('restoreRef');
          expect(failed.guidance).toContain(saved.ref);
          expect(failed.guidance).toContain('原会话');
          expect(failed.guidance).toContain('停止');
          expect(failed.guidance).not.toContain('草稿仍保留');
          expect((await svc.snapshot()).chains.size).toBe(0);
          expect(ask).toHaveBeenCalledTimes(1);
          planningBySession.delete(`semantic-planning-owner-${scenario}`);
          const other = { agent: { ...exec.agent, session: { header: { ...exec.agent.session.header, id: 'another-session' } } } };
          const mismatch = await route.execute(request, other) as { reason: string; guidance: string };
          expect(mismatch.reason).toBe('start-approval-invalid');
          expect(mismatch.guidance).toContain('session-mismatch');
          expect(mismatch.guidance).toContain('原会话');
          expect(ask).toHaveBeenCalledTimes(1);
          expect((await svc.snapshot()).chains.size).toBe(0);
          planningBySession.delete(`semantic-planning-owner-${scenario}`);
        }
        if (scenario === 'container-url' || partial) {
          const ahead = git('-C', sibling, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other work');
          git('-C', sibling, 'branch', 'feat/dual', ahead);
          expect(await route.execute(request, exec)).toMatchObject({ approved: false, reason: 'worktree-bootstrap-failed' });
          const blocked = await svc.snapshot();
          expect([blocked.chains.size, blocked.specCards.size, blocked.tasks.size]).toEqual([0, 0, 0]);
          git('-C', sibling, 'branch', '-m', 'feat/dual', 'feat/previous');
        }
        const first = await route.execute(scenario === 'container' || scenario === 'container-search'
          ? { message: '开工', intent: 'openspec' } : request, exec) as { approved: boolean; chainId: string; specCardId: string; reason?: string };
        if (!container && scenario !== 'advanced' && scenario !== 'temporary' && scenario !== 'open'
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
        const board = await svc.snapshot();
        expect(board.chains.get(first.chainId)?.workspaceDir).toBe(root);
        if (container) {
          expect(board.specCards.get(first.specCardId)?.attachments.filter(a => a.kind === 'file-prefetch').map(a => a.ref)).toEqual([workspaceDir, sibling]);
          for (const repo of [workspaceDir, sibling]) {
            const old = join(repo, '.worktree', 'feat-dual');
            const execution = moving || relativeRepos ? join(root, destinations[repo === workspaceDir ? 0 : 1]!) : old;
            if (moving) {
              if (!partial || repo === workspaceDir) expect(JSON.stringify(ask.mock.calls)).toContain(old);
              expect(JSON.stringify(ask.mock.calls)).toContain(execution);
              expect(git('-C', repo, 'worktree', 'list', '--porcelain')).not.toContain(old);
              expect(git('-C', repo, 'branch', '--show-current')).toBe('main');
            }
            expect(git('-C', execution, 'branch', '--show-current')).toBe('feat/dual');
            expect(git('-C', execution, 'rev-parse', 'HEAD')).toBe(initialSha);
          }
        }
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
        planningBySession.delete(`semantic-planning-owner-${scenario}`);
        expect(await route.execute(request, exec)).toMatchObject({ approved: true, chainId: first.chainId });
        expect((await svc.snapshot()).chains.size).toBe(1);
        expect(ask).toHaveBeenCalledTimes(1);
      } finally {
        planningBySession.delete(`semantic-planning-owner-${scenario}`);
        if (tempRef) rmSync(tempRef, { force: true });
        rmSync(dir, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    }, 30000);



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


