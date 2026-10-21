import { describe, expect, it, vi } from 'vitest';
import { registerRoleRuntimeCleanup } from '../../src/roles/runtime-lifecycle.js';
import { registerPrefetchChild, unregisterPrefetchChild } from '../../src/roles/toolsets.js';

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

    expect(observedGuardCount).toBe(7);
    expect(guards).toHaveLength(7);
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

    expect(order).toEqual(['preset', 'guard-7', 'guard-6', 'guard-5', 'guard-4', 'guard-3', 'guard-2', 'guard-1']);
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

    expect(guards.size).toBe(7);
    await Promise.allSettled(pluginEffects.map((dispose) => dispose())); // Cordis unload starts sibling effects concurrently.
    expect(guards.size).toBe(7);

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

  it('deduplicates registration and permits reinstallation after throwing disposers', async () => {
    const { installRolePresetsAfterGuards } = await import('../../src/dispatcher/assembly.js');
    const guards: unknown[] = [];
    const disposers: Array<() => Promise<void>> = [];
    const disposed: number[] = [];
    const ctx = makeContext((name: string) => name === 'tools' ? { guard: (guard: unknown) => {
        guards.push(guard);
        const id = guards.length;
        return () => { disposed.push(id); if (id === 2) throw new Error('dispose failed'); };
      } } : undefined, disposers);
    const install = () => installRolePresetsAfterGuards(ctx as never, { getEffective: () => ({}) } as never, {} as never, () => {});

    install();
    install();
    expect(guards).toHaveLength(7);
    await expect(disposers[0]!()).rejects.toThrow('dispose failed');
    expect(disposed).toEqual([7, 6, 5, 4, 3, 2, 1]);
    install();
    expect(guards).toHaveLength(14);
  });
});
