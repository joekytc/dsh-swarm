import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { installRolePresetsAfterGuards, startDispatcherAfterRolePresets } from '../../src/dispatcher/assembly.js';
import { installRolePresets, type PresetDefinitionLike } from '../../src/roles/preset-installer.js';
import { registerRoleRuntimeCleanup } from '../../src/roles/runtime-lifecycle.js';
import { registerStandaloneReviewerTools } from '../../src/roles/toolsets.js';
import { contractCompositionFixture } from '../helpers/contract-composition-fixture.js';

/** 全局角色护栏总数：与 src/dispatcher/assembly.ts registerGlobalRoleGuards 注册的护栏一一对应
 *  （预取写护栏、prd-collect 采集护栏、完成态角色会话护栏、子代理树护栏、蜂群主会话护栏、
 *  独立 W / PT / DT 护栏）。护栏按注册顺序编号，销毁时逆序执行。 */
const GLOBAL_ROLE_GUARD_COUNT = 7;

const fixtures: Array<{ dispose: () => Promise<void> }> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
});

async function fixture(mode: 'remote' | 'local', version: 1 | 2 = 2, phase: 'w2' | 'w3' | 'unknown' = 'w2') {
  const created = await contractCompositionFixture(mode, version, phase);
  fixtures.push(created);
  return created;
}

async function trustedFixture(mode: 'remote' | 'local') {
  const created = await contractCompositionFixture(mode, 2, 'w2', { publicationPort: true });
  fixtures.push(created);
  return created;
}

function cordisRuntimeHarness(options: {
  failRegisterAt?: number;
  failDisposeFor?: string;
  disposeFailures?: number;
  failGuardRegisterAt?: number;
  failGuardDisposeAt?: number;
  guardDisposeFailures?: number;
} = {}) {
  const definitions = new Map<string, unknown>();
  const guards = new Set<unknown>();
  const cleanupOrder: string[] = [];
  let registerCalls = 0;
  let activePostExecuteHandlers = 0;
  let disposeFailuresRemaining = options.disposeFailures ?? 1;
  let guardRegisterCalls = 0;
  let guardDisposeFailuresRemaining = options.guardDisposeFailures ?? 1;
  const tools = {
    register(definition: unknown) {
      registerCalls += 1;
      if (registerCalls === options.failRegisterAt) throw new Error('fixture registry registration failed');
      const name = String((definition as { name?: unknown }).name ?? '');
      definitions.set(name, definition);
      let active = true;
      return () => {
        if (!active) return;
        if (name === options.failDisposeFor && disposeFailuresRemaining > 0) {
          disposeFailuresRemaining -= 1;
          cleanupOrder.push(`tool-failed:${name}`);
          throw new Error(`fixture tool disposer failed: ${name}`);
        }
        active = false;
        definitions.delete(name);
        cleanupOrder.push(`tool:${name}`);
      };
    },
    guard(guard: unknown) {
      guardRegisterCalls += 1;
      const registrationIndex = guardRegisterCalls;
      if (registrationIndex === options.failGuardRegisterAt) throw new Error('fixture global guard registration failed');
      guards.add(guard);
      let active = true;
      return () => {
        if (!active) return;
        if (registrationIndex === options.failGuardDisposeAt && guardDisposeFailuresRemaining > 0) {
          guardDisposeFailuresRemaining -= 1;
          cleanupOrder.push(`guard-failed:${registrationIndex}`);
          throw new Error(`fixture global guard disposer failed: ${registrationIndex}`);
        }
        active = false;
        guards.delete(guard);
        cleanupOrder.push('guard');
      };
    },
  };
  const root = new Context();
  const removeToolsService = root.provide('tools', tools as never);
  const configProvider = {
    mode: 'remote',
    getEffective: () => ({ wikiVault: { pagePrefix: 'projects/' }, wikiWritePresets: [] }),
  } as never;
  const trackPostExecute = (ctx: Context): Context => {
    const originalOn = (ctx as unknown as { on(name: string, listener: (...args: any[]) => unknown, options?: unknown): unknown }).on.bind(ctx);
    return ctx.extend({
      on(name: string, listener: (...args: any[]) => unknown, options?: unknown) {
        const dispose = originalOn(name, listener, options) as (() => unknown) | undefined;
        if (name !== 'tools/post-execute') return dispose;
        activePostExecuteHandlers += 1;
        let active = true;
        return () => {
          if (!active) return false;
          active = false;
          activePostExecuteHandlers -= 1;
          cleanupOrder.push('post-execute');
          return dispose?.();
        };
      },
    }) as Context;
  };
  const trackRootPostExecute = (): void => {
    const rootWithOn = root as unknown as { on(name: string, listener: (...args: any[]) => unknown, options?: unknown): unknown };
    const originalOn = rootWithOn.on.bind(root);
    rootWithOn.on = (name, listener, options) => {
      const dispose = originalOn(name, listener, options) as (() => unknown) | undefined;
      if (name !== 'tools/post-execute') return dispose;
      activePostExecuteHandlers += 1;
      let active = true;
      return () => {
        if (!active) return false;
        active = false;
        activePostExecuteHandlers -= 1;
        cleanupOrder.push('post-execute');
        return dispose?.();
      };
    };
  };
  return {
    root,
    tools,
    configProvider,
    definitions,
    guards,
    cleanupOrder,
    trackPostExecute,
    trackRootPostExecute,
    get registerCalls() { return registerCalls; },
    get guardRegisterCalls() { return guardRegisterCalls; },
    get activePostExecuteHandlers() { return activePostExecuteHandlers; },
    removeToolsService,
  };
}

function globalGuardsStillBlockStandaloneWrite(guards: Set<unknown>): boolean {
  const execution = {
    name: 'write',
    arguments: { file_path: '/repo/candidate.md', content: 'candidate' },
    agent: { id: 'manual-w', session: { header: { id: 'manual-w', agentPreset: 'kanban-w', cwd: '/repo' } } },
  };
  return [...guards].some((guard) => typeof guard === 'function' && Boolean((guard as (input: typeof execution) => unknown)(execution)));
}

describe('contract publication composition guard', () => {
  it.each(['remote', 'local'] as const)(
    'allows only the registered bound %s publication tool when the trusted port is available',
    async (mode) => {
      const f = await trustedFixture(mode);
      // V2 remote W publishes through the content-only bound tool; wiki_write is legacy-only.
      const toolName = mode === 'remote' ? 'contract_publish' : 'local_w_write';
      const pagePath = mode === 'remote'
        ? `projects/${f.repoSlug}/${f.chain.id}/${f.task.id}_${'a'.repeat(64)}.md`
        : `wiki/sources/${f.chain.id}/${f.task.id}_${'a'.repeat(64)}.md`;
      await expect(f.invokeWTool(toolName, mode === 'remote'
        ? { content: '# trusted publication' }
        : { pagePath: 'ignored-model-value', content: '# trusted publication' },
      )).resolves.toMatchObject(mode === 'remote'
        ? { path: pagePath, kb_url: `https://kb.invalid/#/page/${pagePath}` }
        : { path: pagePath, page_path: pagePath, kb_url: '' });
      expect(f.remote.writes).toBe(1);
      for (const [name, args] of [
        ['write', { file_path: join(f.root, 'raw-bypass.md'), content: 'blocked' }],
        ['edit', { file_path: join(f.root, 'raw-bypass.md'), old_string: 'a', new_string: 'b' }],
        ['bash', { command: 'printf blocked > raw-bypass.md' }],
        ['run_code', { code: "require('node:fs').writeFileSync('raw-bypass.md', 'blocked')" }],
      ] as const) {
        const error = await f.runUnderRegisteredGuards(name, args, () => 'unexpected').catch((caught: unknown) => caught);
        expect(String(error), name).toMatch(/publication.*blocked|write-to-repo-source-denied/);
      }
    },
  );

  it('blocks v2 remote W wiki_write before the registered wiki writer runs', async () => {
    const f = await fixture('remote');
    const pagePath = `projects/${f.repoSlug}/${f.chain.id}/${f.task.id}.md`;
    const checkpoints = f.snapshotEvents.filter((event) => event.kind === 'contract/publication-checkpoint');
    const sourceReaders = (f.kanban as unknown as { readContractArtifact?: unknown }).readContractArtifact;
    let underlyingWrites = 0;

    const error = await f.runUnderRegisteredGuards('wiki_write', {
      pagePath,
      content: 'candidate publication',
      publicationCheckpoint: { state: 'verified' },
      acceptedReview: { status: 'passed' },
    }, async () => {
      underlyingWrites += 1;
      return f.invokeWTool('wiki_write', { pagePath, content: 'candidate publication' });
    }).catch((caught: unknown) => caught);

    expect(checkpoints).toHaveLength(0);
    expect(sourceReaders).toBeUndefined();
    expect(f.remote.writes).toBe(0);
    expect(underlyingWrites).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/contract-v2.*publication.*blocked|publication.*checkpoint/i);
  });

  it('blocks v2 local W filesystem writes inside the KB root before the sink runs', async () => {
    const f = await fixture('local');
    const target = join(f.root, 'projects', 'repo', 'task.md');
    let underlyingWrites = 0;

    const error = await f.runUnderRegisteredGuards('write', { file_path: target, content: 'candidate publication' }, () => {
      underlyingWrites += 1;
      return 'written';
    }).catch((caught: unknown) => caught);

    expect(underlyingWrites).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/contract-v2.*publication.*blocked|publication.*checkpoint/i);
  });

  it('blocks v2 remote W3 wiki_write before the registered wiki writer runs', async () => {
    const f = await fixture('remote', 2, 'w3');
    const pagePath = `projects/${f.repoSlug}/${f.chain.id}/${f.task.id}.md`;
    let underlyingWrites = 0;

    const error = await f.runUnderRegisteredGuards('wiki_write', { pagePath, content: 'final result' }, async () => {
      underlyingWrites += 1;
      return f.invokeWTool('wiki_write', { pagePath, content: 'final result' });
    }).catch((caught: unknown) => caught);

    expect(f.remote.writes).toBe(0);
    expect(underlyingWrites).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/contract-v2.*publication.*blocked|publication.*checkpoint/i);
  });

  it('blocks v2 local W3 filesystem writes inside the KB root before the sink runs', async () => {
    const f = await fixture('local', 2, 'w3');
    const target = join(f.root, 'projects', 'repo', 'result.md');
    let underlyingWrites = 0;

    const error = await f.runUnderRegisteredGuards('write', { file_path: target, content: 'final result' }, () => {
      underlyingWrites += 1;
      return 'written';
    }).catch((caught: unknown) => caught);

    expect(underlyingWrites).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/contract-v2.*publication.*blocked|publication.*checkpoint/i);
  });

  it.each(['w2', 'w3', 'unknown'] as const)('blocks v2 %s run_code before execution callback', async (phase) => {
    const f = await fixture('remote', 2, phase);
    let runCodeCalls = 0;

    const error = await f.runUnderRegisteredGuards('run_code', { code: 'writeFileSync("/tmp/out", "candidate")' }, () => {
      runCodeCalls += 1;
      return 'executed';
    }).catch((caught: unknown) => caught);

    expect(runCodeCalls).toBe(0);
    expect(f.remote.writes).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/contract-v2-.*publication-blocked/);
  });

  it('preserves the V1 W run_code guard behavior', async () => {
    const f = await fixture('remote', 1, 'w2');
    let runCodeCalls = 0;

    const result = await f.runUnderRegisteredGuards('run_code', { code: 'readOnlyProbe()' }, () => {
      runCodeCalls += 1;
      return 'executed';
    });

    expect(result).toBe('executed');
    expect(runCodeCalls).toBe(1);
  });

  it('keeps v2 wiki reads available while publication is blocked', async () => {
    const f = await fixture('remote');
    const pagePath = `projects/${f.repoSlug}/${f.chain.id}/${f.task.id}.md`;

    const result = await f.invokeWTool('wiki_read', { pagePath });

    expect(result).toEqual({ path: pagePath, content: 'readable' });
    expect(f.remote.reads).toBe(1);
    expect(f.remote.writes).toBe(0);
  });

  it('preserves v1 remote wiki publication and local KB write behavior', async () => {
    const remote = await fixture('remote', 1);
    const pagePath = `projects/${remote.repoSlug}/${remote.chain.id}/${remote.task.id}.md`;
    await remote.invokeWTool('wiki_write', { pagePath, content: 'legacy publication' });
    expect(remote.remote.writes).toBe(1);

    const local = await fixture('local', 1);
    let localWrites = 0;
    const target = join(local.root, 'projects', 'repo', 'task.md');
    const result = await local.runUnderRegisteredGuards('write', { file_path: target, content: 'legacy publication' }, () => {
      localWrites += 1;
      return 'written';
    });
    expect(result).toBe('written');
    expect(localWrites).toBe(1);
  });

  it('installs global reviewer tools and post-execute once, then disposes tools before guards with Cordis', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness();
    let scopedContext!: Context;
    let presetInstallCalls = 0;
    const fiber = h.root.plugin((ctx) => {
      scopedContext = h.trackPostExecute(ctx);
      installRolePresetsAfterGuards(scopedContext, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
      installRolePresetsAfterGuards(scopedContext, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
    });

    await fiber;
    const installed = {
      toolDefinitions: h.definitions.size,
      registerCalls: h.registerCalls,
      guards: h.guards.size,
      postExecuteHandlers: h.activePostExecuteHandlers,
    };
    await fiber.dispose();
    let disposedContextError: unknown;
    let disposedContextPresetCalls = 0;
    try {
      installRolePresetsAfterGuards(scopedContext, h.configProvider, f.kanban, () => { disposedContextPresetCalls += 1; });
    } catch (error) {
      disposedContextError = error;
    }
    const afterDisposedContextAttempt = {
      toolDefinitions: h.definitions.size,
      registerCalls: h.registerCalls,
      guards: h.guards.size,
      guardRegisterCalls: h.guardRegisterCalls,
      postExecuteHandlers: h.activePostExecuteHandlers,
      presetInstallCalls,
      disposedContextPresetCalls,
    };
    const disposed = {
      toolDefinitions: h.definitions.size,
      guards: h.guards.size,
      postExecuteHandlers: h.activePostExecuteHandlers,
    };
    const cleanupAfterFirstDispose = [...h.cleanupOrder];
    await fiber.dispose();
    h.removeToolsService();

    expect(installed).toEqual({ toolDefinitions: 4, registerCalls: 4, guards: GLOBAL_ROLE_GUARD_COUNT, postExecuteHandlers: 1 });
    expect(disposed).toEqual({ toolDefinitions: 0, guards: 0, postExecuteHandlers: 0 });
    expect(disposedContextError).toBeInstanceOf(Error);
    expect(String(disposedContextError)).toMatch(/inactive context/i);
    expect(afterDisposedContextAttempt).toEqual({
      toolDefinitions: 0,
      registerCalls: 4,
      guards: 0,
      guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT,
      postExecuteHandlers: 0,
      presetInstallCalls: 2,
      disposedContextPresetCalls: 0,
    });
    expect(cleanupAfterFirstDispose).toContain('post-execute');
    const firstGuardCleanup = cleanupAfterFirstDispose.indexOf('guard');
    expect(cleanupAfterFirstDispose.lastIndexOf('post-execute')).toBeLessThan(firstGuardCleanup);
    const lastToolCleanup = cleanupAfterFirstDispose.reduce((last, entry, index) => entry.startsWith('tool:') ? index : last, -1);
    expect(lastToolCleanup).toBeLessThan(firstGuardCleanup);
    expect(h.cleanupOrder).toEqual(cleanupAfterFirstDispose);
  });

  it('retains global guards when a reviewer disposer fails during Cordis fiber dispose', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failDisposeFor: 'wiki_write' });
    const fiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => undefined);
    });

    await fiber;
    const logStart = h.root.logger.buffer.length;
    await fiber.dispose();
    const cleanupErrors = h.root.logger.buffer.slice(logStart)
      .filter((message) => message.type === 'error')
      .map((message) => String(message.args[0]));
    const failedState = {
      lingeringWikiWrite: h.definitions.has('wiki_write'),
      toolDefinitions: h.definitions.size,
      guards: h.guards.size,
      standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
      postExecuteHandlers: h.activePostExecuteHandlers,
    };
    h.removeToolsService();

    expect(failedState).toEqual({
      lingeringWikiWrite: true,
      toolDefinitions: 1,
      guards: GLOBAL_ROLE_GUARD_COUNT,
      standaloneWriteDenied: true,
      postExecuteHandlers: 0,
    });
    expect(cleanupErrors.join('\n')).toMatch(/runtime preset cleanup failed.*global role guards retained/i);
  });

  it('blocks same-context preset installation after reviewer cleanup fails', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failDisposeFor: 'wiki_write' });
    let scoped!: Context;
    let initialPresetInstallCalls = 0;
    let retryPresetInstallCalls = 0;
    const fiber = h.root.plugin((ctx) => {
      scoped = h.trackPostExecute(ctx);
      installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { initialPresetInstallCalls += 1; });
    });

    await fiber;
    const registerCallsBeforeDispose = h.registerCalls;
    await fiber.dispose();
    const failedCleanupState = {
      toolDefinitions: h.definitions.size,
      lingeringWikiWrite: h.definitions.has('wiki_write'),
      guards: h.guards.size,
      standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
      postExecuteHandlers: h.activePostExecuteHandlers,
      failedDisposalAttempts: h.cleanupOrder.filter((entry) => entry === 'tool-failed:wiki_write').length,
      initialPresetInstallCalls,
    };

    let retryError: unknown;
    try {
      installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { retryPresetInstallCalls += 1; });
    } catch (error) {
      retryError = error;
    }
    const retryState = {
      registerCalls: h.registerCalls,
      toolDefinitions: h.definitions.size,
      guards: h.guards.size,
      retryPresetInstallCalls,
    };
    h.removeToolsService();

    expect(registerCallsBeforeDispose).toBe(4);
    expect(failedCleanupState).toEqual({
      toolDefinitions: 1,
      lingeringWikiWrite: true,
      guards: GLOBAL_ROLE_GUARD_COUNT,
      standaloneWriteDenied: true,
      postExecuteHandlers: 0,
      failedDisposalAttempts: 1,
      initialPresetInstallCalls: 1,
    });
    expect(retryError).toBeInstanceOf(Error);
    expect(String(retryError)).toMatch(/inactive Context/i);
    expect(retryState).toEqual({ registerCalls: 4, toolDefinitions: 1, guards: GLOBAL_ROLE_GUARD_COUNT, retryPresetInstallCalls: 0 });
  });

  it('rejects an already-disposed Context before starting pending recovery and allows a legal fresh owner to recover', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness();
    let blocked = true;
    let cleanupCalls = 0;
    let presetResources = 0;
    let oldContext!: Context;
    let inactiveContext!: Context;
    const install = (ctx: Context) => installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban, () => {
      presetResources += 1;
      registerRoleRuntimeCleanup(ctx, async () => {
        cleanupCalls += 1;
        if (blocked) throw new Error('fixture pending preset cleanup');
        presetResources -= 1;
      });
    });
    const oldFiber = h.root.plugin((ctx) => {
      oldContext = h.trackPostExecute(ctx);
      install(oldContext);
    });
    await oldFiber;
    await oldFiber.dispose();
    const inactiveFiber = h.root.plugin((ctx) => { inactiveContext = ctx; });
    await inactiveFiber;
    await inactiveFiber.dispose();
    blocked = false;
    const rejectedInstall = () => installRolePresetsAfterGuards(inactiveContext, h.configProvider, f.kanban, () => {
      throw new Error('inactive Context published a preset');
    });

    expect(rejectedInstall).toThrowError(expect.objectContaining({ code: 'INACTIVE_EFFECT' }));
    // Let any accidentally detached continuation run; Vitest must report no unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect({ cleanupCalls, presetResources, guards: h.guards.size, tools: h.definitions.size, guardCalls: h.guardRegisterCalls, toolCalls: h.registerCalls })
      .toEqual({ cleanupCalls: 1, presetResources: 1, guards: GLOBAL_ROLE_GUARD_COUNT, tools: 0, guardCalls: GLOBAL_ROLE_GUARD_COUNT, toolCalls: 4 });
    expect(globalGuardsStillBlockStandaloneWrite(h.guards)).toBe(true);
    expect(() => install(oldContext)).toThrow(/inactive Context/);

    const freshFiber = h.root.plugin(async (ctx) => { await install(h.trackPostExecute(ctx)); });
    await freshFiber;
    expect({ cleanupCalls, presetResources, guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers, guardCalls: h.guardRegisterCalls, toolCalls: h.registerCalls })
      .toEqual({ cleanupCalls: 2, presetResources: 1, guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, posts: 1, guardCalls: GLOBAL_ROLE_GUARD_COUNT * 2, toolCalls: 8 });
    await freshFiber.dispose();
    expect({ cleanupCalls, presetResources, guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ cleanupCalls: 3, presetResources: 0, guards: 0, tools: 0, posts: 0 });
    h.removeToolsService();
  });

  it('retains a disposer that fails when cancellation races the actual preset registration', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness();
    const presets = new Map<string, PresetDefinitionLike>();
    const abort = new AbortController();
    let cleanupBlocked = true;
    let cancelFirstRegistration = true;
    let registrations = 0;
    const removeRegistry = h.root.provide('agentPresets', {
      async register(definition: PresetDefinitionLike) {
        if (presets.has(definition.id)) throw new Error('fixture duplicate preset: ' + definition.id);
        presets.set(definition.id, definition);
        registrations += 1;
        if (cancelFirstRegistration) { cancelFirstRegistration = false; abort.abort(); }
        return async () => {
          await Promise.resolve();
          if (cleanupBlocked) throw new Error('fixture cancelled preset cleanup blocked');
          if (presets.get(definition.id) === definition) presets.delete(definition.id);
        };
      },
    } as never);
    const install = (ctx: Context, signal?: AbortSignal) => installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban,
      () => installRolePresets(ctx, { registerWaitMs: 5, signal }));
    const oldFiber = h.root.plugin(async (ctx) => {
      const report = await install(h.trackPostExecute(ctx), abort.signal);
      expect(report.runtimeMode).toBe('aborted');
      expect(report.runtimeRegistered).toEqual([]);
    });
    await oldFiber;
    await oldFiber.dispose();
    expect(presets.size).toBe(1);
    expect(h.guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    let retryError: unknown;
    const retryFiber = h.root.plugin(async (ctx) => {
      try { await install(h.trackPostExecute(ctx)); } catch (error) { retryError = error; }
    });
    await retryFiber;
    await retryFiber.dispose();
    expect(retryError).toBeInstanceOf(Error);
    expect(registrations).toBe(1);
    expect(h.guardRegisterCalls).toBe(GLOBAL_ROLE_GUARD_COUNT);
    cleanupBlocked = false;
    const freshFiber = h.root.plugin(async (ctx) => { await install(h.trackPostExecute(ctx)); });
    await freshFiber;
    expect(presets.size).toBe(7);
    expect(registrations).toBe(8);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, posts: 1 });
    await freshFiber.dispose();
    expect(presets.size).toBe(0);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: 0, tools: 0, posts: 0 });
    removeRegistry();
    h.removeToolsService();
  });

  it('retains partial preset cleanup after the actual installer rejects readiness and recovers after both causes are removed', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness();
    const preexisting = { id: 'kanban-v', plugins: [] };
    const presets = new Map<string, PresetDefinitionLike>([['kanban-v', preexisting]]);
    let cleanupBlocked = true;
    let registrations = 0;
    const removeRegistry = h.root.provide('agentPresets', {
      async register(definition: PresetDefinitionLike) {
        if (presets.has(definition.id)) throw new Error('Duplicate agent preset: ' + definition.id);
        presets.set(definition.id, definition);
        registrations += 1;
        return async () => {
          await Promise.resolve();
          if (definition.id === 'kanban-w' && cleanupBlocked) throw new Error('fixture partial preset cleanup blocked');
          if (presets.get(definition.id) === definition) presets.delete(definition.id);
        };
      },
    } as never);
    const install = (ctx: Context) => installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban,
      () => installRolePresets(ctx, { registerWaitMs: 5 }));
    let installationError: unknown;
    let oldContext!: Context;
    const oldFiber = h.root.plugin(async (ctx) => {
      oldContext = h.trackPostExecute(ctx);
      try { await install(oldContext); } catch (error) { installationError = error; }
    });
    await oldFiber;
    expect(String(installationError)).toMatch(/readiness rejected.*cleanup failed/);
    await oldFiber.dispose();
    expect(h.guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect([...presets.keys()]).toEqual(['kanban-v', 'kanban-w']);
    expect(presets.get('kanban-v')).toBe(preexisting);
    expect(() => install(oldContext)).toThrow(/inactive Context/);
    const firstRegistrations = registrations;
    let retryError: unknown;
    const retryFiber = h.root.plugin(async (ctx) => {
      try { await install(h.trackPostExecute(ctx)); } catch (error) { retryError = error; }
    });
    await retryFiber;
    await retryFiber.dispose();
    expect(retryError).toBeInstanceOf(Error);
    expect(registrations).toBe(firstRegistrations);
    expect(h.guardRegisterCalls).toBe(GLOBAL_ROLE_GUARD_COUNT);
    cleanupBlocked = false;
    presets.delete('kanban-v'); // Remove the separately owned incompatible registry definition.
    const freshFiber = h.root.plugin(async (ctx) => { await install(h.trackPostExecute(ctx)); });
    await freshFiber;
    expect(presets.size).toBe(7);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, posts: 1 });
    await freshFiber.dispose();
    expect(presets.size).toBe(0);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: 0, tools: 0, posts: 0 });
    removeRegistry();
    h.removeToolsService();
  });

  it('retains the actual preset installer disposer until a same-root recovery removes its resource', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness();
    const presets = new Map<string, PresetDefinitionLike>();
    const cleanups: string[] = [];
    let cleanupBlocked = true;
    let presetRegistrations = 0;
    const removeRegistry = h.root.provide('agentPresets', {
      async register(definition: PresetDefinitionLike) {
        if (presets.has(definition.id)) throw new Error('fixture duplicate preset: ' + definition.id);
        presets.set(definition.id, definition);
        presetRegistrations += 1;
        return async () => {
          await Promise.resolve();
          if (definition.id === 'kanban-w' && cleanupBlocked) throw new Error('fixture actual preset cleanup blocked');
          if (presets.get(definition.id) === definition) {
            presets.delete(definition.id);
            cleanups.push(definition.id);
          }
        };
      },
    } as never);
    const install = (ctx: Context) => installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban,
      () => installRolePresets(ctx, { registerWaitMs: 5 }));
    let oldContext!: Context;
    const oldFiber = h.root.plugin(async (ctx) => {
      oldContext = h.trackPostExecute(ctx);
      await install(oldContext);
    });
    await oldFiber;
    const installed = presetRegistrations;
    expect(installed).toBeGreaterThan(1);
    await oldFiber.dispose();
    expect([...presets.keys()]).toEqual(['kanban-w']);
    expect(cleanups).toHaveLength(installed - 1);
    expect(h.guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(() => install(oldContext)).toThrow(/inactive Context/);
    let retryError: unknown;
    const retryFiber = h.root.plugin(async (ctx) => {
      try { await install(h.trackPostExecute(ctx)); } catch (error) { retryError = error; }
    });
    await retryFiber;
    await retryFiber.dispose();
    expect(retryError).toBeInstanceOf(Error);
    expect([...presets.keys()]).toEqual(['kanban-w']);
    expect(presetRegistrations).toBe(installed);
    expect(h.guardRegisterCalls).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(cleanups).toHaveLength(installed - 1);
    cleanupBlocked = false;
    let dispatcherStarts = 0;
    const freshFiber = h.root.plugin(async (ctx) => {
      // Match index.ts: normalize the installation result, then await the dispatcher barrier.
      const installation = Promise.resolve(install(h.trackPostExecute(ctx)));
      await startDispatcherAfterRolePresets(installation, () => {
        expect({ guards: h.guards.size, tools: h.definitions.size, presets: presets.size })
          .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, presets: installed });
        dispatcherStarts += 1;
      });
    });
    await freshFiber;
    expect(dispatcherStarts).toBe(1);
    expect(presets.size).toBe(installed);
    expect(presetRegistrations).toBe(installed * 2);
    expect(cleanups).toHaveLength(installed);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, posts: 1 });
    await freshFiber.dispose();
    expect(presets.size).toBe(0);
    expect(cleanups).toHaveLength(installed * 2);
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers })
      .toEqual({ guards: 0, tools: 0, posts: 0 });
    expect(() => install(oldContext)).toThrow(/inactive Context/);
    removeRegistry();
    h.removeToolsService();
  });

  it.each(['preset', 'reviewer'] as const)('recovers failed %s cleanup before a fresh same-root Fiber may install', async (resource) => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness(resource === 'reviewer' ? { failDisposeFor: 'wiki_search', disposeFailures: 2 } : {});
    let cleanupBlocked = true;
    let presetResources = 0;
    let presetCleanupCalls = 0;
    let oldContext!: Context;
    const install = (ctx: Context) => installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban, () => {
      presetResources += 1;
      registerRoleRuntimeCleanup(ctx, async () => {
        presetCleanupCalls += 1;
        if (resource === 'preset' && cleanupBlocked) throw new Error('fixture preset cleanup blocked');
        presetResources -= 1;
      });
    });
    const oldFiber = h.root.plugin((ctx) => {
      oldContext = h.trackPostExecute(ctx);
      install(oldContext);
    });
    await oldFiber;
    await oldFiber.dispose();
    const retained = { guards: h.guards.size, tools: h.definitions.size, presetResources, denied: globalGuardsStillBlockStandaloneWrite(h.guards) };
    let oldError: unknown;
    try { await install(oldContext); } catch (error) { oldError = error; }
    const beforeRetry = { guards: h.guardRegisterCalls, tools: h.registerCalls };
    let retryError: unknown;
    const retryFiber = h.root.plugin(async (ctx) => {
      try { await install(h.trackPostExecute(ctx)); } catch (error) { retryError = error; }
    });
    await retryFiber;
    const afterRetry = { guards: h.guardRegisterCalls, tools: h.registerCalls };
    await retryFiber.dispose();

    // The old failed callback must remain owned; a sibling cannot install over it.
    expect(retryError).toBeInstanceOf(Error);
    expect(String(retryError)).toMatch(/cleanup/);
    expect(afterRetry).toEqual(beforeRetry);
    expect(oldError).toBeInstanceOf(Error);
    expect(String(oldError)).toMatch(/inactive Context/);
    expect(retained).toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: resource === 'preset' ? 0 : 1, presetResources: resource === 'preset' ? 1 : 0, denied: true });
    cleanupBlocked = false;
    let freshContext!: Context;
    const freshFiber = h.root.plugin(async (ctx) => {
      freshContext = h.trackPostExecute(ctx);
      await install(freshContext);
      await installRolePresetsAfterGuards(freshContext, h.configProvider, f.kanban, () => undefined);
    });
    await freshFiber;
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers, presetResources })
      .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 4, posts: 1, presetResources: 1 });
    expect({ guards: h.guardRegisterCalls, tools: h.registerCalls }).toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT * 2, tools: 8 });
    expect(() => install(oldContext)).toThrow(/inactive Context/);
    expect(globalGuardsStillBlockStandaloneWrite(h.guards)).toBe(true);
    await freshFiber.dispose();
    expect({ guards: h.guards.size, tools: h.definitions.size, posts: h.activePostExecuteHandlers, presetResources })
      .toEqual({ guards: 0, tools: 0, posts: 0, presetResources: 0 });
    expect(presetCleanupCalls).toBe(resource === 'preset' ? 4 : 2);
    h.removeToolsService();
  });

  it('retries failed root guard cleanup in a new Fiber and rejects the disposed Context', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failGuardDisposeAt: 2, guardDisposeFailures: 2 });
    let disposedScoped!: Context;
    const firstFiber = h.root.plugin((ctx) => {
      disposedScoped = h.trackPostExecute(ctx);
      installRolePresetsAfterGuards(disposedScoped, h.configProvider, f.kanban, () => undefined);
    });

    await firstFiber;
    expect({ guards: h.guards.size, guardRegisterCalls: h.guardRegisterCalls, toolDefinitions: h.definitions.size, registerCalls: h.registerCalls, postExecuteHandlers: h.activePostExecuteHandlers })
      .toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT, toolDefinitions: 4, registerCalls: 4, postExecuteHandlers: 1 });
    await firstFiber.dispose();
    const failedCleanup = {
      guards: h.guards.size,
      guardRegisterCalls: h.guardRegisterCalls,
      lingeringGuardFailures: h.cleanupOrder.filter((entry) => entry === 'guard-failed:2').length,
      toolDefinitions: h.definitions.size,
      postExecuteHandlers: h.activePostExecuteHandlers,
    };
    h.trackRootPostExecute();

    let disposedContextError: unknown;
    try {
      installRolePresetsAfterGuards(disposedScoped, h.configProvider, f.kanban, () => undefined);
    } catch (error) {
      disposedContextError = error;
    }
    const afterDisposedContextAttempt = { guards: h.guards.size, guardRegisterCalls: h.guardRegisterCalls, toolDefinitions: h.definitions.size, registerCalls: h.registerCalls };

    let pendingRetryError: unknown;
    let pendingPresetCalls = 0;
    const pendingRetryFiber = h.root.plugin((ctx) => {
      try {
        installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban, () => { pendingPresetCalls += 1; });
      } catch (error) {
        pendingRetryError = error;
      }
    });
    await pendingRetryFiber;
    const stillPending = {
      guards: h.guards.size,
      guardRegisterCalls: h.guardRegisterCalls,
      toolDefinitions: h.definitions.size,
      registerCalls: h.registerCalls,
      postExecuteHandlers: h.activePostExecuteHandlers,
      pendingPresetCalls,
    };
    await pendingRetryFiber.dispose();

    let reinstalled!: { guards: number; guardRegisterCalls: number; standaloneWriteDenied: boolean; toolDefinitions: number; registerCalls: number; postExecuteHandlers: number };
    let reinstalledFiber!: { dispose: () => Promise<void> };
    reinstalledFiber = h.root.plugin((ctx) => {
      installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban, () => undefined);
      installRolePresetsAfterGuards(ctx, h.configProvider, f.kanban, () => undefined);
      reinstalled = {
        guards: h.guards.size,
        guardRegisterCalls: h.guardRegisterCalls,
        standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
        toolDefinitions: h.definitions.size,
        registerCalls: h.registerCalls,
        postExecuteHandlers: h.activePostExecuteHandlers,
      };
    });
    await reinstalledFiber;
    await reinstalledFiber.dispose();
    const afterFinalDispose = { guards: h.guards.size, toolDefinitions: h.definitions.size, postExecuteHandlers: h.activePostExecuteHandlers };
    h.removeToolsService();

    expect(failedCleanup).toEqual({ guards: 1, guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT, lingeringGuardFailures: 1, toolDefinitions: 0, postExecuteHandlers: 0 });
    expect(disposedContextError).toBeInstanceOf(Error);
    expect(String(disposedContextError)).toMatch(/inactive context|fresh context/i);
    expect(afterDisposedContextAttempt).toEqual({ guards: 1, guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT, toolDefinitions: 0, registerCalls: 4 });
    expect(pendingRetryError).toBeInstanceOf(Error);
    expect(String(pendingRetryError)).toMatch(/global role guard cleanup pending/i);
    expect(stillPending).toEqual({ guards: 1, guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT, toolDefinitions: 0, registerCalls: 4, postExecuteHandlers: 0, pendingPresetCalls: 0 });
    expect(reinstalled).toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, guardRegisterCalls: GLOBAL_ROLE_GUARD_COUNT * 2, standaloneWriteDenied: true, toolDefinitions: 4, registerCalls: 8, postExecuteHandlers: 1 });
    expect(afterFinalDispose).toEqual({ guards: 0, toolDefinitions: 0, postExecuteHandlers: 0 });
  });

  it('retains and retries a partial global guard rollback disposer in a new same-root Fiber', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failGuardRegisterAt: 4, failGuardDisposeAt: 2 });
    let initialError: unknown;
    let partialFailure: Record<string, unknown> | undefined;
    let disposedContext!: Context;
    const firstFiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      disposedContext = scoped;
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => undefined);
      } catch (error) {
        initialError = error;
      }
      partialFailure = {
        guards: h.guards.size,
        guardRegisterCalls: h.guardRegisterCalls,
        retainedGuardFailures: h.cleanupOrder.filter((entry) => entry === 'guard-failed:2').length,
        toolDefinitions: h.definitions.size,
      };
    });

    await firstFiber;
    await firstFiber.dispose();
    let recoveryError: unknown;
    const reinstalled = {
      guards: 0,
    };
    let disposedContextError: unknown;
    let disposedContextPresetCalls = 0;
    let recoveryFiber!: { dispose: () => Promise<void> };
    recoveryFiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => undefined);
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => undefined);
        Object.assign(reinstalled, {
          guards: h.guards.size,
          guardRegisterCalls: h.guardRegisterCalls,
          standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
          toolDefinitions: h.definitions.size,
          registerCalls: h.registerCalls,
          postExecuteHandlers: h.activePostExecuteHandlers,
        });
      } catch (error) {
        recoveryError = error;
      }
    });
    await recoveryFiber;
    try {
      installRolePresetsAfterGuards(disposedContext, h.configProvider, f.kanban, () => { disposedContextPresetCalls += 1; });
    } catch (error) {
      disposedContextError = error;
    }
    const afterDisposedContextAttempt = {
      guards: h.guards.size,
      guardRegisterCalls: h.guardRegisterCalls,
      toolDefinitions: h.definitions.size,
      registerCalls: h.registerCalls,
      postExecuteHandlers: h.activePostExecuteHandlers,
      disposedContextPresetCalls,
    };
    await recoveryFiber.dispose();
    const afterDispose = { guards: h.guards.size, toolDefinitions: h.definitions.size, postExecuteHandlers: h.activePostExecuteHandlers };
    h.removeToolsService();

    expect(initialError).toBeInstanceOf(Error);
    expect(String(initialError)).toContain('fixture global guard registration failed');
    expect(partialFailure).toEqual({ guards: 1, guardRegisterCalls: 4, retainedGuardFailures: 1, toolDefinitions: 0 });
    expect(recoveryError).toBeUndefined();
    expect(reinstalled).toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, guardRegisterCalls: 4 + GLOBAL_ROLE_GUARD_COUNT, standaloneWriteDenied: true, toolDefinitions: 4, registerCalls: 4, postExecuteHandlers: 1 });
    expect(disposedContextError).toBeInstanceOf(Error);
    expect(String(disposedContextError)).toMatch(/inactive context/i);
    expect(afterDisposedContextAttempt).toEqual({
      guards: GLOBAL_ROLE_GUARD_COUNT,
      guardRegisterCalls: 4 + GLOBAL_ROLE_GUARD_COUNT,
      toolDefinitions: 4,
      registerCalls: 4,
      postExecuteHandlers: 1,
      disposedContextPresetCalls: 0,
    });
    expect(afterDispose).toEqual({ guards: 0, toolDefinitions: 0, postExecuteHandlers: 0 });
  });

  it('keeps a failed standalone tool disposer available for retry', async () => {
    const h = cordisRuntimeHarness({ failDisposeFor: 'wiki_write' });
    let dispose!: () => void;
    const fiber = h.root.plugin((ctx) => {
      dispose = registerStandaloneReviewerTools(ctx, h.configProvider);
    });

    await fiber;
    expect(() => dispose()).toThrow(/standalone reviewer tool disposal failed/);
    expect(h.definitions.has('wiki_write')).toBe(true);
    dispose();
    const remainingTools = h.definitions.size;
    await fiber.dispose();
    h.removeToolsService();

    expect(remainingTools).toBe(0);
  });

  it('rolls back partial standalone tool registration while retaining global guards', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failRegisterAt: 3 });
    let caught: unknown;
    let presetInstallCalls = 0;
    const fiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
      } catch (error) {
        caught = error;
      }
    });

    await fiber;
    const failedState = {
      toolDefinitions: h.definitions.size,
      guards: h.guards.size,
      standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
      postExecuteHandlers: h.activePostExecuteHandlers,
      presetInstallCalls,
    };
    await fiber.dispose();
    h.removeToolsService();

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain('fixture registry registration failed');
    expect(failedState).toEqual({ toolDefinitions: 0, guards: GLOBAL_ROLE_GUARD_COUNT, standaloneWriteDenied: true, postExecuteHandlers: 0, presetInstallCalls: 0 });
  });

  it('retains global guards when partial reviewer rollback keeps failing through Cordis fiber disposal', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failRegisterAt: 3, failDisposeFor: 'ocr_review', disposeFailures: Number.POSITIVE_INFINITY });
    let caught: unknown;
    let presetInstallCalls = 0;
    const fiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
      } catch (error) {
        caught = error;
      }
    });

    await fiber;
    const beforeDispose = {
      toolDefinitions: h.definitions.size,
      lingeringOcrReview: h.definitions.has('ocr_review'),
      registerCalls: h.registerCalls,
      guards: h.guards.size,
      standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
      postExecuteHandlers: h.activePostExecuteHandlers,
      failedDisposalAttempts: h.cleanupOrder.filter((entry) => entry === 'tool-failed:ocr_review').length,
      presetInstallCalls,
    };
    const logStart = h.root.logger.buffer.length;
    await fiber.dispose();
    const cleanupErrors = h.root.logger.buffer.slice(logStart)
      .filter((message) => message.type === 'error')
      .map((message) => String(message.args[0]));
    const afterDispose = {
      toolDefinitions: h.definitions.size,
      lingeringOcrReview: h.definitions.has('ocr_review'),
      guards: h.guards.size,
      standaloneWriteDenied: globalGuardsStillBlockStandaloneWrite(h.guards),
      postExecuteHandlers: h.activePostExecuteHandlers,
      failedDisposalAttempts: h.cleanupOrder.filter((entry) => entry === 'tool-failed:ocr_review').length,
    };
    h.removeToolsService();

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain('fixture registry registration failed');
    expect(beforeDispose).toEqual({
      toolDefinitions: 1,
      lingeringOcrReview: true,
      registerCalls: 3,
      guards: GLOBAL_ROLE_GUARD_COUNT,
      standaloneWriteDenied: true,
      postExecuteHandlers: 0,
      failedDisposalAttempts: 2,
      presetInstallCalls: 0,
    });
    expect(afterDispose).toEqual({
      toolDefinitions: 1,
      lingeringOcrReview: true,
      guards: GLOBAL_ROLE_GUARD_COUNT,
      standaloneWriteDenied: true,
      postExecuteHandlers: 0,
      failedDisposalAttempts: 3,
    });
    expect(cleanupErrors.join('\n')).toMatch(/runtime preset cleanup failed.*global role guards retained/i);
  });

  it('blocks preset installation on the same context while reviewer cleanup remains pending', async () => {
    const f = await fixture('remote', 1, 'w2');
    const h = cordisRuntimeHarness({ failRegisterAt: 3, failDisposeFor: 'ocr_review', disposeFailures: Number.POSITIVE_INFINITY });
    let initialError: unknown;
    let retryError: unknown;
    let presetInstallCalls = 0;
    const fiber = h.root.plugin((ctx) => {
      const scoped = h.trackPostExecute(ctx);
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
      } catch (error) {
        initialError = error;
      }
      try {
        installRolePresetsAfterGuards(scoped, h.configProvider, f.kanban, () => { presetInstallCalls += 1; });
      } catch (error) {
        retryError = error;
      }
    });

    await fiber;
    const pendingState = {
      toolDefinitions: h.definitions.size,
      registerCalls: h.registerCalls,
      guards: h.guards.size,
      presetInstallCalls,
    };
    await fiber.dispose();
    h.removeToolsService();

    expect(initialError).toBeInstanceOf(Error);
    expect(retryError).toBeInstanceOf(Error);
    expect(String(retryError)).toMatch(/reviewer tool cleanup pending/i);
    expect(pendingState).toEqual({ toolDefinitions: 1, registerCalls: 3, guards: GLOBAL_ROLE_GUARD_COUNT, presetInstallCalls: 0 });
  });

  it('disposes the first standalone tool when the second registry registration fails', async () => {
    const h = cordisRuntimeHarness({ failRegisterAt: 2 });
    let caught: unknown;
    const fiber = h.root.plugin((ctx) => {
      try {
        registerStandaloneReviewerTools(ctx, h.configProvider);
      } catch (error) {
        caught = error;
      }
    });

    await fiber;
    const failedState = {
      toolDefinitions: h.definitions.size,
      firstToolDisposers: h.cleanupOrder.filter((entry) => entry.startsWith('tool:')).length,
      registerCalls: h.registerCalls,
    };
    await fiber.dispose();
    h.removeToolsService();

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain('fixture registry registration failed');
    expect(failedState).toEqual({ toolDefinitions: 0, firstToolDisposers: 1, registerCalls: 2 });
  });

  it('fails closed when a Cordis host has guards but no standalone tool registry', async () => {
    const root = new Context();
    const guards = new Set<unknown>();
    const removeToolsService = root.provide('tools', {
      guard(guard: unknown) {
        guards.add(guard);
        return () => { guards.delete(guard); };
      },
    } as never);
    let caught: unknown;
    let presetInstallCalls = 0;
    const fiber = root.plugin((ctx) => {
      try {
        installRolePresetsAfterGuards(ctx, {
          mode: 'remote',
          getEffective: () => ({ wikiVault: { pagePrefix: 'projects/' }, wikiWritePresets: [] }),
        } as never, {} as never, () => { presetInstallCalls += 1; });
      } catch (error) {
        caught = error;
      }
    });

    await fiber;
    const guardCountAfterRegistrationFailure = guards.size;
    const standaloneWriteDenied = globalGuardsStillBlockStandaloneWrite(guards);
    await fiber.dispose();
    removeToolsService();

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toContain('standalone reviewer tool registry unavailable');
    expect(presetInstallCalls).toBe(0);
    expect(guardCountAfterRegistrationFailure).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(standaloneWriteDenied).toBe(true);
  });
});
