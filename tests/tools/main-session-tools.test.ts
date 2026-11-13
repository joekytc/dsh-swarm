import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { buildSpawnPrefetch, buildSpawnPrdCollect, planningBySession, registerMainSessionTools, registerPrefetchToolScope, PREFETCH_PERSONA } from '../../src/tools/main-session-tools.js';
import { buildPrefetchGuard, registerPrefetchParent, unregisterPrefetchParent } from '../../src/roles/toolsets.js';
import { PREFETCH_MANIFEST_SCHEMA } from '../../src/domain/prefetch-manifest.js';
import { OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import type { CapabilitySnapshot } from '../../src/domain/capability.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

describe('buildSpawnPrefetch (public consumer seam)', () => {
  it('resolves a late runtime when executing the tool', async () => {
    const services: Record<string, unknown> = {};
    const spawn = buildSpawnPrefetch(fakeCtx(services))!;
    await expect(spawn('x', '/ws/repo', PARENT)).rejects.toThrow(/subagents service unavailable/);
    services.subagents = seamStub();
    await expect(spawn('x', '/ws/repo', PARENT)).resolves.toBe(JSON.stringify(MANIFEST));
  });

  it('rejects missing parent before starting', async () => {
    const seam = seamStub();
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo')).rejects.toThrow(/missing parent agent/);
    expect(seam.startActivation).not.toHaveBeenCalled();
  });

  it('rejects a parent without a session id — the read-only guard would have no anchor', async () => {
    const seam = seamStub();
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', { id: 'agent-main' } as never))
      .rejects.toThrow(/parent session id unavailable/);
    expect(seam.startActivation).not.toHaveBeenCalled();
  });

  it('rejects a missing workspace at the child boundary instead of falling back to process.cwd()', async () => {
    const seam = seamStub();
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '', PARENT))
      .rejects.toThrow(/\[workspace-missing\]/);
    expect(seam.startActivation).not.toHaveBeenCalled();
    expect(seam.start).not.toHaveBeenCalled();
  });

  it('starts caller delivery with the exact parent, signal, cwd, schema and the read-only preset; attaches childId and disposes', async () => {
    const seam = seamStub();
    const attachSession = vi.fn(async (_sessionId: unknown) => undefined);
    const entity = { id: 'ws-1', attachSession };
    const signal = new AbortController().signal;
    const ctx = fakeCtx({ subagents: seam, workspaceRegistry: { resolveByPath: async () => entity, create: async () => entity } });
    expect(await buildSpawnPrefetch(ctx)!('inspect', '/ws/repo', PARENT, signal)).toBe(JSON.stringify(MANIFEST));
    expect(seam.getProvider).toHaveBeenCalledWith('spawn');
    expect(seam.startActivation).toHaveBeenCalledWith({
      provider: 'spawn', label: 'prefetch', delivery: 'caller', signal,
      request: { parent: PARENT, cwd: '/ws/repo', maxDepth: 1, agentPreset: 'standard',
        prompt: [{ type: 'text', text: `${PREFETCH_PERSONA}\n\ninspect` }], outputSchema: PREFETCH_MANIFEST_SCHEMA },
    });
    expect(seam.start).not.toHaveBeenCalled();
    expect(attachSession.mock.calls[0]?.[0]).toBe('activation-child');
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('does not require a persona capability and never sends a persona field', async () => {
    const seam = seamStub();
    seam.getProvider.mockReturnValue({ name: 'spawn', capabilities: { agentPreset: true, outputSchema: true, depthLimit: true } } as never);
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).resolves.toBe(JSON.stringify(MANIFEST));
    const spec = seam.startActivation.mock.calls[0]?.[0] as { request: Record<string, unknown> };
    expect(spec.request).not.toHaveProperty('persona');
    expect(spec.request.agentPreset).toBe('standard');
  });

  it('persona permits one evidenced correction without retrying provider or permission failures', () => {
    expect(PREFETCH_PERSONA).toContain('A tool rejection is not evidence');
    expect(PREFETCH_PERSONA).toContain('make at most one correction attempt');
    expect(PREFETCH_PERSONA).toContain('keep');
    expect(PREFETCH_PERSONA).not.toMatch(/do not retry/i);
    expect(PREFETCH_PERSONA).not.toMatch(/stop .*denied/i);
  });

  it('persona 写死检索优先级：精准定位 → 相似实现 → 调用链 → 宽匹配 → 读片段', () => {
    const order = ['Precise location', 'Similar implementations', 'Call chain', 'Broad match', 'Read context'];
    const positions = order.map((step) => PREFETCH_PERSONA.indexOf(step));
    for (const [i, pos] of positions.entries()) {
      expect(pos, order[i]).toBeGreaterThan(-1);
      if (i > 0) expect(pos).toBeGreaterThan(positions[i - 1]!);
    }
    // 子代理工具面没有 semble / codegraph，persona 不得写不存在的工具。
    expect(PREFETCH_PERSONA).not.toMatch(/semble|codegraph|mcp__/i);
  });

  it('persona 约束输出体积：禁止首步全仓 grep -rn，要求自行收窄', () => {
    expect(PREFETCH_PERSONA).toContain('Never start with a repo-wide grep -rn');
    expect(PREFETCH_PERSONA).toContain('dist/, .history/, node_modules/');
    expect(PREFETCH_PERSONA).toContain('one concern per command');
  });

  it('keeps document children on repository docs and routes KB evidence to the parent', () => {
    expect(PREFETCH_PERSONA).toContain('repository documents only');
    expect(PREFETCH_PERSONA).toContain('does not search the global knowledge base');
    expect(PREFETCH_PERSONA).toContain('only phase-0 caller for KB evidence recall');
    expect(PREFETCH_PERSONA).toContain('scoped planning_memory_recall');
    expect(PREFETCH_PERSONA).toContain('Do not use unscoped KB search or read tools');
    expect(PREFETCH_PERSONA).toContain('If KB evidence is needed, report that need to the parent.');
  });

  it('persona 不重复 JSON 骨架（结构由 outputSchema 强制）', () => {
    expect(PREFETCH_PERSONA).not.toContain('"repo":{"localPath"');
  });

  it('guards the child alone: pre-childId window, no sibling cross-talk, released after the run', async () => {
    const seam = seamStub();
    const guard = buildPrefetchGuard();
    const sibling = { name: 'web_fetch', agent: { session: { header: { id: 'sibling-child', parentSession: 'session_main', origin: 'subagent' } } } };
    const entity = { id: 'ws-1', attachSession: vi.fn(async () => undefined) };
    seam.startActivation.mockImplementationOnce(async () => {
      // childId 尚未落地：窗口期由发起会话登记兜住。
      expect(guard(childExecution('read'))).toBeUndefined();
      expect(guard(childExecution('write'))).toContain('prefetch');
      return { childId: 'activation-child', result: Promise.resolve({ stopReason: 'completed', structured: MANIFEST }), dispose: seam.dispose };
    });
    const ctx = fakeCtx({ subagents: seam, workspaceRegistry: { resolveByPath: async () => {
      // childId 已落地：同会话兄弟子代理不再被误锁，本子代理仍受约束。
      expect(guard(sibling)).toBeUndefined();
      expect(guard(childExecution('write'))).toContain('prefetch');
      return entity;
    }, create: async () => entity } });
    await expect(buildSpawnPrefetch(ctx)!('x', '/ws/repo', PARENT)).resolves.toBe(JSON.stringify(MANIFEST));
    expect(guard(childExecution('write'))).toBeUndefined();
  });

  it('drops the spawning-session registration when activation fails', async () => {
    const seam = seamStub();
    seam.startActivation.mockRejectedValueOnce(new Error('composition unavailable'));
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow(/activation start failed/);
    const orphan = { name: 'write', agent: { session: { header: { id: 'other-child', parentSession: 'session_main', origin: 'subagent' } } } };
    expect(buildPrefetchGuard()(orphan)).toBeUndefined();
  });

  it.each([
    [{}, /incompatible subagents API.*startActivation/],
    [{ startActivation: vi.fn() }, /incompatible subagents API.*getProvider/],
    [{ ...seamStub(), getProvider: () => undefined }, /provider "spawn" unavailable/],
  ])('reports distinct actionable preflight errors', async (runtime, message) => {
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: runtime }))!('x', '/ws/repo', PARENT)).rejects.toThrow(message);
  });

  it.each(['agentPreset', 'outputSchema', 'depthLimit'])('requires spawn capability %s without falling back to legacy', async (capability) => {
    const seam = seamStub();
    const provider = seam.getProvider();
    (provider.capabilities as Record<string, boolean>)[capability] = false;
    seam.getProvider.mockReturnValue(provider);
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow(`missing capability: ${capability}`);
    expect(seam.startActivation).not.toHaveBeenCalled();
    expect(seam.start).not.toHaveBeenCalled();
  });

  it('reports rejected activation and never falls back to legacy', async () => {
    const seam = seamStub();
    seam.startActivation.mockRejectedValueOnce(new Error('composition unavailable'));
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow(/activation start failed.*composition unavailable/);
    expect(seam.start).not.toHaveBeenCalled();
  });

  it.each(['error', 'aborted', 'max-tokens', 'refusal'])('disposes non-completed result %s and exposes diagnostic', async (stopReason) => {
    const seam = seamStub({ stopReason, diagnostic: 'child diagnostic' });
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow(`stopReason=${stopReason} — child diagnostic`);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes after infrastructure result rejection', async () => {
    const seam = seamStub();
    seam.startActivation.mockImplementationOnce(async () => ({ childId: 'fault-child', result: Promise.reject(new Error('capture fault')), dispose: seam.dispose }));
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow('capture fault');
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects a successful manifest when activation cleanup fails', async () => {
    const seam = seamStub();
    const cleanupError = new Error('cleanup failed');
    seam.dispose.mockRejectedValueOnce(cleanupError);
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT))
      .rejects.toThrow(/cleanup failed/);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('preserves operation and cleanup failures together', async () => {
    const seam = seamStub({ stopReason: 'error', diagnostic: 'capture fault' });
    const cleanupError = new Error('cleanup failed');
    seam.dispose.mockRejectedValueOnce(cleanupError);
    const error = await buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    const aggregate = error as AggregateError;
    expect(aggregate.message).toMatch(/capture fault.*cleanup failed/);
    expect(aggregate.errors[0]).toBeInstanceOf(Error);
    expect((aggregate.errors[0] as Error).message).toContain('stopReason=error — capture fault');
    expect(aggregate.errors[1]).toBe(cleanupError);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes promptly on caller cancellation after activation publication', async () => {
    const seam = seamStub();
    const controller = new AbortController();
    let settled!: (result: ChildResult) => void;
    const result = new Promise<ChildResult>((resolve) => { settled = resolve; });
    seam.startActivation.mockImplementationOnce(async () => ({ childId: 'cancel-child', result, dispose: seam.dispose }));
    seam.dispose.mockImplementation(async () => { settled({ stopReason: 'aborted' }); });
    const pending = buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT, controller.signal);
    await vi.waitFor(() => expect(seam.startActivation).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toThrow(/stopReason=aborted/);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('structurally invalid manifest is not rejected at the spawn layer（纠偏/重试归 planning-tools）', async () => {
    const seam = seamStub({ stopReason: 'completed', structured: {} });
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).resolves.toBe('{}');
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-JSON text result and disposes', async () => {
    const seam = seamStub({ stopReason: 'completed', output: [{ type: 'text', text: 'not JSON' }] });
    await expect(buildSpawnPrefetch(fakeCtx({ subagents: seam }))!('x', '/ws/repo', PARENT)).rejects.toThrow(/invalid prefetch manifest/);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });

  it('validates the supported legacy text result without preset or toolFilter fields', async () => {
    const seam = seamStub({ stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(MANIFEST) }] });
    const signal = new AbortController().signal;
    expect(await buildSpawnPrefetch(fakeCtx({ subagents: { start: seam.start } }))!('legacy', '/ws/repo', PARENT, signal)).toBe(JSON.stringify(MANIFEST));
    expect(seam.start).toHaveBeenCalledWith('spawn', expect.objectContaining({
      parent: PARENT, signal, cwd: '/ws/repo', maxDepth: 1, outputSchema: PREFETCH_MANIFEST_SCHEMA,
    }));
    const request = seam.start.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(request).not.toHaveProperty('agentPreset');
    expect(request).not.toHaveProperty('toolFilter');
    expect(request).not.toHaveProperty('persona');
    expect(request.prompt).toEqual([{ type: 'text', text: `${PREFETCH_PERSONA}\n\nlegacy` }]);
    expect(seam.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('registerPrefetchToolScope', () => {
  it('restricts a prefetch child on agent/created through the registered parent window', () => {
    const listeners: Record<string, (payload: { agent: unknown }) => unknown> = {};
    const ctx = {
      on: vi.fn((event: string, listener: (payload: { agent: unknown }) => unknown) => { listeners[event] = listener; return () => undefined; }),
    } as unknown as Context;
    registerPrefetchToolScope(ctx);
    registerPrefetchParent('session-x');
    try {
      const restrict = vi.fn((_filter: { allow: string[] }) => () => undefined);
      const agent = {
        session: { header: { id: 'child-1', parentSession: 'session-x', origin: 'subagent', cwd: '/ws/repo' } },
        ctx: { tools: { restrict } },
      };
      expect(listeners['agent/created']!({ agent })).toBeUndefined();
      expect(restrict).toHaveBeenCalledTimes(1);
      expect(restrict).toHaveBeenCalledWith({ allow: ['bash', 'read', 'grep', 'glob', 'working_directory'] });
    } finally {
      unregisterPrefetchParent('session-x');
    }
  });

  it('leaves unrelated agents untouched', () => {
    const listeners: Record<string, (payload: { agent: unknown }) => unknown> = {};
    const ctx = {
      on: vi.fn((event: string, listener: (payload: { agent: unknown }) => unknown) => { listeners[event] = listener; return () => undefined; }),
    } as unknown as Context;
    registerPrefetchToolScope(ctx);
    const restrict = vi.fn((_filter: { allow: string[] }) => () => undefined);
    listeners['agent/created']!({
      agent: { session: { header: { id: 'main-1', origin: 'main', cwd: '/ws/repo' } }, ctx: { tools: { restrict } } },
    });
    expect(restrict).not.toHaveBeenCalled();
  });

  it('leaves the parent planning session KB tools available during a prefetch run', () => {
    const listeners: Record<string, (payload: { agent: unknown }) => unknown> = {};
    const ctx = {
      on: vi.fn((event: string, listener: (payload: { agent: unknown }) => unknown) => { listeners[event] = listener; return () => undefined; }),
    } as unknown as Context;
    registerPrefetchToolScope(ctx);
    registerPrefetchParent('session-x');
    try {
      const restrict = vi.fn((_filter: { allow: string[] }) => () => undefined);
      const agent = {
        session: { header: { id: 'session-x', origin: 'main', cwd: '/ws/repo' } },
        ctx: { tools: { restrict } },
      };
      expect(listeners['agent/created']!({ agent })).toBeUndefined();
      expect(restrict).not.toHaveBeenCalled();
      for (const name of ['wiki_read', 'wiki_search']) {
        expect(buildPrefetchGuard()({ name, agent }), name).toBeUndefined();
      }
    } finally {
      unregisterPrefetchParent('session-x');
    }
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

  it('caps equivalent tool arguments at 3 and all calls to one tool at 10 per session', async () => {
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

      for (const args of [equivalentArgs[0], equivalentArgs[1], equivalentArgs[0]]) {
        await expect(route.execute(args, exec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute(equivalentArgs[1], exec)).rejects.toThrow(/同一工具与同一组参数最多调用 3 次/);

      const freshSessionExec = { agent: { session: { header: { id: 'fresh-call-cap-session', agentPreset: 'swarm', cwd: '/ws' } } } };
      await expect(route.execute({ message: 'new-session-call' }, freshSessionExec)).resolves.toMatchObject({ kind: 'none' });

      // Use distinct JSON argument values to hit the independent per-tool budget.
      for (let index = 0; index < 7; index += 1) {
        await expect(route.execute({ message: `plain-${index}` }, exec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute({ message: 'plain-7' }, exec)).rejects.toThrow(/每个工具在单个会话最多调用 10 次/);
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

      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(route.execute(args, exec)).resolves.toMatchObject({ kind: 'none' });
      }
      await expect(route.execute(args, exec)).rejects.toThrow(/同一工具与同一组参数最多调用 3 次/);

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
async function completedChain(dir: string) {
  const svc = new KanbanService(new FileEventStore(dir));
  const chain = await svc.createChain({ title: '【需求】完成链', ownerSessionId: 's' }, 'human');
  const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
  await svc.approveSpecCard(card.id, 'human');
  const d = await svc.createTask({ chainId: chain.id, title: 'd 实施', assignee: 'd', mode: 'execute' }, 'v');
  await svc.claimTask(d.id, 'system');
  await svc.completeTask(d.id, { summary: 'i', metadata: { changed_files: ['a.ts'], commit_hash: 'h', push: true, tdd: { test_files: ['t.ts'], test_first: true } }, completedAt: Date.now() }, 'd', { boundTaskId: d.id });
  const w3 = await svc.createTask({ chainId: chain.id, title: 'w3 沉淀', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
  await svc.claimTask(w3.id, 'system');
  await svc.completeTask(w3.id, { summary: 's', metadata: { kb_url: 'http://k', page_path: 'p.md' }, completedAt: Date.now() }, 'w', { boundTaskId: w3.id });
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
  function setup(dir: string) {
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
    return { svc, registry };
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

  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, { timeoutMs: 120_000, pollIntervalMs: 1_000 }); }); // 防线D 注入短超时后恢复默认

  it("intent:'openspec' 全链路：plan → checklist_save → 建链 executing（合成消息必达 handleOpenspecRoute）", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent6-'));
    const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'intent6-workspace-')));
    try {
      const { svc, registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      const save = registry.find((t) => t.name === 'planning_checklist_save')!;
      const exec = { agent: { ...EXEC.agent, session: { header: { ...EXEC.agent.session.header, id: 'session-real-main-integration', cwd: workspaceDir } } } };
      // 1) intent:'plan' 捕获规划上下文（workspaceDir 指向现存测试目录）
      const plan = await route.execute({ message: '帮我做个登录页', intent: 'plan' }, exec) as { kind: string };
      expect(plan.kind).toBe('plan');
      // 2) 保存清单（localPath 与捕获工作区一致）
      await save.execute({ checklist: {
        requirementName: '优化登录',
        spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
        manifest: { repo: { localPath: workspaceDir, dirtyFiles: [] }, files: [] },
        clarifications: [{ q: '目的?', a: 'A' }], doubts: [],
        sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
        tddPlan: { version: 1, mode: 'tdd', docsOnly: true },
      } }, exec);
      // 3) intent:'openspec' + raw words message（无前缀）→ 合成 '/openspec: …' 必须进 handleOpenspecRoute
      //（防线D：无 V 建卡 → 注入短超时快速 pending，不挂测试）
      OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
      const res = await route.execute({ message: '确认开工', intent: 'openspec' }, exec) as { kind: string; approved?: boolean; chainId?: string; reason?: string; guidance?: string };
      expect(res.kind).toBe('openspec');
      expect(res.approved).toBe(true);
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

  it('/plan starts each captured requirement with a fresh empty prefetch cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prefetch-cache-plan-'));
    planningBySession.delete('session_main');
    try {
      const { registry } = setup(dir);
      const route = registry.find((t) => t.name === 'kanban_route')!;
      await route.execute({ message: '/plan: first requirement' }, EXEC);
      const firstCache = planningBySession.get('session_main')?.prefetchCache;
      expect(firstCache).toBeDefined();
      expect(firstCache?.findings.size).toBe(0);
      firstCache?.findings.set('code\u0000first fact', {
        fact: 'first fact', category: 'code',
        finding: { question: 'first fact', conclusion: 'old planning run', evidence: [] },
        evidenceHashes: [],
      } as never);

      await route.execute({ message: '/plan: second requirement' }, EXEC);
      const secondCache = planningBySession.get('session_main')?.prefetchCache;

      expect(secondCache).toBeDefined();
      expect(secondCache).not.toBe(firstCache);
      expect(secondCache?.findings.size).toBe(0);
    } finally {
      planningBySession.delete('session_main');
      rmSync(dir, { recursive: true, force: true });
    }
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

describe('buildSpawnPrdCollect (采集子代理缝)', () => {
  const sourceUrl = 'https://docs.example/prd?id=7';

  function definition(name: string, parameters: Record<string, unknown>, schema: Record<string, unknown>) {
    return { name, description: name, parameters, output: { schema, render: () => [] }, execute: vi.fn(async () => 'ok') };
  }

  function toolFixtures(options: { tabsOutput?: Record<string, unknown>; navigateOutput?: Record<string, unknown> } = {}) {
    const objectParams = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required });
    const ownedTabOutput = {
      type: 'object', additionalProperties: false,
      properties: { tabId: { type: 'integer' }, url: { type: 'string' } }, required: ['tabId', 'url'],
    };
    const tabs = definition('mcp__huashu-chrome__tabs', objectParams({
      action: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, url: { type: 'string' }, label: { type: 'string' },
      tabId: { type: 'integer' }, focus: { type: 'boolean' },
    }, ['action']), options.tabsOutput ?? ownedTabOutput);
    const navigate = definition('mcp__huashu-chrome__navigate', objectParams({ tabId: { type: 'integer' }, url: { type: 'string' } }, ['tabId', 'url']), options.navigateOutput ?? ownedTabOutput);
    const read = definition('mcp__huashu-chrome__read_text', objectParams({ tabId: { type: 'integer' } }, ['tabId']), { type: 'string' });
    const skill = definition('skill', objectParams({ name: { type: 'string' } }, ['name']), { type: 'string' });
    const other = definition('mcp__other__search_only', objectParams({ query: { type: 'string' } }, ['query']), { type: 'string' });
    const all = [tabs, navigate, read, skill, other];
    const schemas = vi.fn(() => all.map(({ name, description, parameters }) => ({ name, description, parameters })));
    const get = vi.fn((name: string) => all.find((entry) => entry.name === name));
    return { schemas, get, all };
  }

  function context(services: Record<string, unknown>, handlers = new Map<string, (event: any) => unknown>()) {
    return {
      get: (name: string) => services[name],
      on: (event: string, listener: (event: any) => unknown) => { handlers.set(event, listener); return () => handlers.delete(event); },
    } as unknown as Context;
  }

  it('verifies Host ToolDefinitions, reserves childId before activation, and passes exact task URL/label scope', async () => {
    const handlers = new Map<string, (event: any) => unknown>();
    const services: Record<string, unknown> = {};
    const fixtures = toolFixtures();
    services.tools = fixtures;
    const ctx = context(services, handlers);
    const toolsets = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const disposeScope = toolsets.registerPrdCollectToolScope(ctx);
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);
    const restrict = vi.fn();
    let createdChild: unknown;
    const activation = vi.fn(async (spec: Record<string, any>) => {
      expect(spec.childId).toMatch(/^prd-collect-[0-9a-f-]{36}$/);
      expect(toolsets.isPrdCollectChild({ session: { header: { id: spec.childId, origin: 'subagent' } } })).toBe(true);
      createdChild = { session: { header: { id: spec.childId, parentSession: 'session_main', origin: 'subagent' } }, ctx: { tools: { restrict, schemas: fixtures.schemas } } };
      handlers.get('agent/created')?.({ agent: createdChild });
      return {
        childId: spec.childId,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'collected' }] }),
        dispose: vi.fn(async () => undefined),
      };
    });
    services.subagents = { startActivation: activation, getProvider: () => ({ capabilities: { agentPreset: true, depthLimit: true } }) };

    try {
      await expect(spawn('collect', '/ws/repo', sourceUrl, PARENT)).resolves.toBe('collected');
      expect(fixtures.schemas).toHaveBeenCalledWith(PARENT);
      expect(fixtures.get).toHaveBeenCalledWith('mcp__huashu-chrome__tabs', PARENT);
      expect(activation).toHaveBeenCalledOnce();
      const spec = activation.mock.calls[0]![0] as { childId: string; provider: string; label: string; request: Record<string, any> };
      expect(spec.provider).toBe('spawn');
      expect(spec.label).toMatch(/^prd-collect-[0-9a-f-]{36}$/);
      expect(spec.request.maxDepth).toBe(1);
      const prompt = spec.request.prompt[0].text as string;
      expect(prompt).toContain(`Task source URL: ${sourceUrl}`);
      expect(prompt).toContain(`Generated browser tab label: ${spec.label}`);
      expect(prompt).toContain('Host ToolDefinitions');
      expect(restrict).toHaveBeenCalledWith({ allow: [
        'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text', 'skill',
      ] });
      expect(toolsets.isPrdCollectChild(createdChild)).toBe(false);
    } finally { disposeScope(); }
  });

  it('rejects an unexpected child id and guards its creation through the unique parent binding', async () => {
    const handlers = new Map<string, (event: any) => unknown>();
    const fixtures = toolFixtures();
    const restrict = vi.fn();
    const disposeRun = vi.fn(async () => undefined);
    const createdChild = { session: { header: { id: 'unexpected-child', parentSession: 'session_main', origin: 'subagent' } }, ctx: { tools: { restrict, schemas: fixtures.schemas } } };
    const startActivation = vi.fn(async () => {
      handlers.get('agent/created')?.({ agent: createdChild });
      return { childId: 'unexpected-child', result: Promise.resolve({ stopReason: 'completed' }), dispose: disposeRun };
    });
    const ctx = context({ tools: fixtures, subagents: { startActivation, getProvider: () => ({ capabilities: { agentPreset: true, depthLimit: true } }) } }, handlers);
    const toolsets = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const disposeScope = toolsets.registerPrdCollectToolScope(ctx);
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);

    try {
      await expect(spawn('collect', '/ws/repo', sourceUrl, PARENT)).rejects.toThrow(/reserved childId mismatch/);
      expect(restrict).toHaveBeenCalledWith({ allow: [] });
      expect(disposeRun).toHaveBeenCalledOnce();
      expect(toolsets.isPrdCollectChild(createdChild)).toBe(false);
    } finally { disposeScope(); }
  });

  it.each(['matching', 'unexpected'] as const)('keeps the live %s child guarded when disposal fails', async (kind) => {
    const fixtures = toolFixtures();
    const toolsets = await import('../../src/roles/toolsets.js');
    const guard = toolsets.buildPrdCollectGuard();
    let reservedId = '';
    let actualId = '';
    const startActivation = vi.fn(async (spec: Record<string, any>) => {
      reservedId = spec.childId;
      actualId = kind === 'matching' ? reservedId : 'unexpected-live-child';
      return { childId: actualId, result: Promise.resolve({ stopReason: 'completed' }), dispose: async () => { throw new Error('dispose failed'); } };
    });
    const ctx = context({ tools: fixtures, subagents: { startActivation, getProvider: () => ({ capabilities: { agentPreset: true, depthLimit: true } }) } });
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);
    const child = () => ({ session: { header: { id: actualId, parentSession: 'session_main', origin: 'subagent' } } });
    try {
      if (kind === 'matching') await expect(spawn('collect', '/ws/repo', sourceUrl, PARENT)).rejects.toThrow(/dispose failed/);
      else await expect(spawn('collect', '/ws/repo', sourceUrl, PARENT)).rejects.toThrow(/reserved childId mismatch/);
      expect(guard({ name: 'write', arguments: {}, agent: child() })).toContain('prd-collect-tool-denied');
      expect(guard({ name: 'skill', arguments: { name: 'huashu-chrome' }, agent: child() })).toContain('prd-collect-tool-denied');
    } finally {
      toolsets.unregisterPrdCollectChild(reservedId);
      toolsets.unregisterPrdCollectChild(actualId);
      toolsets.unregisterPrdCollectParent('session_main');
    }
  });

  it('fails before activation when runtime contracts or tab ownership output are unavailable', async () => {
    const handlers = new Map<string, (event: any) => unknown>();
    const fixtures = toolFixtures({ tabsOutput: { type: 'object', properties: { tabId: { type: 'integer' } }, required: ['tabId'] } });
    const startActivation = vi.fn();
    const ctx = context({ tools: fixtures, subagents: { startActivation, getProvider: () => ({ capabilities: { agentPreset: true, depthLimit: true } }) } }, handlers);
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);
    await expect(spawn('collect', '/ws/repo', sourceUrl, PARENT)).rejects.toThrow(/no verified background-browser read capability.*tabs\.new\/navigation output must be exactly a structured \{tabId, url\}/);
    expect(startActivation).not.toHaveBeenCalled();
  });

  it('aborts activation promptly and cleans its scope even if the child result ignores cancellation', async () => {
    const handlers = new Map<string, (event: any) => unknown>();
    const fixtures = toolFixtures();
    const restrict = vi.fn();
    let resolveResult: ((value: { stopReason: string }) => void) | undefined;
    let resolveDisposed: () => void = () => {};
    const disposed = new Promise<void>((resolve) => { resolveDisposed = resolve; });
    const disposeRun = vi.fn(async () => resolveDisposed());
    const child = { session: { header: { id: 'activation-child', parentSession: 'session_main', origin: 'subagent' } }, ctx: { tools: { restrict, schemas: fixtures.schemas } } };
    const startActivation = vi.fn(async (spec: Record<string, any>) => {
      child.session.header.id = spec.childId;
      handlers.get('agent/created')?.({ agent: child });
      return { childId: spec.childId, result: new Promise<{ stopReason: string }>((resolve) => { resolveResult = resolve; }), dispose: disposeRun };
    });
    const ctx = context({ tools: fixtures, subagents: { startActivation, getProvider: () => ({ capabilities: { agentPreset: true, depthLimit: true } }) } }, handlers);
    const toolsets = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const disposeScope = toolsets.registerPrdCollectToolScope(ctx);
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);
    const controller = new AbortController();
    let settled = false;
    const outcome = spawn('collect', '/ws/repo', sourceUrl, PARENT, controller.signal).then(
      () => { settled = true; return { state: 'resolved' as const }; },
      (error: unknown) => { settled = true; return { state: 'rejected' as const, error }; },
    );

    try {
      expect(startActivation).toHaveBeenCalledOnce();
      controller.abort(new Error('caller cancelled'));
      await disposed;
      await vi.waitFor(() => expect(settled).toBe(true));
      const result = await outcome;
      expect(result.state).toBe('rejected');
      if (result.state !== 'rejected') throw new Error('expected cancellation to reject activation');
      expect(String(result.error)).toContain('caller cancelled');
      expect(disposeRun).toHaveBeenCalledOnce();
      expect(toolsets.isPrdCollectChild(child)).toBe(false);
    } finally {
      resolveResult?.({ stopReason: 'cancelled' });
      await outcome;
      disposeScope();
    }
  });

  it('uses legacy start only with one unambiguous parent scope and cleans registration after cancellation', async () => {
    const handlers = new Map<string, (event: any) => unknown>();
    const fixtures = toolFixtures();
    let rejectResult: ((error: Error) => void) | undefined;
    const disposeRun = vi.fn(async () => { rejectResult?.(new Error('caller cancelled')); });
    const start = vi.fn(async (_name: string, request: Record<string, any>) => {
      const child = { session: { header: { id: 'legacy-child', parentSession: 'session_main', origin: 'subagent' } }, ctx: { tools: { restrict: vi.fn(), schemas: fixtures.schemas } } };
      handlers.get('agent/created')?.({ agent: child });
      return { id: 'legacy-child', result: new Promise((_, reject) => { rejectResult = reject; }), dispose: disposeRun, request };
    });
    const ctx = context({ tools: fixtures, subagents: { start } }, handlers);
    const toolsets = await import('../../src/roles/toolsets.js') as unknown as Record<string, any>;
    const disposeScope = toolsets.registerPrdCollectToolScope(ctx);
    const spawn = buildSpawnPrdCollect(ctx, () => ['huashu-chrome']);
    const controller = new AbortController();
    const first = spawn('prompt', '/ws/repo', sourceUrl, PARENT, controller.signal);
    await Promise.resolve();
    try {
      await expect(spawn('parallel', '/ws/repo', sourceUrl, PARENT)).rejects.toThrow(/cannot map concurrent collection scopes/);
      expect(start).toHaveBeenCalledOnce();
      const firstRequest = start.mock.calls[0]![1] as { label: string; toolFilter: { allow: string[] } };
      expect(firstRequest.label).toMatch(/^prd-collect-[0-9a-f-]{36}$/);
      expect(firstRequest.toolFilter.allow).toEqual(['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text', 'skill']);
      controller.abort();
      await expect(first).rejects.toThrow(/caller cancelled/);
      expect(disposeRun).toHaveBeenCalledOnce();
      expect(toolsets.isPrdCollectChild({ session: { header: { id: 'legacy-child', parentSession: 'session_main', origin: 'subagent' } } })).toBe(false);
    } finally { disposeScope(); }
  });

  it('buildSpawnPrdCollect: missing parent/workspace/source URL fail before subagent start', async () => {
    const start = vi.fn();
    const ctx = context({ subagents: { start } });
    const spawn = buildSpawnPrdCollect(ctx)!;
    await expect(spawn('p', '/ws', sourceUrl, undefined)).rejects.toThrow(/missing parent agent/);
    await expect(spawn('p', '', sourceUrl, PARENT)).rejects.toThrow(/missing workspace/);
    await expect(spawn('p', '/ws', 'https://docs.example/../', PARENT)).rejects.toThrow(/canonical HTTP\(S\)/);
    expect(start).not.toHaveBeenCalled();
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
