import { expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import {
  installRolePresetsAfterGuards,
  registerGlobalRoleGuards,
} from '../../src/dispatcher/assembly.js';
import { registerRoleRuntimeCleanup } from '../../src/roles/runtime-lifecycle.js';

/** 全局角色护栏总数：与 src/dispatcher/assembly.ts registerGlobalRoleGuards 注册的护栏一一对应。 */
const GLOBAL_ROLE_GUARD_COUNT = 8;

it('allows successive fresh owners after each completed recovery and generation', async () => {
  const root = new Context();
  const guards = new Set<unknown>();
  const tools = new Set<string>();
  let guardRegistrations = 0;
  let toolRegistrations = 0;
  let presetInstallations = 0;
  let blockedPresetCleanupAttempts = 0;
  const removeTools = root.provide('tools', {
    guard(guard: unknown) {
      guardRegistrations += 1;
      guards.add(guard);
      return () => guards.delete(guard);
    },
    register(definition: { name?: string } & Record<string, unknown>) {
      const name = String(definition.name);
      toolRegistrations += 1;
      tools.add(name);
      return () => tools.delete(name);
    },
  } as never);
  const config = {
    mode: 'remote',
    getEffective: () => ({
      wikiVault: { pagePrefix: 'projects/', wikiWritePresets: [] },
    }),
  } as never;
  let blocked = true;
  let oldContext!: Context;
  let firstRecoveryContext!: Context;
  let secondContext!: Context;
  const install = (ctx: Context) =>
    installRolePresetsAfterGuards(ctx, config, {} as never, () => {
      presetInstallations += 1;
      registerRoleRuntimeCleanup(ctx, () => {
        blockedPresetCleanupAttempts += 1;
        if (blocked) throw new Error('first preset cleanup blocked');
      });
    });

  try {
    const firstFiber = root.plugin((ctx) => {
      oldContext = ctx;
      install(ctx);
    });
    await firstFiber;
    await firstFiber.dispose();
    expect({
      guards: guards.size,
      tools: tools.size,
      cleanupAttempts: blockedPresetCleanupAttempts,
    }).toEqual({ guards: GLOBAL_ROLE_GUARD_COUNT, tools: 0, cleanupAttempts: 1 });

    blocked = false;
    const recoveryFiber = root.plugin(async (ctx) => {
      firstRecoveryContext = ctx;
      await install(ctx);
    });
    await recoveryFiber;
    await recoveryFiber.dispose();
    expect({
      guards: guards.size,
      tools: tools.size,
      cleanupAttempts: blockedPresetCleanupAttempts,
    }).toEqual({ guards: 0, tools: 0, cleanupAttempts: 3 });

    const secondFiber = root.plugin((ctx) => {
      secondContext = ctx;
    });
    await secondFiber;
    let secondInstallError: unknown;
    let secondGuardError: unknown;
    try {
      install(secondContext);
    } catch (error) {
      secondInstallError = error;
    }
    try {
      registerGlobalRoleGuards(secondContext, config, {} as never);
    } catch (error) {
      secondGuardError = error;
    }

    expect(firstRecoveryContext).not.toBe(oldContext);
    expect(secondContext).not.toBe(firstRecoveryContext);
    expect(secondInstallError).toBeUndefined();
    expect(secondGuardError).toBeUndefined();
    expect({
      guards: guards.size,
      tools: tools.size,
      presetInstallations,
      guardRegistrations,
      toolRegistrations,
      cleanupAttempts: blockedPresetCleanupAttempts,
    }).toEqual({
      guards: GLOBAL_ROLE_GUARD_COUNT,
      tools: 4,
      presetInstallations: 3,
      guardRegistrations: 3 * GLOBAL_ROLE_GUARD_COUNT,
      toolRegistrations: 12,
      cleanupAttempts: 3,
    });

    await secondFiber.dispose();
    expect({ guards: guards.size, tools: tools.size }).toEqual({ guards: 0, tools: 0 });
    expect(() => install(oldContext)).toThrow(/inactive Context/);
  } finally {
    removeTools();
  }
});
