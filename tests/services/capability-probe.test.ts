import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createScope } from '@deepseek-ai/dsh-scope';
import { createCapabilityProbe, readRuntimeCapabilityFacts, probeStartupCapabilities, type CapabilityProbeDeps } from '../../src/services/capability-probe.js';

const REPO = '/repo/target';

type ExecCall = { cmd: string; args: string[] };

function fakeExec(handler: (cmd: string) => { err?: Error; stdout?: string }): { fn: CapabilityProbeDeps['execFileFn']; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const fn = ((cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
    calls.push({ cmd, args: [...args] });
    const r = handler(cmd);
    cb(r.err ?? null, r.stdout ?? '');
  }) as unknown as CapabilityProbeDeps['execFileFn'];
  return { fn, calls };
}

function baseDeps(over: Partial<CapabilityProbeDeps> = {}): CapabilityProbeDeps {
  return {
    exists: (p) => p === join(REPO, 'openspec', 'changes') || p === join(REPO, 'package.json'),
    installedSkills: () => ['llm-wiki-skill'],
    registeredPresets: () => ['kanban-v'],
    mcpServers: () => ['tapd', 'codegraph'],
    ocrCliPresent: () => false,
    requiredPresets: ['kanban-v'],
    hardMcpDependencies: ['tapd'],
    ...over,
  };
}

describe('capability probe', () => {
  it('探测布局/工具链/skill/preset/mcp/ocr 并组装 CapabilityInput', async () => {
    const { fn } = fakeExec(() => ({ stdout: '1.8.0\n' }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO, { workspaceDir: '/ws' });
    expect(input.workspaceDir).toBe('/ws');
    expect(input.hasNodeToolchain).toBe(true);
    expect(input.openspec).toEqual({ cli: { present: true, version: '1.8.0' }, layout: true });
    expect(input.installedSkills).toEqual(['llm-wiki-skill']);
    expect(input.registeredPresets).toEqual(['kanban-v']);
    expect(input.mcpServers).toEqual(['tapd', 'codegraph']);
    expect(input.requiredPresets).toEqual(['kanban-v']);
    expect(input.hardMcpDependencies).toEqual(['tapd']);
    expect(input.ocr).toEqual({ cliPresent: false });
  });

  it('CLI 缺失：execFile 报错 → present=false，不抛错', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO, { workspaceDir: '/ws' });
    expect(input.openspec.cli).toEqual({ present: false });
  });

  it('优先使用目标仓库本地 node_modules/.bin 的 CLI', async () => {
    const localBin = join(REPO, 'node_modules', '.bin', 'openspec');
    const { fn, calls } = fakeExec(() => ({ stdout: '1.8.0\n' }));
    await createCapabilityProbe(baseDeps({
      execFileFn: fn,
      exists: (p) => p === localBin || p === join(REPO, 'package.json'),
    })).probe(REPO, { workspaceDir: '/ws' });
    expect(calls[0]?.cmd).toBe(localBin);
    expect(calls[0]?.args).toEqual(['--version']);
  });

  it('无工作区 → workspaceDir=null（交由 resolveCapabilities 判 blocked）', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe(baseDeps({ execFileFn: fn })).probe(REPO);
    expect(input.workspaceDir).toBeNull();
  });

  it('未配置硬依赖 → requiredPresets/hardMcpDependencies 为空（可选能力只降级）', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const input = await createCapabilityProbe({
      execFileFn: fn, exists: () => false, installedSkills: () => [], registeredPresets: () => [], requiredPresets: [],
      mcpServers: () => [], ocrCliPresent: () => false,
    }).probe(REPO, { workspaceDir: '/ws' });
    expect(input.requiredPresets).toEqual([]);
    expect(input.hardMcpDependencies).toEqual([]);
  });

  it('用运行时注册快照覆盖目录/默认值，并透传任务 hardMcpDependencies 与 OCR 安装包', async () => {
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));
    const options = {
      workspaceDir: '/ws',
      registeredPresets: ['kanban-d'],
      mcpServers: ['tapd', 'codegraph'],
      requiredPresets: ['kanban-d'],
      hardMcpDependencies: ['tapd'],
      ocrPackage: { packageName: '@alibaba-group/open-code-review', version: '1.13.1' },
    };
    const input = await createCapabilityProbe(baseDeps({
      execFileFn: fn,
      registeredPresets: () => ['disk-only'],
      mcpServers: () => ['stale'],
      hardMcpDependencies: ['stale'],
    })).probe(REPO, options);

    expect(input.registeredPresets).toEqual(['kanban-d']);
    expect(input.mcpServers).toEqual(['tapd', 'codegraph']);
    expect(input.requiredPresets).toEqual(['kanban-d']);
    expect(input.hardMcpDependencies).toEqual(['tapd']);
    expect(input.ocrPackage).toEqual({ packageName: '@alibaba-group/open-code-review', version: '1.13.1' });
  });
});

describe('runtime capability facts', () => {
  function runtimeContext() {
    const root = new Context();
    root.provide('tools', { schemas: () => [{ name: 'mcp__tapd__search' }] });
    root.provide('agentPresets', { list: async () => [{ id: 'root-only' }] });
    const scoped = root.isolate('tools').isolate('agentPresets');
    scoped.provide('tools', {
      names: ['mcp__semble__search', 'mcp__codegraph__query', 'mcp__semble__related', 'mcp__chrome__open', 'read'],
      schemas() { return this.names.map((name: string) => ({ name })); },
    });
    scoped.provide('agentPresets', {
      rows: [{ id: 'kanban-v' }, { id: 'kanban-d', broken: 'activation failed' }, { id: 'kanban-p' }],
      async list() { return this.rows; },
    });
    const lookups: string[] = [];
    const forbiddenReads: string[] = [];
    const context: Context = new Proxy(scoped, {
      get(target, key, receiver) {
        if (key === 'ctx' || key === 'tools' || key === 'agentPresets') {
          forbiddenReads.push(key);
          throw new Error(`Forbidden direct Context read: ${key}`);
        }
        if (key === 'get') return function (this: Context, name: string) {
          if (this !== context) throw new Error('Context.get receiver lost');
          lookups.push(name);
          return target.get(name);
        };
        return Reflect.get(target, key, receiver);
      },
    });
    return { context, lookups, forbiddenReads };
  }

  it.each(['context', 'agent'] as const)('reads isolated live services through get() from %s without direct service reads', async (form) => {
    const { context, lookups, forbiddenReads } = runtimeContext();
    const source = form === 'context' ? context : { ctx: context };

    await expect(readRuntimeCapabilityFacts(source)).resolves.toEqual({
      mcpServers: ['codegraph', 'semble'],
      registeredPresets: ['kanban-p', 'kanban-v'],
      failedPresets: ['kanban-d: activation failed'],
    });
    expect(lookups).toEqual(['tools', 'agentPresets']);
    expect(forbiddenReads).toEqual([]);
  });

  it('startup snapshot accepts direct Cordis Context without reading ctx as a service', async () => {
    const { context, forbiddenReads } = runtimeContext();
    const { fn } = fakeExec(() => ({ err: new Error('ENOENT') }));

    await expect(probeStartupCapabilities(context, { execFileFn: fn })).resolves.toMatchObject({
      mcpServers: ['codegraph', 'semble'], registeredPresets: ['kanban-p', 'kanban-v'],
      openspecCli: { present: false }, ocrCli: { installed: false },
    });
    expect(forbiddenReads).toEqual([]);
  });

  it.each(['context', 'agent'] as const)('forwards the exact Agent scope only for %s input', async (form) => {
    const context = new Context();
    const calls: unknown[][] = [];
    context.provide('tools', {
      schemas(...args: unknown[]) { calls.push(args); return []; },
    });
    context.provide('agentPresets', { list: async () => [] });
    const agent = { ctx: context };

    await readRuntimeCapabilityFacts(form === 'context' ? context : agent);

    expect(calls).toHaveLength(1);
    if (form === 'context') expect(calls[0]).toEqual([]);
    else {
      expect(calls[0]).toHaveLength(1);
      expect(calls[0]![0]).toBe(agent);
    }
  });

  it('uses real ToolRuntime Agent visibility for scoped MCPs and restrictions while startup stays global', async () => {
    const root = new Context();
    root.provide('systemPrompt', { tools: () => () => {} } as never);
    new ToolRuntime(root);
    root.provide('agentPresets', { list: async () => [{ id: 'kanban-v' }] });
    const parent = { ctx: undefined as Context | undefined };
    const agent = { ctx: undefined as Context | undefined };
    const parentScope = createScope(root, parent);
    const agentScope = createScope(root, agent, { parent });
    parent.ctx = parentScope.ctx;
    agent.ctx = agentScope.ctx;
    const tool = (name: string) => ({
      name, description: 'Scoped MCP capability fixture', parameters: { type: 'object' as const },
      output: { schema: { type: 'object' as const }, render: () => [] },
      execute: async () => ({}),
    });
    const removeGlobal = root.tools.register(tool('mcp__tapd__search'));
    parentScope.ctx.tools.register(tool('mcp__semble__search'));
    agentScope.ctx.tools.register(tool('mcp__codegraph__query'));
    agentScope.ctx.tools.restrict({ deny: ['mcp__tapd__search'] });
    try {
      await expect(readRuntimeCapabilityFacts(agent)).resolves.toEqual({
        mcpServers: ['codegraph', 'semble'], registeredPresets: ['kanban-v'], failedPresets: [],
      });
      await expect(readRuntimeCapabilityFacts(root)).resolves.toEqual({
        mcpServers: ['tapd'], registeredPresets: ['kanban-v'], failedPresets: [],
      });
    } finally {
      await agentScope.dispose();
      await parentScope.dispose();
      removeGlobal();
    }
  });

  it('reports missing tools without substituting a static capability list', async () => {
    await expect(readRuntimeCapabilityFacts(new Context()))
      .rejects.toThrow('runtime capability probe requires tools.schemas()');
  });

  it('reports missing presets to the startup caller instead of returning partial success', async () => {
    const context = new Context();
    context.provide('tools', { schemas: () => [] });
    const { fn, calls } = fakeExec(() => ({ err: new Error('ENOENT') }));

    await expect(probeStartupCapabilities(context, { execFileFn: fn }))
      .rejects.toThrow('runtime capability probe requires agentPresets.list()');
    expect(calls).toEqual([]);
  });

  it('rejects an Agent without a usable context with a context-specific probe error', async () => {
    await expect(readRuntimeCapabilityFacts({ session: {} }))
      .rejects.toThrow('runtime capability probe requires a Cordis Context or an Agent with ctx.get()');
  });
});
