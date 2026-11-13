import { describe, expect, it, vi } from 'vitest';
import { registerRoleRuntimeCleanup } from '../../src/roles/runtime-lifecycle.js';
import { registerPrdCollectChild, registerPrefetchChild, unregisterPrefetchChild, unregisterPrdCollectChild } from '../../src/roles/toolsets.js';

/** 全局角色护栏总数：与 src/dispatcher/assembly.ts registerGlobalRoleGuards 注册的护栏一一对应
 *  （预取护栏、prd-collect 护栏、完成态角色会话护栏、子代理树护栏、蜂群主会话护栏、
 *  独立 W / PT / DT 护栏）。护栏按注册顺序编号，销毁时逆序执行。 */
const GLOBAL_ROLE_GUARD_COUNT = 8;

function makeContext(
  get: (name: string) => unknown,
  effects: Array<() => Promise<void>> = [],
) {
  const context: { get: typeof get; root?: unknown; effect: (execute: () => () => unknown) => () => Promise<void> } = {
    get,
    effect(execute: () => () => unknown) {
      const cleanup = execute();
      const dispose = async () => { await cleanup(); };
      effects.push(dispose);
      return dispose;
    },
  };
  context.root = context;
  return context;
}

describe('role guard startup barrier', () => {
  it('runs preset installation only after all global execution guards are registered', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    expect(installRolePresetsAfterGuards).toBeTypeOf('function');
    const guards: unknown[] = [];
    const ctx = makeContext((name) => name === 'tools' ? { guard: (guard: unknown) => { guards.push(guard); return () => {}; } } : undefined);
    let observedGuardCount = 0;

    installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, () => {
      observedGuardCount = guards.length;
      // 首个注册的全局 guard 是预取写护栏：身份锚是运行时登记的子会话 id，未登记者不受约束。
      const prefetchGuard = guards[0] as (execution: unknown) => string | undefined;
      const child = (id: string) => ({ name: 'write', agent: { session: { header: { id, parentSession: 'session_main', origin: 'subagent' } } } });
      registerPrefetchChild('startup-prefetch-child');
      try {
        expect(prefetchGuard(child('startup-prefetch-child'))).toContain('prefetch-tool-denied');
        expect(prefetchGuard(child('unregistered-child'))).toBeUndefined();
      } finally {
        unregisterPrefetchChild('startup-prefetch-child');
      }
    });

    expect(observedGuardCount).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(guards).toHaveLength(GLOBAL_ROLE_GUARD_COUNT);
  });

  it('installs the prd-collect execution guard as the second global guard', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const guards: unknown[] = [];
    const ctx = makeContext((name) => name === 'tools' ? { guard: (guard: unknown) => { guards.push(guard); return () => {}; } } : undefined);

    installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, () => {});

    // 第 2 个注册的全局护栏是 PRD 采集护栏：web_fetch 不在参数级白名单内。
    const prdCollectGuard = guards[1] as (execution: unknown) => string | undefined;
    expect(prdCollectGuard).toBeTypeOf('function');
    const child = { name: 'write', agent: { session: { header: { id: 'startup-prd-child', parentSession: 'session_main', origin: 'subagent' } } } };
    registerPrdCollectChild('startup-prd-child', ['mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__read_text', 'skill'], {
      sourceUrl: 'https://example.invalid/prd',
      taskLabel: 'prd-collect-startup',
      skills: [],
    });
    try {
      expect(prdCollectGuard(child)).toContain('prd-collect-tool-denied');
      expect(prdCollectGuard({ name: 'web_fetch', arguments: { url: 'https://example.invalid/prd' }, agent: child.agent })).toContain('prd-collect-tool-denied');
      expect(prdCollectGuard({ name: 'skill', arguments: { name: 'unlisted' }, agent: child.agent })).toContain('prd-collect-tool-denied');
    } finally {
      unregisterPrdCollectChild('startup-prd-child');
    }
  });

  it('skips preset installation if a required global guard cannot be installed', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const ctx = makeContext(() => undefined);
    const installPresets = vi.fn();

    expect(() => installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, installPresets))
      .toThrow('required global ToolGuard unavailable');
    expect(installPresets).not.toHaveBeenCalled();
  });

  it('does not start the dispatcher until asynchronous preset registration finishes', async () => {
    const { startDispatcherAfterRolePresets } = await import('../../src/dispatcher/assembly.js');
    expect(startDispatcherAfterRolePresets).toBeTypeOf('function');
    let resolveInstallation!: () => void;
    const installation = new Promise<void>((resolve) => { resolveInstallation = resolve; });
    let starts = 0;

    const starting = startDispatcherAfterRolePresets(installation, () => { starts += 1; });
    expect(starts).toBe(0);
    resolveInstallation();
    await starting;
    expect(starts).toBe(1);
  });

  it('does not start the dispatcher if the plugin is disposed while preset registration is pending', async () => {
    const { startDispatcherAfterRolePresets } = await import('../../src/dispatcher/assembly.js');
    let resolveInstallation!: () => void;
    const installation = new Promise<void>((resolve) => { resolveInstallation = resolve; });
    const controller = new AbortController();
    let starts = 0;

    const starting = startDispatcherAfterRolePresets(installation, () => { starts += 1; }, controller.signal);
    controller.abort();
    resolveInstallation();
    await starting;
    expect(starts).toBe(0);
  });

  it('awaits preset installation and unregisters presets before global role guards', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const order: string[] = [];
    const effects: Array<() => Promise<void>> = [];
    let registrations = 0;
    const ctx = makeContext((name) => name === 'tools' ? { guard: () => {
      const id = ++registrations;
      return () => { order.push(`guard-${id}`); };
    } } : undefined, effects);
    let finishInstallation!: () => void;
    const installation = new Promise<void>((resolve) => {
      finishInstallation = () => {
        registerRoleRuntimeCleanup(ctx as never, async () => { order.push('preset'); });
        resolve();
      };
    });

    installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, () => installation);
    const disposing = effects[0]!();
    await Promise.resolve();
    expect(order).toEqual([]);

    finishInstallation();
    await disposing;

    expect(order).toEqual(['preset', ...Array.from(
      { length: GLOBAL_ROLE_GUARD_COUNT },
      (_, index) => `guard-${GLOBAL_ROLE_GUARD_COUNT - index}`,
    )]);
  });

  it('retains global guards if any runtime preset disposer fails', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const guards = new Set<unknown>();
    const pluginEffects: Array<() => Promise<void>> = [];
    const rootEffects: Array<() => Promise<void>> = [];
    const makeTools = (owner: ReturnType<typeof makeContext>) => ({
      guard: (guard: unknown) => {
        guards.add(guard);
        return owner.effect(() => () => { guards.delete(guard); });
      },
    });
    let rootCtx: ReturnType<typeof makeContext>;
    rootCtx = makeContext((name) => name === 'tools' ? makeTools(rootCtx) : undefined, rootEffects);
    const pluginCtx = makeContext((name) => name === 'tools' ? makeTools(pluginCtx) : undefined, pluginEffects);
    pluginCtx.root = rootCtx;

    installRolePresetsAfterGuards(pluginCtx as never, { getEffective: () => ({}) } as never, {} as never, () => {
      registerRoleRuntimeCleanup(pluginCtx as never, async () => { throw new Error('unregister failed'); });
      registerRoleRuntimeCleanup(pluginCtx as never, async () => {});
    });

    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    await Promise.allSettled(pluginEffects.map((dispose) => dispose())); // Cordis unload starts sibling effects concurrently.
    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);

    await Promise.all(rootEffects.map((dispose) => dispose()));
    expect(guards.size).toBe(0);
  });

  it('rolls back every partially registered guard even when a disposer throws', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    let registrations = 0;
    const disposed: number[] = [];
    const ctx = makeContext((name: string) => name === 'tools' ? { guard: () => {
        registrations += 1;
        const id = registrations;
        if (id === 4) throw new Error('registration failed');
        return () => { disposed.push(id); if (id === 2) throw new Error('dispose failed'); };
      } } : undefined);
    const installPresets = vi.fn();

    expect(() => installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, installPresets))
      .toThrow('registration failed');
    expect(disposed).toEqual([3, 2, 1]);
    expect(installPresets).not.toHaveBeenCalled();
  });

  it('waits for asynchronous cleanup and blocks sibling recovery without installing duplicate resources', async () => {
    const { installRolePresetsAfterGuards, registerGlobalRoleGuards } = await import('../../src/dispatcher/assembly.js');
    const guards = new Set<unknown>();
    const tools = { guard: (guard: unknown) => { guards.add(guard); return () => { guards.delete(guard); }; } };
    const effects: Array<() => Promise<void>> = [];
    const old = makeContext((name) => name === 'tools' ? tools : undefined, effects);
    const config = { getEffective: () => ({}) } as never;
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
    const disposePreset = vi.fn(() => cleanup);
    installRolePresetsAfterGuards(old as never, config, {} as never, () => {
      registerRoleRuntimeCleanup(old as never, disposePreset);
    });
    const firstDisposal = effects[0]!();
    const repeatedDisposal = effects[0]!();
    const freshEffects: Array<() => Promise<void>> = [];
    const fresh = makeContext(old.get, freshEffects);
    fresh.root = old.root;
    const sibling = makeContext(old.get);
    sibling.root = old.root;
    const installPreset = vi.fn();
    const recovery = installRolePresetsAfterGuards(fresh as never, config, {} as never, installPreset);
    expect(() => installRolePresetsAfterGuards(sibling as never, config, {} as never, vi.fn())).toThrow(/cleanup recovery pending/);
    expect(() => registerGlobalRoleGuards(sibling as never, config, {} as never)).toThrow(/cleanup pending/);
    expect(() => installRolePresetsAfterGuards(old as never, config, {} as never, vi.fn())).toThrow(/inactive Context/);
    await Promise.resolve();
    await Promise.resolve();
    expect(disposePreset).toHaveBeenCalledTimes(1);
    expect(installPreset).not.toHaveBeenCalled();
    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    finishCleanup();
    await Promise.all([firstDisposal, repeatedDisposal, recovery]);
    expect(disposePreset).toHaveBeenCalledTimes(1);
    expect(installPreset).toHaveBeenCalledTimes(1);
    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    await freshEffects[0]!();
    expect(guards.size).toBe(0);
  });

  it('does not publish presets or start a dispatcher if a fresh recovery Context is disposed while awaiting cleanup', async () => {
    const { installRolePresetsAfterGuards, startDispatcherAfterRolePresets } = await import('../../src/dispatcher/assembly.js');
    const guards = new Set<unknown>();
    const tools = { guard: (guard: unknown) => { guards.add(guard); return () => { guards.delete(guard); }; } };
    const oldEffects: Array<() => Promise<void>> = [];
    const old = makeContext((name) => name === 'tools' ? tools : undefined, oldEffects);
    const config = { getEffective: () => ({}) } as never;
    let finishCleanup!: () => void;
    installRolePresetsAfterGuards(old as never, config, {} as never, () => {
      registerRoleRuntimeCleanup(old as never, () => new Promise<void>((resolve) => { finishCleanup = resolve; }));
    });
    const oldDisposal = oldEffects[0]!();
    const freshEffects: Array<() => Promise<void>> = [];
    const fresh = makeContext(old.get, freshEffects);
    fresh.root = old.root;
    const installPreset = vi.fn();
    const installation = Promise.resolve(installRolePresetsAfterGuards(fresh as never, config, {} as never, installPreset));
    const starts = vi.fn();
    const starting = startDispatcherAfterRolePresets(installation, starts);
    const rejected = expect(starting).rejects.toThrow(/inactive Context/);
    const freshDisposal = freshEffects[0]!();
    await Promise.resolve();
    await Promise.resolve();
    finishCleanup();
    await Promise.all([oldDisposal, freshDisposal, rejected]);
    expect(installPreset).not.toHaveBeenCalled();
    expect(starts).not.toHaveBeenCalled();
    expect(guards.size).toBe(0);
  });

  it('cleans installed resources after installation rejects and keeps the old Context inactive', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const order: string[] = [];
    const effects: Array<() => Promise<void>> = [];
    const ctx = makeContext((name) => name === 'tools' ? { guard: () => () => { order.push('guard'); } } : undefined, effects);
    const installation = installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, async () => {
      await Promise.resolve();
      registerRoleRuntimeCleanup(ctx as never, () => { order.push('preset'); });
      throw new Error('installation failed');
    });
    const rejected = expect(installation).rejects.toThrow('installation failed');
    const disposing = effects[0]!();
    await Promise.all([rejected, disposing]);
    expect(order).toEqual(['preset', ...Array(GLOBAL_ROLE_GUARD_COUNT).fill('guard')]);
    expect(() => installRolePresetsAfterGuards(ctx as never, {} as never, {} as never, vi.fn())).toThrow(/inactive Context/);
  });

  it('deduplicates active registration and recovers failed cleanup only through a fresh Context', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const guards = new Set<unknown>();
    const disposers: Array<() => Promise<void>> = [];
    const disposed: number[] = [];
    let registrations = 0;
    let failed = false;
    const tools = { guard: (guard: unknown) => {
      guards.add(guard);
      const id = ++registrations;
      return () => {
        disposed.push(id);
        if (id === 2 && !failed) { failed = true; throw new Error('dispose failed'); }
        guards.delete(guard);
      };
    } };
    const ctx = makeContext((name) => name === 'tools' ? tools : undefined, disposers);
    const install = (context = ctx) => installRolePresetsAfterGuards(context as never, { getEffective: () => ({}) } as never, {} as never, () => {});
    install();
    install();
    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(registrations).toBe(GLOBAL_ROLE_GUARD_COUNT);
    await expect(disposers[0]!()).rejects.toThrow('dispose failed');
    expect(disposed).toEqual(Array.from(
      { length: GLOBAL_ROLE_GUARD_COUNT },
      (_, index) => GLOBAL_ROLE_GUARD_COUNT - index,
    ));
    expect(guards.size).toBe(1);
    expect(() => install()).toThrow(/inactive Context/);
    expect(registrations).toBe(GLOBAL_ROLE_GUARD_COUNT);
    const freshDisposers: Array<() => Promise<void>> = [];
    const fresh = makeContext(ctx.get, freshDisposers);
    fresh.root = ctx.root;
    await install(fresh);
    await install(fresh);
    expect(guards.size).toBe(GLOBAL_ROLE_GUARD_COUNT);
    expect(registrations).toBe(GLOBAL_ROLE_GUARD_COUNT * 2);
    expect(() => install()).toThrow(/inactive Context/);
    await freshDisposers[0]!();
    expect(guards.size).toBe(0);
  });
});
